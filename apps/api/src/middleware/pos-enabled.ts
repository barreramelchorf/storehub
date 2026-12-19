import type { FastifyRequest, FastifyReply } from 'fastify'
import { storeProductsOf, POS_NOT_CONTRACTED, POS_NOT_CONTRACTED_CODE } from '@storehub/schemas'

/**
 * Defense in depth for Loyalty-only stores (config.modules.pos === false): the POS routes answer 403 even if a role
 * still carries a POS permission (e.g. after a downgrade). An absent `pos` key means POS is on (stores created before
 * this flag), so no existing store is affected. Needs `request.tenant` (resolveTenant runs first).
 */
export async function requirePosProduct(request: FastifyRequest, reply: FastifyReply) {
  if (!storeProductsOf(request.tenant?.config).pos) {
    return reply.code(403).send({ error: POS_NOT_CONTRACTED, code: POS_NOT_CONTRACTED_CODE })
  }
}
