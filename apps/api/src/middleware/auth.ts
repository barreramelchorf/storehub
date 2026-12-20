import type { FastifyRequest, FastifyReply } from 'fastify'
import { db } from '@storehub/db'
import { verifyToken } from '../plugins/jwt.js'

declare module 'fastify' {
  interface FastifyRequest {
    user: { id: string; tenantId: string; email: string; permissions: string[] }
  }
}

export async function authenticate(request: FastifyRequest, reply: FastifyReply) {
  const auth = request.headers.authorization
  if (!auth?.startsWith('Bearer ')) return reply.code(401).send({ error: 'No autorizado' })

  try {
    const payload = await verifyToken(auth.slice(7), 'access')

    const result = await db.query.users.findFirst({
      where: (u, { eq, and }) => and(eq(u.id, payload.userId), eq(u.active, true)),
      with: { role: { columns: { permissions: true } } },
      columns: { id: true, tenantId: true, email: true, sessionVersion: true },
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
