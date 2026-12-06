// Loyalty prizes in the POS cart — mirrors applyRewardUnits / parseSaleCards in apps/api/src/lib/loyalty/pos-logic.ts.
// The server recomputes everything at checkout; this sets what the cashier sees and the amount Point charges, so both
// must agree (apps/web/src/lib/__tests__/pos-rewards.test.ts). A free unit is worth the product's catalog price
// (modifiers are charged); campaigns run without the free units; only stamping cards need a paid unit each.
export interface RewardCartLine { productId: string; price: number; quantity: number; modifiers?: Array<{ price: number; quantity?: number }> }
export interface RewardCard { cardId: string; rewardLineKey?: string }

/** Identifies a cart line (product + modifier combination), stable while the cart changes. */
export function lineKey(i: { productId: string; modifiers?: Array<{ id?: string; quantity?: number }> }): string {
  return `${i.productId}|${(i.modifiers ?? []).map((m) => `${m.id}:${m.quantity ?? 1}`).sort().join(',')}`
}

export function rewardPlan<L extends RewardCartLine & { modifiers?: Array<{ id?: string; price: number; quantity?: number }> }>(cart: L[], cards: RewardCard[]) {
  const rewardUnits = cart.map(() => 0)
  const rewardIndex = new Map<string, number>() // cardId → cart index
  for (const c of cards) {
    if (!c.rewardLineKey) continue
    const idx = cart.findIndex((l, k) => lineKey(l as any) === c.rewardLineKey && rewardUnits[k] < l.quantity)
    if (idx === -1) continue
    rewardUnits[idx]++
    rewardIndex.set(c.cardId, idx)
  }
  const unitAmount = cart.map((l) => {
    const mods = (l.modifiers ?? []).reduce((s, m) => s + m.price * (m.quantity ?? 1), 0)
    return Math.round(Math.min(l.price - mods, l.price) * 100) / 100
  })
  const rewardDiscount = Math.round(cart.reduce((s, _l, k) => s + rewardUnits[k] * unitAmount[k], 0) * 100) / 100
  const campaignCart = cart.map((l, k) => ({ ...l, quantity: l.quantity - rewardUnits[k] })).filter((l) => l.quantity > 0)
  const units = cart.reduce((n, l) => n + l.quantity, 0)
  const paidUnits = units - rewardUnits.reduce((n, q) => n + q, 0)
  const stampingCards = cards.filter((c) => !rewardIndex.has(c.cardId)).length
  return { rewardUnits, rewardIndex, unitAmount, rewardDiscount, campaignCart, paidUnits, stampingCards, tooManyCards: stampingCards > paidUnits }
}
