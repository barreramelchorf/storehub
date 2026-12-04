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
  return Math.round((subtotal - discount - campaignDiscount + tip) * 100) / 100
}
