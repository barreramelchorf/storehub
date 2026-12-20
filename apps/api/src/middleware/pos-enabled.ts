import type { FastifyRequest, FastifyReply } from 'fastify'
import {
  storeProductsOf, POS_NOT_CONTRACTED, POS_NOT_CONTRACTED_CODE, LOYALTY_NOT_CONTRACTED, LOYALTY_NOT_CONTRACTED_CODE,
} from '@storehub/schemas'

export type Product = 'pos' | 'loyalty'

const REFUSAL: Record<Product, { error: string; code: string }> = {
  pos: { error: POS_NOT_CONTRACTED, code: POS_NOT_CONTRACTED_CODE },
  loyalty: { error: LOYALTY_NOT_CONTRACTED, code: LOYALTY_NOT_CONTRACTED_CODE },
}

/**
 * Central product gate (MO-1). Answers 403 with a stable code when the store does not have `product`. The rule is the one
 * in `storeProductsOf` (the only place that reads `config.modules`): an absent `pos` key means POS is on (stores created
 * before the flag), an absent or non-`true` `loyalty` means Loyalty is off. Reads `request.tenant` fresh on every request
 * (resolveTenant runs first and does not cache), so turning a product off takes effect at once.
 *
 * `except` lets a route stay open while the product is off (see lib/product-routes.ts, decision D-1).
 */
export function requireProduct(product: Product, except?: (request: FastifyRequest) => boolean) {
  return async function requireProductHook(request: FastifyRequest, reply: FastifyReply) {
    if (storeProductsOf(request.tenant?.config)[product]) return
    if (except?.(request)) return
    return reply.code(403).send(REFUSAL[product])
  }
}

/**
 * Defense in depth for Loyalty-only stores (config.modules.pos === false): the POS routes answer 403 even if a role
 * still carries a POS permission (e.g. after a downgrade). Needs `request.tenant` (resolveTenant runs first).
 */
export const requirePosProduct = requireProduct('pos')
