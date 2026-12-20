import type { FastifyInstance, FastifyReply } from 'fastify'
import { db, users, roles } from '@storehub/db'
import { and, eq, sql } from 'drizzle-orm'
import bcrypt from 'bcryptjs'
import { loginSchema, passwordSchema } from '@storehub/schemas'
import { signTokens, verifyToken, isLegacyToken } from '../plugins/jwt.js'
import { revokeRefreshToken, isRefreshTokenRevoked } from '../lib/session-revocation.js'
import {
  LOGIN_IP_LIMIT, createLoginGuard, loginIdentifier, loginBlockedReply, createWindowLimiter, ipLimitHook, currentPasswordLimited,
} from '../lib/rate-limits.js'

const loginIpLimiter = createWindowLimiter(LOGIN_IP_LIMIT)
const loginGuard = createLoginGuard()

// Hash of a random string nobody knows (cost 10, like real ones). An unknown user is compared against it so the answer
// takes as long as for a real account and the response time does not reveal which emails exist (SE-4).
const DUMMY_PASSWORD_HASH = '$2a$10$iBrvjxA9IX8xim8hJ5MYPOZCSWt0E5tjtosZQxoNxw5mWiYOCaCba'

export function setRefreshCookie(reply: FastifyReply, refreshToken: string) {
  reply.setCookie('refreshToken', refreshToken, {
    httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/api/auth',
  })
}

export async function authRoutes(app: FastifyInstance) {
  app.post('/api/auth/login', {
    // Limits: per client IP across all accounts (credential spraying, runs first at onRequest) and, in the handler, failed
    // attempts per account + IP and per account (lib/rate-limits.ts, createLoginGuard).
    onRequest: ipLimitHook(loginIpLimiter),
  }, async (request, reply) => {
    const { email, password, username } = request.body as { email?: string; password: string; username?: string }
    if (typeof password !== 'string' || !password
      || (email !== undefined && typeof email !== 'string') || (username !== undefined && typeof username !== 'string')
      || (!email && !username)) {
      return reply.code(400).send({ error: 'Escribe tu usuario o correo y tu contraseña.' })
    }

    const tenantId = request.tenant.id

    // Counted on the store the request resolved to, before the password is checked. See createLoginGuard.
    const attempt = loginGuard.begin(tenantId, loginIdentifier(request.body), request.ip)
    if (!attempt.allowed) return loginBlockedReply(reply, attempt.retryAfterMs)

    const user = await db.query.users.findFirst({
      where: (u, { eq, and, or }) => and(
        eq(u.tenantId, tenantId),
        eq(u.active, true),
        // Email: exact match, as always. Username: case-insensitive, like the unique index (tenant_id, lower(username)).
        email ? eq(u.email, email) : sql`lower(${u.username}) = lower(${username!})`,
      ),
      with: { role: { columns: { permissions: true } } },
    })

    // Always one bcrypt comparison, with or without a user, so both answers take the same time.
    const passwordOk = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_PASSWORD_HASH)
    if (!user || !passwordOk) {
      return reply.code(401).send({ error: 'Usuario o contraseña incorrectos' })
    }
    attempt.succeeded()

    const permissions = (user as any).role.permissions as string[]
    const { accessToken, refreshToken } = await signTokens({ userId: user.id, tenantId, permissions, mustChangePassword: user.mustChangePassword, pv: user.sessionVersion })

    setRefreshCookie(reply, refreshToken)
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
    try { payload = await verifyToken(token, 'refresh') } catch { return reply.code(401).send({ error: 'Unauthorized' }) }

    const user = await db.query.users.findFirst({
      // Same filter as /api/auth/refresh plus the store of this request: a deactivated user, or a cookie from
      // another store of the same domain, cannot change a password or get tokens.
      where: (u, { eq, and }) => and(eq(u.id, payload.userId), eq(u.tenantId, request.tenant.id), eq(u.active, true)),
      with: { role: { columns: { permissions: true } } },
    })
    // SEC-015: a cookie from before a password change/reset, a deactivation or a logout is dead, even if the
    // stolen cookie's owner knows nothing about the account.
    if (!user || (payload.pv ?? 0) !== user.sessionVersion || await isRefreshTokenRevoked(payload.jti)) {
      return reply.code(401).send({ error: 'Unauthorized' })
    }

    // SEC-022: a stolen session alone must not be enough to take over the
    // account — prove possession of the current password. Exempt only the
    // forced-change flow (mustChangePassword), where the temporary password
    // is all the user has.
    if (!user.mustChangePassword) {
      if (!currentPassword) return reply.code(400).send({ error: 'Escribe tu contraseña actual.' })
      if (currentPasswordLimited(user.id, reply)) return reply
      if (!await bcrypt.compare(currentPassword, user.passwordHash)) {
        return reply.code(400).send({ error: 'La contraseña actual no es correcta.' })
      }
    }

    const passwordHash = await bcrypt.hash(newPassword, 10)
    // D-14: a password change ends every session of the user (all devices); this one continues with the new tokens.
    const [{ sessionVersion }] = await db.update(users)
      .set({ passwordHash, mustChangePassword: false, sessionVersion: sql`${users.sessionVersion} + 1` })
      .where(and(eq(users.id, user.id), eq(users.tenantId, user.tenantId), eq(users.active, true))).returning({ sessionVersion: users.sessionVersion })

    // Re-issue tokens with mustChangePassword = false
    const permissions = (user as any).role.permissions as string[]
    const { accessToken, refreshToken: newRefreshToken } = await signTokens({ userId: user.id, tenantId: user.tenantId, permissions, mustChangePassword: false, pv: sessionVersion })

    setRefreshCookie(reply, newRefreshToken)
    return { accessToken }
  })

  app.post('/api/auth/refresh', async (request, reply) => {
    const token = (request.cookies as Record<string, string>)?.refreshToken
    if (!token) return reply.code(401).send({ error: 'Unauthorized' })

    try {
      const payload = await verifyToken(token, 'refresh')
      const user = await db.query.users.findFirst({
        where: (u, { eq, and }) => and(eq(u.id, payload.userId), eq(u.active, true)),
        with: { role: { columns: { permissions: true } } },
      })
      if (!user || (payload.pv ?? 0) !== user.sessionVersion || await isRefreshTokenRevoked(payload.jti)) {
        return reply.code(401).send({ error: 'Unauthorized' })
      }

      const { accessToken, refreshToken: upgraded } = await signTokens({
        userId: payload.userId,
        tenantId: payload.tenantId,
        permissions: (user as any).role.permissions as string[],
        mustChangePassword: user.mustChangePassword,
        pv: user.sessionVersion,
      }, { refreshExp: payload.exp })
      // Cookie issued before SEC-015 (no type, no id): replace it once with a typed one that keeps the SAME expiry,
      // so refreshing never extends the session. Typed cookies are left alone (not rotated).
      if (isLegacyToken(payload)) setRefreshCookie(reply, upgraded)
      return { accessToken }
    } catch {
      return reply.code(401).send({ error: 'Unauthorized' })
    }
  })

  app.post('/api/auth/logout', async (request, reply) => {
    // This device only: clear its cookie and deny-list its refresh token. Other devices keep their sessions.
    const token = (request.cookies as Record<string, string>)?.refreshToken
    if (token) {
      try {
        const payload = await verifyToken(token, 'refresh')
        await revokeRefreshToken(payload.jti, payload.exp)
      } catch { /* expired or invalid: nothing to revoke */ }
    }
    reply.clearCookie('refreshToken', { path: '/api/auth' })
    return { ok: true }
  })
}
