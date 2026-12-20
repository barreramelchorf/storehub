import type { FastifyInstance } from 'fastify'
import { db, users, roles, auditLog } from '@storehub/db'
import { eq, and, ne, sql } from 'drizzle-orm'
import bcrypt from 'bcryptjs'
import { passwordSchema, normalizeUsername, usernameProblem, USERNAME_TAKEN_TEXT } from '@storehub/schemas'
import { authenticate } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'
import { signTokens } from '../plugins/jwt.js'
import { setRefreshCookie } from './auth.js'
import { owns } from '../lib/owned-ids.js'
import { isUsernameTakenError } from '../lib/username-errors.js'
import { sendWelcomeEmail, sendPasswordChangedEmail } from '../lib/email.js'

/** True when another user of the same store already has this username (case-insensitive). */
async function usernameTaken(tenantId: string, username: string, exceptUserId?: string): Promise<boolean> {
  const rows = await db.select({ id: users.id }).from(users)
    .where(and(
      eq(users.tenantId, tenantId),
      sql`lower(${users.username}) = lower(${username})`,
      ...(exceptUserId ? [ne(users.id, exceptUserId)] : []),
    ))
    .limit(1)
  return rows.length > 0
}

export async function userRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  app.get('/api/admin/users', { preHandler: requirePermission('users.manage') }, async (request) => {
    return db.query.users.findMany({
      where: (u, { eq }) => eq(u.tenantId, request.tenant.id),
      columns: { id: true, email: true, username: true, roleId: true, active: true, createdAt: true, tenantId: true },
    })
  })

  app.get('/api/admin/roles', { preHandler: requirePermission('users.manage') }, async (request) => {
    return db.query.roles.findMany({ where: (r, { eq }) => eq(r.tenantId, request.tenant.id) })
  })

  // List active users who can make sales (for the "cashier on shift" selector).
  // Restricted to users.manage so only admin/managers can attribute sales.
  app.get('/api/admin/users/cashiers', { preHandler: requirePermission('users.manage') }, async (request) => {
    const rows = await db.query.users.findMany({
      where: (u, { eq, and }) => and(eq(u.tenantId, request.tenant.id), eq(u.active, true)),
      columns: { id: true, email: true, username: true },
      with: { role: { columns: { permissions: true, name: true } } },
    })
    // Only users whose role can create sales
    return rows
      .filter((u: any) => Array.isArray(u.role?.permissions) && u.role.permissions.includes('sales.create'))
      .map((u: any) => ({ id: u.id, name: u.username || u.email, role: u.role?.name }))
  })

  app.post('/api/admin/users', { preHandler: requirePermission('users.manage') }, async (request, reply) => {
    const { email, username: rawUsername, password, roleId } = request.body as any
    if (!email || !password || !roleId) return reply.code(400).send({ error: 'email, password, roleId required' })
    if (!(await owns('roles', roleId, request.tenant.id))) return reply.code(400).send({ error: 'Elige un rol válido.' })

    if (rawUsername != null && typeof rawUsername !== 'string') return reply.code(400).send({ error: 'Usuario no válido.' })
    const username = normalizeUsername(rawUsername)
    if (username) {
      const problem = usernameProblem(username)
      if (problem) return reply.code(400).send({ error: problem })
      if (await usernameTaken(request.tenant.id, username)) return reply.code(409).send({ error: USERNAME_TAKEN_TEXT })
    }

    const passwordResult = passwordSchema.safeParse(password)
    if (!passwordResult.success) return reply.code(400).send({ error: passwordResult.error.errors[0].message })

    const passwordHash = await bcrypt.hash(password, 10)
    let user
    try {
      ;[user] = await db.insert(users).values({ tenantId: request.tenant.id, email, username, passwordHash, roleId, mustChangePassword: true }).returning()
    } catch (err) {
      if (isUsernameTakenError(err)) return reply.code(409).send({ error: USERNAME_TAKEN_TEXT })
      throw err
    }

    // Send welcome email (non-blocking)
    const tenantName = request.tenant.name
    const host = request.headers['x-forwarded-host'] ?? request.headers.host ?? ''
    const protocol = 'https'
    const isCustomDomain = !String(host).includes('/t/')
    const loginUrl = isCustomDomain && request.tenant.customDomain
      ? `${protocol}://${request.tenant.customDomain}/admin/login`
      : `${protocol}://${host}/t/${request.tenant.slug}/admin/login`

    sendWelcomeEmail({
      to: email,
      username: username || email,
      password,
      tenantName,
      loginUrl,
      createdBy: request.user.email,
    }).catch(() => {}) // fire and forget

    return reply.code(201).send({ id: user.id, email: user.email, username: user.username, roleId: user.roleId, active: user.active })
  })

  app.put('/api/admin/users/:id', { preHandler: requirePermission('users.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const { email, username: rawUsername, password, roleId, mustChangePassword } = request.body as any
    const updates: any = {}
    if (email) updates.email = email
    if (rawUsername !== undefined) {
      if (rawUsername !== null && typeof rawUsername !== 'string') return reply.code(400).send({ error: 'Usuario no válido.' })
      const username = normalizeUsername(rawUsername)
      if (username) {
        // An existing account that does not meet today's rules keeps working: the rules apply only when the username
        // actually changes (the edit form sends the current one back unchanged).
        const current = await db.query.users.findFirst({
          where: (u, { eq, and }) => and(eq(u.id, id), eq(u.tenantId, request.tenant.id)),
          columns: { username: true },
        })
        if (!current) return reply.code(404).send({ error: 'User not found' })
        if (current.username !== username) {
          const problem = usernameProblem(username)
          if (problem) return reply.code(400).send({ error: problem })
          if (await usernameTaken(request.tenant.id, username, id)) return reply.code(409).send({ error: USERNAME_TAKEN_TEXT })
        }
      }
      updates.username = username
    }
    if (roleId) {
      if (!(await owns('roles', roleId, request.tenant.id))) return reply.code(400).send({ error: 'Elige un rol válido.' })
      updates.roleId = roleId
    }
    if (mustChangePassword !== undefined) updates.mustChangePassword = mustChangePassword
    if (password) {
      const passwordResult = passwordSchema.safeParse(password)
      if (!passwordResult.success) return reply.code(400).send({ error: passwordResult.error.errors[0].message })
      updates.passwordHash = await bcrypt.hash(password, 10)
      // D-14: an admin reset ends every session of that user (the reason to reset is often a suspected leak).
      updates.sessionVersion = sql`${users.sessionVersion} + 1`
    }

    if (Object.keys(updates).length === 0) return reply.code(400).send({ error: 'No hay cambios que guardar.' })

    let updated
    try {
      ;[updated] = await db.update(users).set(updates).where(and(eq(users.id, id), eq(users.tenantId, request.tenant.id))).returning()
    } catch (err) {
      if (isUsernameTakenError(err)) return reply.code(409).send({ error: USERNAME_TAKEN_TEXT })
      throw err
    }
    if (!updated) return reply.code(404).send({ error: 'User not found' })

    // Notify user if their password was changed
    if (password) {
      const host = request.headers['x-forwarded-host'] ?? request.headers.host ?? ''
      const protocol = 'https'
      const loginUrl = request.tenant.customDomain
        ? `${protocol}://${request.tenant.customDomain}/admin/login`
        : `${protocol}://${host}/t/${request.tenant.slug}/admin/login`

      sendPasswordChangedEmail({
        to: updated.email,
        username: updated.username || updated.email,
        password,
        tenantName: request.tenant.name,
        loginUrl,
        changedBy: request.user.email,
        mustChangePassword: mustChangePassword ?? false,
      }).catch(() => {})
    }

    // An admin who changes THEIR OWN password through this form would otherwise end their own session: this device
    // continues with new tokens (the web refreshes from the new cookie on its next 401).
    let accessToken: string | undefined
    if (password && updated.id === request.user.id) {
      const tokens = await signTokens({
        userId: updated.id, tenantId: updated.tenantId, permissions: request.user.permissions,
        mustChangePassword: updated.mustChangePassword, pv: updated.sessionVersion,
      })
      setRefreshCookie(reply, tokens.refreshToken)
      accessToken = tokens.accessToken
    }

    return { id: updated.id, email: updated.email, username: updated.username, roleId: updated.roleId, active: updated.active, ...(accessToken && { accessToken }) }
  })

  app.delete('/api/admin/users/:id', { preHandler: requirePermission('users.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    // A user can't deactivate their own account. Since the caller must be an active
    // user with users.manage, this also guarantees the tenant always keeps at least
    // one active admin (the caller), so nobody can lock the tenant out.
    if (id === request.user.id) {
      return reply.code(409).send({ error: 'No puedes desactivar tu propia cuenta. Pide a otro administrador que lo haga.' })
    }
    const [deleted] = await db.update(users).set({ active: false, sessionVersion: sql`${users.sessionVersion} + 1` }).where(and(eq(users.id, id), eq(users.tenantId, request.tenant.id))).returning()
    if (!deleted) return reply.code(404).send({ error: 'User not found' })
    await db.insert(auditLog).values({
      tenantId: request.tenant.id, userId: request.user.id, eventType: 'user_deactivated',
      entityType: 'user', entityId: id, payload: { email: deleted.email, username: deleted.username },
    })
    return { ok: true }
  })

  // Reactivate a deactivated user. Same permission as deactivating (users.manage =
  // administrador only, by decision).
  app.post('/api/admin/users/:id/reactivate', { preHandler: requirePermission('users.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const user = await db.query.users.findFirst({
      where: (u, { eq, and }) => and(eq(u.id, id), eq(u.tenantId, request.tenant.id)),
      columns: { id: true, active: true, email: true, username: true },
    })
    if (!user) return reply.code(404).send({ error: 'User not found' })
    if (user.active) return reply.code(409).send({ error: 'El usuario ya está activo' })
    await db.update(users).set({ active: true }).where(and(eq(users.id, id), eq(users.tenantId, request.tenant.id)))
    await db.insert(auditLog).values({
      tenantId: request.tenant.id, userId: request.user.id, eventType: 'user_reactivated',
      entityType: 'user', entityId: id, payload: { email: user.email, username: user.username },
    })
    return { ok: true }
  })
}
