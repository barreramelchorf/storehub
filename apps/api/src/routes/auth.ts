import type { FastifyInstance } from 'fastify'
import { db, users, roles } from '@storehub/db'
import { eq, sql } from 'drizzle-orm'
import bcrypt from 'bcryptjs'
import { loginSchema, passwordSchema } from '@storehub/schemas'
import { signTokens, verifyToken } from '../plugins/jwt.js'
import {
  LOGIN_LIMIT, LOGIN_IP_LIMIT, loginRateLimitKey, createWindowLimiter, ipLimitHook,
} from '../lib/rate-limits.js'

const loginIpLimiter = createWindowLimiter(LOGIN_IP_LIMIT)

export async function authRoutes(app: FastifyInstance) {
  app.post('/api/auth/login', {
    // Two limits: per ACCOUNT (guessing one password) and per client IP across all
    // accounts (credential spraying). The IP one runs first, at onRequest.
    onRequest: ipLimitHook(loginIpLimiter),
    config: { rateLimit: { ...LOGIN_LIMIT, hook: 'preHandler' as const, keyGenerator: loginRateLimitKey } },
  }, async (request, reply) => {
    const { email, password, username } = request.body as { email?: string; password: string; username?: string }
    if (typeof password !== 'string' || !password
      || (email !== undefined && typeof email !== 'string') || (username !== undefined && typeof username !== 'string')
      || (!email && !username)) {
      return reply.code(400).send({ error: 'Escribe tu usuario o correo y tu contraseña.' })
    }

    const tenantId = request.tenant.id

    const user = await db.query.users.findFirst({
      where: (u, { eq, and, or }) => and(
        eq(u.tenantId, tenantId),
        eq(u.active, true),
        // Email: exact match, as always. Username: case-insensitive, like the unique index (tenant_id, lower(username)).
        email ? eq(u.email, email) : sql`lower(${u.username}) = lower(${username!})`,
      ),
      with: { role: { columns: { permissions: true } } },
    })

    if (!user || !await bcrypt.compare(password, user.passwordHash)) {
      return reply.code(401).send({ error: 'Usuario o contraseña incorrectos' })
    }

    const permissions = (user as any).role.permissions as string[]
    const { accessToken, refreshToken } = await signTokens({ userId: user.id, tenantId, permissions, mustChangePassword: user.mustChangePassword })

    reply.setCookie('refreshToken', refreshToken, {
      httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/api/auth',
    })
    return { accessToken, mustChangePassword: user.mustChangePassword }
  })

  app.post('/api/auth/change-password', async (request, reply) => {
    const { newPassword, currentPassword } = request.body as { newPassword: string; currentPassword?: string }
    if (!newPassword) return reply.code(400).send({ error: 'newPassword required' })

    const passwordResult = passwordSchema.safeParse(newPassword)
    if (!passwordResult.success) return reply.code(400).send({ error: passwordResult.error.errors[0].message })

    // Get user from refresh token cookie
    const token = (request.cookies as Record<string, string>)?.refreshToken
    if (!token) return reply.code(401).send({ error: 'Unauthorized' })

    let payload: any
    try { payload = await verifyToken(token) } catch { return reply.code(401).send({ error: 'Unauthorized' }) }

    const user = await db.query.users.findFirst({
      where: (u, { eq }) => eq(u.id, payload.userId),
      with: { role: { columns: { permissions: true } } },
    })
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })

    // SEC-022: a stolen session alone must not be enough to take over the
    // account — prove possession of the current password. Exempt only the
    // forced-change flow (mustChangePassword), where the temporary password
    // is all the user has.
    if (!user.mustChangePassword) {
      if (!currentPassword) return reply.code(400).send({ error: 'Escribe tu contraseña actual.' })
      if (!await bcrypt.compare(currentPassword, user.passwordHash)) {
        return reply.code(400).send({ error: 'La contraseña actual no es correcta.' })
      }
    }

    const passwordHash = await bcrypt.hash(newPassword, 10)
    await db.update(users).set({ passwordHash, mustChangePassword: false }).where(eq(users.id, payload.userId))

    // Re-issue tokens with mustChangePassword = false
    const permissions = (user as any).role.permissions as string[]
    const { accessToken, refreshToken: newRefreshToken } = await signTokens({ userId: user.id, tenantId: payload.tenantId, permissions, mustChangePassword: false })

    reply.setCookie('refreshToken', newRefreshToken, {
      httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/api/auth',
    })
    return { accessToken }
  })

  app.post('/api/auth/refresh', async (request, reply) => {
    const token = (request.cookies as Record<string, string>)?.refreshToken
    if (!token) return reply.code(401).send({ error: 'Unauthorized' })

    try {
      const payload = await verifyToken(token)
      const user = await db.query.users.findFirst({
        where: (u, { eq, and }) => and(eq(u.id, payload.userId), eq(u.active, true)),
        with: { role: { columns: { permissions: true } } },
      })
      if (!user) return reply.code(401).send({ error: 'Unauthorized' })

      const { accessToken } = await signTokens({
        userId: payload.userId,
        tenantId: payload.tenantId,
        permissions: (user as any).role.permissions as string[],
        mustChangePassword: user.mustChangePassword,
      })
      return { accessToken }
    } catch {
      return reply.code(401).send({ error: 'Unauthorized' })
    }
  })

  app.post('/api/auth/logout', async (request, reply) => {
    reply.clearCookie('refreshToken', { path: '/api/auth' })
    return { ok: true }
  })
}
