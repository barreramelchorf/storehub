import type { FastifyRequest, FastifyReply } from 'fastify'
import { db } from '@storehub/db'
import { verifyToken } from '../plugins/jwt.js'

declare module 'fastify' {
  interface FastifyRequest {
    user: { id: string; tenantId: string; email: string; permissions: string[] }
  }
}

/** Error code the web uses to send a user with a pending forced password change to the change screen. */
export const MUST_CHANGE_PASSWORD_CODE = 'must_change_password'

/**
 * The ONLY authenticated routes a user with `must_change_password = true` may call (SEC-022/SE-3), by Fastify route
 * pattern. Change screen needs: change the password (profile) and end sessions. Reading the profile lets the web show
 * who is signed in. Logout and refresh (`/api/auth/*`) do not go through `authenticate`, and the store info the
 * layout loads (`/api/public/info`) is public. Anything else answers 403 with MUST_CHANGE_PASSWORD_CODE.
 */
export const MUST_CHANGE_ALLOWED_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/admin/profile',
  'PUT /api/admin/profile/password',
  'POST /api/admin/profile/logout-all',
])

export async function authenticate(request: FastifyRequest, reply: FastifyReply) {
  const auth = request.headers.authorization
  if (!auth?.startsWith('Bearer ')) return reply.code(401).send({ error: 'No autorizado' })

  try {
    const payload = await verifyToken(auth.slice(7), 'access')

    const result = await db.query.users.findFirst({
      where: (u, { eq, and }) => and(eq(u.id, payload.userId), eq(u.active, true)),
      with: { role: { columns: { permissions: true } } },
      columns: { id: true, tenantId: true, email: true, sessionVersion: true, mustChangePassword: true },
    })

    if (!result) return reply.code(401).send({ error: 'No autorizado' })
    // Session version (SEC-015): a password change/reset, a deactivation or "cerrar todas" ended this session.
    // Tokens from before the column existed have no `pv` and count as 0, like the column's default.
    if ((payload.pv ?? 0) !== (result.sessionVersion ?? 0)) return reply.code(401).send({ error: 'No autorizado' })
    if (!request.tenant || result.tenantId !== request.tenant.id) {
      request.log.warn(
        { userId: result.id, userTenantId: result.tenantId, requestedTenantId: request.tenant?.id },
        'Cross-tenant access rejected',
      )
      return reply.code(403).send({ error: 'No tienes acceso a esta tienda' })
    }

    // The flag is read from the database, not from the token: it is enforced here, not only in the browser.
    if (result.mustChangePassword && !MUST_CHANGE_ALLOWED_ROUTES.has(`${request.method} ${request.routeOptions.url}`)) {
      return reply.code(403).send({ error: 'Debes cambiar tu contraseña antes de continuar.', code: MUST_CHANGE_PASSWORD_CODE })
    }

    request.user = {
      id: result.id,
      tenantId: result.tenantId,
      email: result.email,
      permissions: (result as any).role.permissions as string[],
    }
  } catch {
    return reply.code(401).send({ error: 'No autorizado' })
  }
}
