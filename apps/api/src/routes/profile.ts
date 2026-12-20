import type { FastifyInstance } from 'fastify'
import { db, users } from '@storehub/db'
import { and, eq, sql } from 'drizzle-orm'
import bcrypt from 'bcryptjs'
import { passwordSchema } from '@storehub/schemas'
import { authenticate } from '../middleware/auth.js'
import { signTokens } from '../plugins/jwt.js'
import { setRefreshCookie } from './auth.js'
import { currentPasswordLimited } from '../lib/rate-limits.js'
import { discountLimitFor } from '../lib/sale-pricing.js'

export async function profileRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  // Get current user profile
  app.get('/api/admin/profile', async (request) => {
    const user = await db.query.users.findFirst({
      where: (u, { eq }) => eq(u.id, request.user.id),
      columns: { id: true, email: true, username: true, roleId: true, active: true, createdAt: true },
      with: { role: { columns: { id: true, name: true } } },
    })
    if (!user) return user
    // What the POS needs to show the discount control: read from the database on every call (not from the token), so a
    // permission or limit changed mid-shift shows up right away. limitPercent null = no percentage limit.
    const allowed = request.user.permissions.includes('sales.discount')
    return { ...user, discount: { allowed, limitPercent: allowed ? discountLimitFor(request.tenant.config, request.user.permissions) : null } }
  })

  // Change own password (requires current password)
  app.put('/api/admin/profile/password', async (request, reply) => {
    const { currentPassword, newPassword } = request.body as { currentPassword: string; newPassword: string }
    if (!currentPassword || !newPassword) return reply.code(400).send({ error: 'currentPassword and newPassword required' })

    // Validate new password strength
    const passwordResult = passwordSchema.safeParse(newPassword)
    if (!passwordResult.success) return reply.code(400).send({ error: passwordResult.error.errors[0].message })

    // Verify current password
    const user = await db.query.users.findFirst({
      where: (u, { eq, and }) => and(eq(u.id, request.user.id), eq(u.tenantId, request.tenant.id), eq(u.active, true)),
      columns: { id: true, passwordHash: true, tenantId: true },
      with: { role: { columns: { permissions: true } } },
    })
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })

    if (currentPasswordLimited(user.id, reply)) return reply
    const valid = await bcrypt.compare(currentPassword, user.passwordHash)
    if (!valid) return reply.code(400).send({ error: 'Contraseña actual incorrecta' })

    // Update password
    const passwordHash = await bcrypt.hash(newPassword, 10)
    // D-14: ends every session of the user. This device continues with new tokens (access in the body, refresh cookie).
    const [{ sessionVersion }] = await db.update(users)
      .set({ passwordHash, mustChangePassword: false, sessionVersion: sql`${users.sessionVersion} + 1` })
      .where(and(eq(users.id, user.id), eq(users.tenantId, user.tenantId), eq(users.active, true))).returning({ sessionVersion: users.sessionVersion })
    const { accessToken, refreshToken } = await signTokens({
      userId: user.id, tenantId: user.tenantId, permissions: (user as any).role.permissions as string[],
      mustChangePassword: false, pv: sessionVersion,
    })
    setRefreshCookie(reply, refreshToken)

    return { ok: true, accessToken }
  })

  // "Cerrar todas mis sesiones": ends the sessions of this user on every device, this one included.
  app.post('/api/admin/profile/logout-all', async (request, reply) => {
    await db.update(users).set({ sessionVersion: sql`${users.sessionVersion} + 1` }).where(eq(users.id, request.user.id))
    reply.clearCookie('refreshToken', { path: '/api/auth' })
    return { ok: true }
  })
}
