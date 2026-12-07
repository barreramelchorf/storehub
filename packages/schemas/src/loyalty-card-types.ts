/**
 * Loyalty card types (.kiro/specs/loyalty-card-types.md). `stamps` is the default and every program that existed before
 * the types is one. Shared by the API (rules, validation) and the admin panel (forms, scanner).
 */
import { z } from 'zod'

export const CARD_TYPES = ['stamps', 'coupon', 'cashback', 'gift', 'discount'] as const
export type CardType = (typeof CARD_TYPES)[number]

/** Types the product can create today. The database already accepts all of CARD_TYPES (each part adds its own). */
export const IMPLEMENTED_CARD_TYPES: readonly CardType[] = ['stamps', 'gift']

export const CARD_TYPE_LABELS: Record<CardType, string> = {
  stamps: 'Sellos', coupon: 'Cupón', cashback: 'Cashback', gift: 'Tarjeta de regalo', discount: 'Descuento',
}

/** Types whose card holds a money balance. */
export function isMoneyType(t: string | null | undefined): boolean {
  return t === 'gift' || t === 'cashback'
}

/** Unknown or missing value (old rows, bad input) is a stamps card. */
export function cardTypeOf(t: string | null | undefined): CardType {
  return (CARD_TYPES as readonly string[]).includes(t ?? '') ? (t as CardType) : 'stamps'
}

/** Whether customers can register by themselves from the public page (QR). Gift cards are issued by staff only. */
export function allowsPublicEnrollment(t: string | null | undefined): boolean {
  return cardTypeOf(t) !== 'gift'
}

// ─── Money (cents, never floats) ───────────────────────────────────────────

/** Largest balance a card can hold ($1,000,000.00). */
export const MAX_MONEY_BALANCE_CENTS = 100_000_000

export const MONEY_CURRENCY = 'MXN'

/**
 * "1250", "1,250.50", "$ 99.9", 12.5 → cents. null when it is not a valid amount: more than 2 decimals, a decimal
 * comma ("12,50" is ambiguous), a negative or non-numeric value, more than 9 integer digits. 0 is valid here; callers
 * that need a positive amount check it.
 */
export function parseMoneyToCents(input: unknown): number | null {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return null
    const cents = Math.round(input * 100)
    if (Math.abs(input * 100 - cents) > 1e-6) return null
    return cents <= 999_999_999_99 ? cents : null
  }
  if (typeof input !== 'string') return null
  const s = input.replace(/[\s$]/g, '')
  if (!/^(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(s)) return null
  const [whole, frac = ''] = s.replace(/,/g, '').split('.')
  if (whole.length > 9) return null
  return Number(whole) * 100 + Number((frac + '00').slice(0, 2))
}

/** Like parseMoneyToCents but accepts a leading "-" or "+" (manual balance corrections). */
export function parseSignedMoneyToCents(input: unknown): number | null {
  if (typeof input === 'number') {
    const abs = parseMoneyToCents(Math.abs(input))
    return abs === null ? null : (input < 0 ? -abs : abs)
  }
  if (typeof input !== 'string') return null
  const t = input.trim()
  const neg = t.startsWith('-')
  const abs = parseMoneyToCents(t.replace(/^[-+]\s*/, ''))
  return abs === null ? null : (neg ? -abs : abs)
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

/** Percent (basis points) of an amount, rounded DOWN to the cent: 5 % = 500. */
export function percentOfCents(amountCents: number, percentBp: number): number {
  return Math.floor((amountCents * percentBp) / 10_000)
}

// ─── Rules of each type (program.typeConfig) ───────────────────────────────

export const DEFAULT_GIFT_MAX_OPERATION_CENTS = 500_000 // $5,000.00 (decision D8)

export const giftConfigSchema = z.object({
  // Largest amount for one load or one spend (typo guard).
  maxOperationCents: z.number().int().min(100).max(100_000_00).default(DEFAULT_GIFT_MAX_OPERATION_CENTS),
  // Whether a card can be reloaded after it was sold.
  allowTopUp: z.boolean().default(true),
})
export type GiftConfig = z.infer<typeof giftConfigSchema>

export type TypeConfigResult = { ok: true; config: Record<string, unknown> } | { ok: false; error: string }

/** Validate and complete the rules of a type. Stamps has none ({}). Types not built yet are rejected. */
export function validateTypeConfig(cardType: CardType, raw: unknown): TypeConfigResult {
  if (!IMPLEMENTED_CARD_TYPES.includes(cardType)) return { ok: false, error: 'Este tipo de tarjeta todavía no está disponible' }
  if (cardType === 'stamps') return { ok: true, config: {} }
  const parsed = giftConfigSchema.safeParse(raw ?? {})
  if (!parsed.success) return { ok: false, error: parsed.error.errors[0]?.message ?? 'Reglas de la tarjeta inválidas' }
  return { ok: true, config: parsed.data }
}

/** Rules of a gift program from the stored JSON (missing or invalid keys use the defaults). */
export function giftConfigOf(raw: unknown): GiftConfig {
  const parsed = giftConfigSchema.safeParse(raw ?? {})
  return parsed.success ? parsed.data : giftConfigSchema.parse({})
}

/** Check one amount against the program's limit; returns the Spanish message for the cashier, or null when fine. */
export function amountProblem(amountCents: number | null, maxOperationCents: number): string | null {
  if (amountCents === null) return 'Escribe un monto válido (hasta 2 decimales, por ejemplo 150.50)'
  if (amountCents <= 0) return 'El monto debe ser mayor a cero'
  if (amountCents > maxOperationCents) return `El monto máximo por operación es ${formatMoney(maxOperationCents)}`
  return null
}
