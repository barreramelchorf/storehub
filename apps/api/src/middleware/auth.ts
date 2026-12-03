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
    const payload = await verifyToken(auth.slice(7))

    const result = await db.query.users.findFirst({
      where: (u, { eq, and }) => and(eq(u.id, payload.userId), eq(u.active, true)),
      with: { role: { columns: { permissions: true } } },
      columns: { id: true, tenantId: true, email: true },
    })

    if (!result) return reply.code(401).send({ error: 'No autorizado' })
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
