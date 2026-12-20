/**
 * Single source of truth for the POS charge total: subtotal minus the manual
 * discount and any campaign offer discount, plus tip.
 *
 * Every charge path must use this — the summary's "Cobrar", the Point terminal
 * button and the tip-reminder flow. When they diverge (e.g. the tip reminder
 * forgot the campaign discount) the terminal charges the customer more than
 * the sale total, and register-sale then rejects the paid order with
 * amount_mismatch.
 */
export function computePosTotal(subtotal: number, discount: number, campaignDiscount: number, tip: number): number {
  // Same cap as the server (resolveManualDiscount): the manual discount never takes the total below zero, so what the
  // screen shows is what the server records. Compared in cents to avoid float noise.
  const maxCents = Math.max(Math.round((subtotal - campaignDiscount) * 100), 0)
  const discountCents = Math.min(Math.max(Math.round((Number.isFinite(discount) ? discount : 0) * 100), 0), maxCents)
  return Math.round((subtotal - campaignDiscount + tip) * 100 - discountCents) / 100
}
