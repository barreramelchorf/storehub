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
