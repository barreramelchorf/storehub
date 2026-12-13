/**
 * Loyalty card types (.kiro/specs/loyalty-card-types.md). `stamps` is the default and every program that existed before
 * the types is one. Shared by the API (rules, validation) and the admin panel (forms, scanner).
 */
import { z } from 'zod'
import { formatMoney, formatPercentBp } from './money'

export const CARD_TYPES = ['stamps', 'coupon', 'cashback', 'gift', 'discount'] as const
export type CardType = (typeof CARD_TYPES)[number]

/** Types the product can create today. The database already accepts all of CARD_TYPES (each part adds its own). */
export const IMPLEMENTED_CARD_TYPES: readonly CardType[] = ['stamps', 'coupon', 'cashback', 'gift', 'discount']

export const CARD_TYPE_LABELS: Record<CardType, string> = {
  stamps: 'Sellos', coupon: 'Cupón', cashback: 'Cashback', gift: 'Tarjeta de regalo', discount: 'Descuento',
}


/** Unknown or missing value (old rows, bad input) is a stamps card. */
export function cardTypeOf(t: string | null | undefined): CardType {
  return (CARD_TYPES as readonly string[]).includes(t ?? '') ? (t as CardType) : 'stamps'
}

/**
 * Whether customers can register by themselves from the public page (QR). Gift cards are issued by staff only; a discount
 * program says it in its rules (`enrollment`). Every other type: yes.
 */
export function allowsPublicEnrollment(t: string | null | undefined, typeConfig?: unknown): boolean {
  const type = cardTypeOf(t)
  if (type === 'gift') return false
  if (type === 'discount') return (typeConfig as { enrollment?: string } | null | undefined)?.enrollment !== 'staff'
  return true
}

// ─── Add-ons (D14) ─────────────────────────────────────────────────────────
// Two add-ons on top of loyalty, turned on by the platform owner in /platform:
//  - `loyaltyMultiProgram`: more than one program of the SAME type,
//  - `loyaltyCardTypes`: the types other than stamps (one program of each without multi-program).
// Without the types add-on (never had it, or it was removed) a program of another type keeps working for what the
// customer already has: balance, valid coupons and discounts. Nothing new comes in (sales, reloads, enrollments,
// cashback), the same as a deactivated program (D11).

export interface LoyaltyAddons { multiProgram: boolean; cardTypes: boolean }

/** The add-ons of a tenant, from its `config`. Both depend on loyalty being on. */
export function loyaltyAddonsOf(tenantConfig: unknown): LoyaltyAddons {
  const m = ((tenantConfig as { modules?: Record<string, unknown> } | null | undefined)?.modules ?? {}) as Record<string, unknown>
  const loyalty = m.loyalty === true
  return { multiProgram: loyalty && m.loyaltyMultiProgram === true, cardTypes: loyalty && m.loyaltyCardTypes === true }
}

export const CARD_TYPES_ADDON_REQUIRED = 'Las tarjetas de regalo, cashback, cupón y descuento requieren el add-on de tipos de tarjeta.'
export const MULTI_PROGRAM_REQUIRED = 'Crear más de un programa del mismo tipo requiere el add-on de múltiples programas.'
/** Refusal for a sale, a reload or a hand-out on a program whose type the store no longer has. */
export const CARD_TYPES_ADDON_REMOVED = 'Esta tienda ya no tiene el add-on de tipos de tarjeta: no se pueden vender, recargar ni entregar tarjetas nuevas. El saldo y los cupones vigentes sí se pueden usar.'
/** Cashier-facing, on a program that takes nothing new (deactivated, or the add-on removed). */
export const CASHBACK_SPEND_ONLY = 'Este programa ya no da cashback. El cliente sí puede usar su saldo.'
export const GIFT_SPEND_ONLY = 'Esta tarjeta ya no se puede recargar. El cliente sí puede usar su saldo.'
export const CARD_TYPES_ADDON_REACTIVATE = 'Para reactivar este programa la tienda necesita el add-on de tipos de tarjeta.'

/** Whether the store may create (or reactivate) a program of this type. */
export function cardTypeAllowed(t: string | null | undefined, addons: LoyaltyAddons): boolean {
  return cardTypeOf(t) === 'stamps' || addons.cardTypes
}

/** Why a new program of `t` cannot be created, or null. `sameTypeCount`: programs of that type the store already has. */
export function programCreationProblem(t: string | null | undefined, addons: LoyaltyAddons, sameTypeCount: number): string | null {
  if (!cardTypeAllowed(t, addons)) return CARD_TYPES_ADDON_REQUIRED
  if (!addons.multiProgram && sameTypeCount >= 1) return MULTI_PROGRAM_REQUIRED
  return null
}

/** D11 + D14: whether a program takes anything new (sales, reloads, enrollments, cashback). Spending never depends on it. */
export function programTakesNew(program: { active: boolean; cardType: string | null }, addons: LoyaltyAddons): boolean {
  return program.active && cardTypeAllowed(program.cardType, addons)
}

/** Whether staff hand out the cards of the program from the panel (gift cards, discount cards issued by staff). */
export function issuedByStaff(t: string | null | undefined, typeConfig?: unknown): boolean {
  const type = cardTypeOf(t)
  return (type === 'gift' || type === 'discount') && !allowsPublicEnrollment(type, typeConfig)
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



/** Percent (basis points) of an amount, rounded DOWN to the cent: 5 % = 500. */
export function percentOfCents(amountCents: number, percentBp: number): number {
  return Math.floor((amountCents * percentBp) / 10_000)
}

// ─── Rules of each type (program.typeConfig) ───────────────────────────────

export const DEFAULT_GIFT_MAX_OPERATION_CENTS = 500_000 // $5,000.00 (decision D8)

export const giftConfigSchema = z.object({
  // Largest amount for one load or one spend (typo guard).
  maxOperationCents: z.number().int().min(100).max(100_000_00).default(DEFAULT_GIFT_MAX_OPERATION_CENTS),
  // Balance expiry (decision D2): null = never (default); N = months after the last load (a load renews the whole card).
  expiresMonths: z.number().int().min(1, 'El saldo debe durar al menos 1 mes').max(120).nullable().default(null),
  // Whether a card can be reloaded after it was sold.
  allowTopUp: z.boolean().default(true),
})
export type GiftConfig = z.infer<typeof giftConfigSchema>

export const DEFAULT_CASHBACK_MAX_OPERATION_CENTS = 200_000 // $2,000.00 (decision D8)

export const cashbackConfigSchema = z.object({
  // Percent of the purchase that comes back, in basis points (500 = 5 %). 0.01 % to 100 %.
  percentBp: z.number().int().min(1, 'El porcentaje debe ser mayor a 0').max(10_000, 'El porcentaje no puede pasar de 100 %'),
  // Purchases under this amount earn nothing (they can still be paid with the balance).
  minPurchaseCents: z.number().int().min(0).max(100_000_00).default(0),
  // Largest purchase total or balance use in one operation (typo guard).
  maxOperationCents: z.number().int().min(100).max(100_000_00).default(DEFAULT_CASHBACK_MAX_OPERATION_CENTS),
  // Balance expiry, as for gift cards: null = never; N = months after the last cashback or load.
  expiresMonths: z.number().int().min(1, 'El saldo debe durar al menos 1 mes').max(120).nullable().default(null),
})
export type CashbackConfig = z.infer<typeof cashbackConfigSchema>

/** "5" → 500, "2.5" → 250, "12.75" → 1275. null when not a percentage with up to 2 decimals. */
export function parsePercentToBp(input: unknown): number | null {
  const s = typeof input === 'number' ? String(input) : typeof input === 'string' ? input.replace(/[\s%]/g, '') : ''
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null
  const [whole, frac = ''] = s.split('.')
  return Number(whole) * 100 + Number((frac + '00').slice(0, 2))
}


/** What a cashback purchase does: the balance used, the base that earns, and the cashback (all in cents). */
export function cashbackOutcome(cfg: Pick<CashbackConfig, 'percentBp' | 'minPurchaseCents'>, purchaseCents: number, useBalanceCents = 0) {
  const base = purchaseCents - useBalanceCents
  const earnedCents = base > 0 && base >= cfg.minPurchaseCents ? percentOfCents(base, cfg.percentBp) : 0
  return { baseCents: base, earnedCents, toPayCents: Math.max(0, base) }
}

// ─── Coupon ───────────────────────────────────────────────────────────────

const YMD = /^\d{4}-\d{2}-\d{2}$/
/** A real calendar day as YYYY-MM-DD ("2027-02-31" is not: Date would roll it over to March). */
export function isCalendarYmd(s: unknown): s is string {
  if (typeof s !== 'string' || !YMD.test(s)) return false
  const [y, m, d] = s.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d
}
/** Validity of a coupon or discount card: none, N days after it is issued, or until a fixed last day (store time). */
export const validitySchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('none') }),
  z.object({ mode: z.literal('days'), days: z.number().int().min(1).max(3650) }),
  z.object({ mode: z.literal('until'), until: z.string().refine(isCalendarYmd, 'Fecha inválida') }),
])
export type Validity = z.infer<typeof validitySchema>

export const couponConfigSchema = z.object({
  // What the coupon gives, printed on the pass and shown to the cashier ("2x1 en cafés").
  description: z.string().trim().min(1, 'Escribe qué da el cupón').max(60, 'Máximo 60 caracteres'),
  // Uses per card (1 = single use).
  uses: z.number().int().min(1).max(10).default(1),
  // none = no expiry; days = N days after the customer registers; until = a fixed last day (YYYY-MM-DD, store time).
  validity: validitySchema.default({ mode: 'none' }),
  // Most coupons the program can hand out (null = no limit). Voided cards do not count.
  maxCards: z.number().int().min(1).max(1_000_000).nullable().default(null),
})
export type CouponConfig = z.infer<typeof couponConfigSchema>

export function couponConfigOf(raw: unknown): CouponConfig {
  const parsed = couponConfigSchema.safeParse(raw ?? {})
  return parsed.success ? parsed.data : couponConfigSchema.parse({ description: 'Cupón' })
}

/** Moment a business day ends (23:59:59.999 in the store time zone) as a UTC Date. Pure: Intl only. */
export function businessDayEnd(ymd: string, timeZone: string): Date {
  // Start of the NEXT day in the time zone, minus 1 ms. Found by correcting a UTC guess with the zone's offset at it.
  const [y, m, d] = ymd.split('-').map(Number)
  const next = new Date(Date.UTC(y, m - 1, d + 1))
  const guess = Date.UTC(next.getUTCFullYear(), next.getUTCMonth(), next.getUTCDate())
  const offsetAt = (t: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(t)).map((x) => [x.type, x.value]))
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t
  }
  let start = guess - offsetAt(guess)
  start = guess - offsetAt(start) // second pass: correct across an offset change
  return new Date(start - 1)
}

/** Business date (YYYY-MM-DD) of a moment in the store time zone. */
export function businessYmd(d: Date, timeZone: string): string {
  return d.toLocaleDateString('en-CA', { timeZone })
}

/** When a card issued at `issuedAt` expires (end of its last business day), or null when it does not. */
export function validityExpiry(validity: Validity, issuedAt: Date, timeZone: string): Date | null {
  if (validity.mode === 'none') return null
  if (validity.mode === 'until') return businessDayEnd(validity.until, timeZone)
  const [y, m, d] = businessYmd(issuedAt, timeZone).split('-').map(Number)
  const last = new Date(Date.UTC(y, m - 1, d + validity.days))
  return businessDayEnd(last.toISOString().slice(0, 10), timeZone)
}

/** Whether a fixed last day has passed (the program cannot hand out new cards). */
export function validityEnded(validity: Validity, now: Date, timeZone: string): boolean {
  return validity.mode === 'until' && businessDayEnd(validity.until, timeZone).getTime() < now.getTime()
}

/** When a coupon issued at `issuedAt` expires (end of its last business day), or null when it does not. */
export function couponExpiry(cfg: CouponConfig, issuedAt: Date, timeZone: string): Date | null {
  return validityExpiry(cfg.validity, issuedAt, timeZone)
}

/** Why the program cannot hand out more coupons right now (Spanish, for the customer), or null. */
export function couponClosedReason(cfg: CouponConfig, issuedCount: number, now: Date, timeZone: string): string | null {
  if (validityEnded(cfg.validity, now, timeZone)) return 'Esta promoción ya terminó.'
  if (cfg.maxCards !== null && issuedCount >= cfg.maxCards) return 'Ya se entregaron todos los cupones de esta promoción.'
  return null
}

// ─── Discount ─────────────────────────────────────────────────────────────

export const discountConfigSchema = z.object({
  // Discount for card holders, in basis points (1000 = 10 %).
  percentBp: z.number().int().min(1, 'El descuento debe ser mayor a 0').max(10_000, 'El descuento no puede pasar de 100 %'),
  // Optional condition printed with it ("en bebidas", "de lunes a jueves"). The cashier applies it.
  conditions: z.string().trim().max(60, 'Máximo 60 caracteres').default(''),
  validity: validitySchema.default({ mode: 'none' }),
  // public = customers register from the QR page; staff = only from the panel ("Entregar tarjeta de descuento").
  enrollment: z.enum(['public', 'staff']).default('public'),
})
export type DiscountConfig = z.infer<typeof discountConfigSchema>

export function discountConfigOf(raw: unknown): DiscountConfig {
  const parsed = discountConfigSchema.safeParse(raw ?? {})
  return parsed.success ? parsed.data : discountConfigSchema.parse({ percentBp: 1000 })
}

/** "10 % de descuento en bebidas". */
export function discountText(cfg: Pick<DiscountConfig, 'percentBp' | 'conditions'>): string {
  return `${formatPercentBp(cfg.percentBp)} de descuento${cfg.conditions ? ` ${cfg.conditions}` : ''}`
}

/** Discount on a purchase, rounded DOWN to the cent (never more than the stated percent). */
export function discountSavings(purchaseCents: number, percentBp: number): number {
  return percentOfCents(purchaseCents, percentBp)
}

/** A discount card is usable while active and not expired. */
export function discountExpired(card: { expiresAt: Date | string | null }, now: Date = new Date()): boolean {
  return !!card.expiresAt && new Date(card.expiresAt).getTime() < now.getTime()
}

export type CouponState = 'available' | 'used' | 'expired'
/** State of one coupon card. Used wins over expired (a used coupon stays "used" after its date). */
export function couponState(card: { usesLeft: number | null; expiresAt: Date | string | null }, now: Date = new Date()): CouponState {
  if ((card.usesLeft ?? 0) <= 0) return 'used'
  if (card.expiresAt && new Date(card.expiresAt).getTime() < now.getTime()) return 'expired'
  return 'available'
}

/**
 * Why a card can NOT be delivered again (panel "Entregar tarjeta", the counter QR, the recovery email and its link), or null.
 * One rule for the panel and the server. A delivered pass must be usable: a used or expired coupon and an expired discount
 * are already voided/expired on the phone. Gift and cashback cards stay deliverable even with $0 or an expired balance: the
 * card still works (a top-up or new cashback renews it).
 */
export function cardDeliveryProblem(
  card: { status: string; usesLeft?: number | null; expiresAt?: Date | string | null },
  cardType: string | null | undefined,
  opts: { now?: Date; timeZone?: string } = {},
): { staff: string; customer: string; short: string } | null {
  const now = opts.now ?? new Date()
  const date = (d: Date | string | null | undefined) => (d ? formatShortDate(d, opts.timeZone ?? 'America/Mexico_City') : '')
  const gone = 'Esta tarjeta ya no está disponible. Regístrate de nuevo o contacta al negocio.'
  if (card.status === 'blocked') return { staff: 'Este cliente está bloqueado; no se le puede entregar la tarjeta.', customer: gone, short: 'Bloqueada' }
  if (card.status === 'voided') return { staff: 'Esta tarjeta está anulada; no se puede entregar.', customer: gone, short: 'Anulada' }
  if (cardType === 'coupon') {
    const st = couponState({ usesLeft: card.usesLeft ?? null, expiresAt: card.expiresAt ?? null }, now)
    if (st === 'used') return { staff: 'Este cupón ya se usó; no se puede entregar.', customer: 'Este cupón ya se usó.', short: 'Cupón usado' }
    if (st === 'expired') return { staff: `Este cupón venció el ${date(card.expiresAt)}; no se puede entregar.`, customer: `Este cupón venció el ${date(card.expiresAt)}.`, short: 'Cupón vencido' }
  }
  if (cardType === 'discount' && discountExpired({ expiresAt: card.expiresAt ?? null }, now)) {
    return { staff: `Esta tarjeta de descuento venció el ${date(card.expiresAt)}; no se puede entregar.`, customer: `Esta tarjeta de descuento venció el ${date(card.expiresAt)}.`, short: 'Descuento vencido' }
  }
  return null
}

/**
 * "Entregar tarjeta" por un cajero (loyalty.scan): no para regalo ni cashback. Su QR es valor al portador (el pase de Apple no
 * está ligado a ningún Apple ID y el enlace de Google lo guarda cualquier cuenta): un cajero podría pasarse el saldo de un
 * cliente a su celular. Esas solo admin y gerente (loyalty.manage). Lo usan la API (403) y la pantalla.
 */
export function handoffNeedsManager(cardType: string | null | undefined): boolean {
  return cardType === 'gift' || cardType === 'cashback'
}

export const COUPON_STATE_LABELS: Record<CouponState, string> = { available: 'Disponible', used: 'Usado', expired: 'Vencido' }

/** "31 dic 2026" in the store time zone. */
export function formatShortDate(d: Date | string, timeZone: string): string {
  return new Date(d).toLocaleDateString('es-MX', { timeZone, day: 'numeric', month: 'short', year: 'numeric' }).replace('.', '')
}

export type TypeConfigResult = { ok: true; config: Record<string, unknown> } | { ok: false; error: string }

/** Validate and complete the rules of a type. Stamps has none ({}). Types not built yet are rejected. */
export function validateTypeConfig(cardType: CardType, raw: unknown): TypeConfigResult {
  if (!IMPLEMENTED_CARD_TYPES.includes(cardType)) return { ok: false, error: 'Este tipo de tarjeta todavía no está disponible' }
  if (cardType === 'stamps') return { ok: true, config: {} }
  if (cardType === 'discount') {
    const c = discountConfigSchema.safeParse(raw ?? {})
    if (!c.success) return { ok: false, error: c.error.errors[0]?.message ?? 'Reglas del descuento inválidas' }
    return { ok: true, config: c.data }
  }
  if (cardType === 'coupon') {
    const c = couponConfigSchema.safeParse(raw ?? {})
    if (!c.success) return { ok: false, error: c.error.errors[0]?.message ?? 'Reglas del cupón inválidas' }
    return { ok: true, config: c.data }
  }
  if (cardType === 'cashback') {
    const c = cashbackConfigSchema.safeParse(raw ?? {})
    if (!c.success) return { ok: false, error: c.error.errors[0]?.message ?? 'Reglas de la tarjeta inválidas' }
    return { ok: true, config: c.data }
  }
  const parsed = giftConfigSchema.safeParse(raw ?? {})
  if (!parsed.success) return { ok: false, error: parsed.error.errors[0]?.message ?? 'Reglas de la tarjeta inválidas' }
  return { ok: true, config: parsed.data }
}

/** Rules of a gift program from the stored JSON (missing or invalid keys use the defaults). */
export function giftConfigOf(raw: unknown): GiftConfig {
  const parsed = giftConfigSchema.safeParse(raw ?? {})
  return parsed.success ? parsed.data : giftConfigSchema.parse({})
}

/** Rules of a cashback program from the stored JSON (missing or invalid keys: 5 %, no minimum, default limit). */
export function cashbackConfigOf(raw: unknown): CashbackConfig {
  const parsed = cashbackConfigSchema.safeParse(raw ?? {})
  return parsed.success ? parsed.data : cashbackConfigSchema.parse({ percentBp: 500 })
}

// ─── Balance expiry (gift, cashback; part 5) ─────────────────────────────────

/** Balance expiry rule of a money program (months after the last load), or null when the balance never expires. */
export function balanceExpiryMonthsOf(cardType: string | null | undefined, raw: unknown): number | null {
  const t = cardTypeOf(cardType)
  if (t === 'gift') return giftConfigOf(raw).expiresMonths
  if (t === 'cashback') return cashbackConfigOf(raw).expiresMonths
  return null
}

/** YYYY-MM-DD plus N calendar months (the day is clamped: Jan 31 + 1 month = Feb 28/29). */
export function addMonthsYmd(ymd: string, months: number): string {
  const [y, m, d] = ymd.split('-').map(Number)
  const first = new Date(Date.UTC(y, m - 1 + months, 1))
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate()
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, lastDay))).toISOString().slice(0, 10)
}

/** YYYY-MM-DD plus N days. */
export function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

/** End of the business day N months after `at` (when a balance loaded at `at` expires). */
export function balanceExpiryAt(months: number, at: Date, timeZone: string): Date {
  return businessDayEnd(addMonthsYmd(businessYmd(at, timeZone), months), timeZone)
}

/** Minimum days of notice before an expiry applied to cards already issued (owner's rule, P2). */
export const EXPIRY_NOTICE_MIN_DAYS = 30

/**
 * Check the last day chosen for "Aplicar a tarjetas ya emitidas". Normal: at least today + 30 days. With the owner's
 * "bajo mi responsabilidad" override: any day from tomorrow on, never today or the past (no retroactive expiry).
 * Returns the Spanish problem, or null when the date can be used.
 */
export function expiryApplyProblem(ymd: string, now: Date, timeZone: string, underResponsibility: boolean): string | null {
  if (!isCalendarYmd(ymd)) return 'Elige una fecha válida.'
  const today = businessYmd(now, timeZone)
  if (ymd <= today) return 'La fecha debe ser a partir de mañana: el saldo nunca vence de inmediato.'
  if (!underResponsibility && ymd < addDaysYmd(today, EXPIRY_NOTICE_MIN_DAYS)) {
    return `Para avisar a tus clientes con al menos ${EXPIRY_NOTICE_MIN_DAYS} días, elige a partir del ${addDaysYmd(today, EXPIRY_NOTICE_MIN_DAYS)}.`
  }
  return null
}

/** Text the owner must type to apply an expiry with less than 30 days of notice. */
export const EXPIRY_OVERRIDE_WORD = 'ENTIENDO'

/** The operation limit of a money program (gift or cashback). */
export function maxOperationOf(cardType: string | null | undefined, raw: unknown): number {
  return cardTypeOf(cardType) === 'cashback' ? cashbackConfigOf(raw).maxOperationCents : giftConfigOf(raw).maxOperationCents
}

/** Texts of the public pages (registration, recovery) by card type. */
export function publicCardCopy(cardType: string | null | undefined) {
  const t = cardTypeOf(cardType)
  if (t === 'discount') return { tagline: 'Regístrate y obtén tu descuento.', use: 'Muéstrala en caja para recibir tu descuento.', recovered: 'Aquí está tu tarjeta de descuento.' }
  if (t === 'coupon') return { tagline: 'Regístrate y recibe tu cupón.', use: 'Muéstrala en caja para usar tu cupón.', recovered: 'Aquí está tu cupón.' }
  if (t === 'cashback') return { tagline: 'Gana cashback en cada compra.', use: 'Muéstrala en caja para ganar cashback y usar tu saldo.', recovered: 'Recuperamos tu tarjeta con tu saldo intacto.' }
  if (t === 'gift') return { tagline: 'Tarjeta de regalo.', use: 'Muéstrala en caja para usar tu saldo.', recovered: 'Aquí está tu tarjeta de regalo.' }
  return { tagline: 'Acumula puntos en cada visita.', use: 'Muéstrala en el negocio para acumular puntos en cada visita.', recovered: 'Recuperamos tu tarjeta con tus puntos intactos.' }
}

/** Check one amount against the program's limit; returns the Spanish message for the cashier, or null when fine. */
export function amountProblem(amountCents: number | null, maxOperationCents: number): string | null {
  if (amountCents === null) return 'Escribe un monto válido (hasta 2 decimales, por ejemplo 150.50)'
  if (amountCents <= 0) return 'El monto debe ser mayor a cero'
  if (amountCents > maxOperationCents) return `El monto máximo por operación es ${formatMoney(maxOperationCents)}`
  return null
}
