/**
 * Money and percent display, and which card types hold money. No Zod and no other module: the public landing page
 * (PassPreview) imports it by its own subpath (`@storehub/schemas/money`) so it does not load the schemas. Money is
 * always integer cents, never floats.
 */

/** Types whose card holds a money balance. */
export function isMoneyType(t: string | null | undefined): boolean {
  return t === 'gift' || t === 'cashback'
}

/** 125050 → "$1,250.50". */
export function formatMoney(cents: number): string {
  const neg = cents < 0
  const abs = Math.abs(Math.round(cents))
  const whole = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${neg ? '-' : ''}$${whole}.${String(abs % 100).padStart(2, '0')}`
}

/** Shorter text for small screens (Google recommends ~7 characters): "$1,250" when there are no cents. */
export function formatMoneyShort(cents: number): string {
  return Math.abs(cents) % 100 === 0 ? formatMoney(cents).replace(/\.00$/, '') : formatMoney(cents)
}

/** 500 → "5 %", 250 → "2.5 %", 1275 → "12.75 %". */
export function formatPercentBp(bp: number): string {
  const whole = Math.floor(bp / 100)
  const frac = String(bp % 100).padStart(2, '0').replace(/0+$/, '')
  return `${whole}${frac ? `.${frac}` : ''} %`
}

/** Store setting `cashierDiscountMaxPercent` when the store never set it: no limit (nothing changes at deploy). */
export const DEFAULT_CASHIER_DISCOUNT_MAX_PERCENT = 100

/**
 * The most a percentage limit lets through, in integer cents, of `baseCents` (the items total after campaigns and
 * prizes). ONE rounding rule for the API and the POS: round DOWN to the cent (20 % of $33.33 = 666.6 cents -> $6.66),
 * so the discount never exceeds the stated percentage. Integer math only. A percent outside 0..100 or not an integer
 * is treated as the default (100): it cannot come from a validated save.
 */
export function maxDiscountCents(baseCents: number, percent: number): number {
  const base = Number.isFinite(baseCents) ? Math.max(Math.floor(baseCents), 0) : 0
  const p = Number.isInteger(percent) && percent >= 0 && percent <= 100 ? percent : DEFAULT_CASHIER_DISCOUNT_MAX_PERCENT
  return Math.floor((base * p) / 100)
}
