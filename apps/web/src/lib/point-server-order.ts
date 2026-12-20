// Point charge decided by the server (batch L21, decision D-5). With the store switch `modules.pointServerOrder` ON
// the POS sends the CART to /api/admin/point/charge, never an amount: the server prices it, freezes it and charges the
// terminal exactly its total. register-sale then only needs the order id. Pure helpers, so they can be tested.

export interface ChargeCartLine { productId: string; quantity: number; modifiers?: Array<{ id: string; name?: string; quantity?: number }> }

/**
 * Body of the charge. Only what the cashier decided travels: lines (ids and quantities, never prices), cards, the
 * discount and tip typed, who the sale is for, the checkout key (a retry or double tap finds the same charge) and the
 * total the screen shows (the server refuses to charge a different one without asking the cashier).
 */
export function buildServerChargeBody(args: {
  cart: ChargeCartLine[]
  loyaltyCards?: Array<{ token: string; confirmLate?: boolean; rewardItemIndex?: number }>
  discount: number
  tip: number
  expectedTotal: number
  clientRequestId: string
  onBehalfOfUserId?: string
}) {
  return {
    items: args.cart.map((i) => ({
      productId: i.productId,
      quantity: i.quantity,
      // The extra's name travels only so an error can name it; the price is never sent.
      ...(i.modifiers?.length ? { modifiers: i.modifiers.map((m) => ({ id: m.id, ...(m.name ? { name: m.name } : {}), quantity: m.quantity ?? 1 })) } : {}),
    })),
    ...(args.loyaltyCards?.length ? { loyaltyCards: args.loyaltyCards } : {}),
    discount: args.discount,
    tip: args.tip,
    expectedTotal: args.expectedTotal,
    clientRequestId: args.clientRequestId,
    ...(args.onBehalfOfUserId ? { onBehalfOfUserId: args.onBehalfOfUserId } : {}),
  }
}

/** A charge that was sent to the terminal and not closed yet. Kept so a reload or a closed tab does not lose the screen. */
export interface PendingPointOrder { orderId: string; total: number; comandaId?: string; at: number }
/** MP expires an unpaid order in 5 minutes, the server settles it in under 10; after an hour the screen is not resumed. */
export const PENDING_POINT_MAX_AGE_MS = 60 * 60_000

export function readPendingPointOrder(raw: string | null, now = Date.now()): PendingPointOrder | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw)
    if (typeof v?.orderId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(v.orderId)) return null
    if (typeof v.total !== 'number' || !Number.isFinite(v.total) || typeof v.at !== 'number') return null
    if (now - v.at > PENDING_POINT_MAX_AGE_MS || v.at > now + 60_000) return null
    return { orderId: v.orderId, total: v.total, at: v.at, ...(typeof v.comandaId === 'string' ? { comandaId: v.comandaId } : {}) }
  } catch { return null }
}
