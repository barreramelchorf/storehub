/**
 * Per-program notification settings (admin "Notificaciones" section) and message rendering.
 * Shared by the API (what the passes send) and the admin panel (prefilled text + example).
 *
 * Sent today: `earn` (each counted visit), `prize` (the visit that reaches the reward) and `redeem`
 * (a prize handed over at the counter).
 * `birthday` and `inactive` are saved but NOT sent yet: they need the scheduled worker
 * (see TECH_DEBT "Lealtad — avisos programados").
 */
import { z } from 'zod'
import { rewardProgress, stampState } from './loyalty-stamps'
import { cardTypeOf, type CardType } from './loyalty-card-types'
import { formatMoney, isMoneyType } from './money'

export const NOTIFICATION_MESSAGE_MAX = 150

const message = z.string().trim().max(NOTIFICATION_MESSAGE_MAX, `Máximo ${NOTIFICATION_MESSAGE_MAX} caracteres`)
const item = z.object({ enabled: z.boolean(), message })

/** "Cerca del local" text limit: lock screens truncate long texts and there is no documented limit (stricter than the 150 above). */
export const NEARBY_MESSAGE_MAX = 60
/** What the program form sends for "Cerca del local" (see loyalty-nearby.ts; the location is NOT part of it). */
export const nearbyInputSchema = z.object({
  enabled: z.boolean(),
  message: z.string().trim().max(NEARBY_MESSAGE_MAX, `Máximo ${NEARBY_MESSAGE_MAX} caracteres`),
})
export type NearbyInput = z.infer<typeof nearbyInputSchema>

export const loyaltyNotificationsSchema = z.object({
  earn: item.optional(),
  prize: item.optional(),
  redeem: item.optional(),
  birthday: item.optional(),
  inactive: item.extend({ days: z.number().int().min(7).max(365) }).optional(),
  // Money cards with an expiry: N days before the balance expires (part 5).
  expiring: item.extend({ days: z.number().int().min(1).max(60) }).optional(),
  // Local hour (store time zone) when birthday / last-visit notices are sent. Default 10.
  sendHour: z.number().int().min(0).max(23).optional(),
  // "Cerca del local" (loyalty-nearby.ts): the program form sends enabled + text; the location is set by its own endpoint.
  nearby: nearbyInputSchema.optional(),
})
export type LoyaltyNotificationsInput = z.infer<typeof loyaltyNotificationsSchema>

export interface NotificationSetting { enabled: boolean; message: string }
export interface LoyaltyNotifications {
  earn: NotificationSetting
  prize: NotificationSetting
  redeem: NotificationSetting
  birthday: NotificationSetting
  inactive: NotificationSetting & { days: number }
  expiring: NotificationSetting & { days: number }
}

export const DEFAULT_NOTIFICATIONS: LoyaltyNotifications = {
  earn: { enabled: true, message: '¡Gracias por tu visita! Llevas {progreso}.' },
  prize: { enabled: true, message: '¡Ganaste {premio}! Muestra tu tarjeta en caja para canjearlo.' },
  redeem: { enabled: true, message: '¡Disfruta tu {premio}! Llevas {progreso} para el siguiente.' },
  birthday: { enabled: false, message: '¡Feliz cumpleaños, {nombre}! En {negocio} te esperamos para celebrarte.' },
  inactive: { enabled: false, days: 30, message: '{nombre}, ¡te extrañamos! Te faltan {faltan} para {premio}.' },
  expiring: { enabled: false, days: 7, message: 'Sin uso en tarjetas de sellos.' },
}

/**
 * Texts for money cards (gift). The slots keep their names so the panel, the scheduler and the passes work the same:
 * `earn` = a load ("Al cargar saldo"), `redeem` = a spend ("Al usar saldo"); `prize` has no meaning and stays off.
 */
export const GIFT_NOTIFICATIONS: LoyaltyNotifications = {
  earn: { enabled: true, message: '¡Cargamos {monto} a tu tarjeta! Tu saldo es {saldo}.' },
  prize: { enabled: false, message: 'Sin uso en tarjetas de saldo.' },
  redeem: { enabled: true, message: 'Usaste {monto}. Te quedan {saldo}.' },
  birthday: { enabled: false, message: '¡Feliz cumpleaños, {nombre}! En {negocio} te esperamos para celebrarte.' },
  inactive: { enabled: false, days: 30, message: '{nombre}, tienes {saldo} en tu tarjeta de {negocio}. ¡Te esperamos!' },
  // On by default: it only goes out when the program's balance expires (by default it never does).
  expiring: { enabled: true, days: 7, message: '{nombre}, tu saldo de {saldo} en {negocio} vence el {vence}. ¡Úsalo antes!' },
}

/** Cashback: `earn` = cashback earned in a purchase, `redeem` = balance used. */
export const CASHBACK_NOTIFICATIONS: LoyaltyNotifications = {
  ...GIFT_NOTIFICATIONS,
  earn: { enabled: true, message: '¡Ganaste {monto} de cashback! Tu saldo es {saldo}.' },
  redeem: { enabled: true, message: 'Usaste {monto} de tu saldo. Te quedan {saldo}.' },
}

/** Coupon: only `redeem` (the coupon was used) has a meaning among the counter notices. */
export const COUPON_NOTIFICATIONS: LoyaltyNotifications = {
  earn: { enabled: false, message: 'Sin uso en cupones.' },
  prize: { enabled: false, message: 'Sin uso en cupones.' },
  redeem: { enabled: true, message: '¡Gracias por usar tu cupón: {cupon}!' },
  birthday: { enabled: false, message: '¡Feliz cumpleaños, {nombre}! En {negocio} te esperamos para celebrarte.' },
  inactive: { enabled: false, days: 30, message: '{nombre}, todavía tienes tu cupón: {cupon}. ¡Te esperamos!' },
  expiring: { enabled: false, days: 7, message: 'Sin uso en cupones.' },
}

/** Discount: `redeem` = a use registered at the counter. */
export const DISCOUNT_NOTIFICATIONS: LoyaltyNotifications = {
  earn: { enabled: false, message: 'Sin uso en tarjetas de descuento.' },
  prize: { enabled: false, message: 'Sin uso en tarjetas de descuento.' },
  redeem: { enabled: false, message: '¡Gracias por tu visita, {nombre}! Tu {descuento} te espera la próxima vez.' },
  birthday: { enabled: false, message: '¡Feliz cumpleaños, {nombre}! En {negocio} te esperamos para celebrarte.' },
  inactive: { enabled: false, days: 30, message: '{nombre}, recuerda que tienes {descuento} en {negocio}.' },
  expiring: { enabled: false, days: 7, message: 'Sin uso en tarjetas de descuento.' },
}

/** Default notification texts of a card type. */
export function defaultNotificationsFor(cardType?: string | null): LoyaltyNotifications {
  if (cardType === 'discount') return DISCOUNT_NOTIFICATIONS
  if (cardType === 'coupon') return COUPON_NOTIFICATIONS
  if (cardType === 'cashback') return CASHBACK_NOTIFICATIONS
  return isMoneyType(cardType) ? GIFT_NOTIFICATIONS : DEFAULT_NOTIFICATIONS
}

/** Variables the admin can use in a message (shown as help in the panel). */
export const NOTIFICATION_VARIABLES = [
  { key: '{nombre}', help: 'nombre del cliente' },
  { key: '{negocio}', help: 'nombre de tu negocio' },
  { key: '{progreso}', help: 'ej. "3 de 10 sellos"' },
  { key: '{faltan}', help: 'ej. "7 sellos"' },
  { key: '{premio}', help: 'el premio del programa' },
] as const

/** Variables of money cards (the stamp ones, {progreso} {faltan} {premio}, mean nothing there). */
export const MONEY_NOTIFICATION_VARIABLES = [
  { key: '{nombre}', help: 'nombre del cliente' },
  { key: '{negocio}', help: 'nombre de tu negocio' },
  { key: '{saldo}', help: 'ej. "$250.00"' },
  { key: '{monto}', help: 'lo que se cargó o se usó, ej. "$50.00"' },
  { key: '{vence}', help: 'cuándo vence el saldo, ej. "31 dic 2026" (si el programa tiene vencimiento)' },
] as const

/** Variables of coupon cards. */
export const COUPON_NOTIFICATION_VARIABLES = [
  { key: '{nombre}', help: 'nombre del cliente' },
  { key: '{negocio}', help: 'nombre de tu negocio' },
  { key: '{cupon}', help: 'lo que da el cupón, ej. "2x1 en cafés"' },
  { key: '{usos}', help: 'usos que le quedan, ej. "1 uso"' },
  { key: '{vence}', help: 'fecha de vencimiento, ej. "31 dic 2026"' },
] as const

/** Variables of discount cards. */
export const DISCOUNT_NOTIFICATION_VARIABLES = [
  { key: '{nombre}', help: 'nombre del cliente' },
  { key: '{negocio}', help: 'nombre de tu negocio' },
  { key: '{descuento}', help: 'ej. "10 % de descuento en bebidas"' },
  { key: '{vence}', help: 'fecha de vencimiento, ej. "31 dic 2026"' },
] as const

export function notificationVariablesFor(cardType?: string | null) {
  if (cardType === 'discount') return DISCOUNT_NOTIFICATION_VARIABLES
  if (cardType === 'coupon') return COUPON_NOTIFICATION_VARIABLES
  return isMoneyType(cardType) ? MONEY_NOTIFICATION_VARIABLES : NOTIFICATION_VARIABLES
}

/** Default local hour for scheduled notices (birthday, last visit). */
export const DEFAULT_NOTICE_SEND_HOUR = 10

/** Send hour from the stored notifications JSON (0..23), default 10. */
export function resolveNoticeSendHour(raw: unknown): number {
  const h = (raw && typeof raw === 'object' ? (raw as { sendHour?: unknown }).sendHour : undefined)
  return typeof h === 'number' && Number.isInteger(h) && h >= 0 && h <= 23 ? h : DEFAULT_NOTICE_SEND_HOUR
}

/** Stored value (possibly partial/old/empty) → full settings; an empty message uses the default. */
export function resolveNotifications(raw: unknown, cardType?: string | null): LoyaltyNotifications {
  const parsed = loyaltyNotificationsSchema.safeParse(raw ?? {})
  const v = parsed.success ? parsed.data : {}
  const defaults = defaultNotificationsFor(cardType)
  const pick = <K extends keyof LoyaltyNotifications>(k: K): LoyaltyNotifications[K] => {
    const d = defaults[k]
    const s = v[k] as Partial<LoyaltyNotifications[K]> | undefined
    return { ...d, ...(s ?? {}), message: s?.message?.trim() ? s.message.trim() : d.message }
  }
  return { earn: pick('earn'), prize: pick('prize'), redeem: pick('redeem'), birthday: pick('birthday'), inactive: pick('inactive'), expiring: pick('expiring') }
}

export interface NotificationContext {
  customerName: string
  businessName: string
  points: number
  rewardThreshold?: number | null
  rewardDescription?: string | null
  /** Money cards: the card type, its balance after the movement and the amount moved (cents). */
  cardType?: CardType | string | null
  balanceCents?: number
  amountCents?: number
  /** Coupon cards: what the coupon gives, uses left and the expiry already formatted ("31 dic 2026"). */
  couponDescription?: string
  usesLeft?: number | null
  expiresText?: string | null
  /** Discount cards: the discount already written ("10 % de descuento en bebidas"). */
  discountText?: string
}

/**
 * Value to store as the card's last notice. iOS only notifies when the field VALUE changes, so a
 * message identical to the previous one (e.g. "¡Gracias por tu compra!" without variables)
 * gets an invisible zero-width space toggled at the end.
 */
export function nextNoticeValue(previous: string | null | undefined, text: string): string {
  return previous === text ? `${text}\u200B` : text
}

/**
 * {nombre}: the first word of the registered name, shown with a capital initial when it was typed all in capitals or
 * all in lower case ("ANA" / "ana" → "Ana", imports from other systems). A mixed-case name is left as typed
 * ("McDonald", "JoAnn"). Each part of a hyphenated name too ("ana-maría" → "Ana-María"). Display only: the stored
 * name does not change.
 */
export function displayFirstName(fullName: string): string {
  const first = fullName.trim().split(/\s+/)[0] || fullName.trim()
  const fix = (w: string) => {
    const lower = w.toLocaleLowerCase('es-MX')
    const upper = w.toLocaleUpperCase('es-MX')
    if (w !== lower && w !== upper) return w
    return lower.charAt(0).toLocaleUpperCase('es-MX') + lower.slice(1)
  }
  return first.split('-').map(fix).join('-')
}

/** Replace the {variables} of a message with the card's data. Unknown {words} stay as typed. */
export function renderNotification(template: string, ctx: NotificationContext): string {
  if (cardTypeOf(ctx.cardType) === 'discount') {
    const values: Record<string, string> = {
      nombre: displayFirstName(ctx.customerName), negocio: ctx.businessName, descuento: ctx.discountText ?? 'tu descuento',
      vence: ctx.expiresText ?? 'sin fecha de vencimiento', progreso: '', faltan: '', premio: ctx.discountText ?? 'tu descuento', saldo: '', monto: '', cupon: '', usos: '',
    }
    return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? values[k] : m)).replace(/\s{2,}/g, ' ').trim()
  }
  if (cardTypeOf(ctx.cardType) === 'coupon') {
    const n = ctx.usesLeft ?? 0
    const coupon: Record<string, string> = {
      nombre: displayFirstName(ctx.customerName), negocio: ctx.businessName, cupon: ctx.couponDescription ?? 'tu cupón',
      usos: n === 1 ? '1 uso' : `${n} usos`, vence: ctx.expiresText ?? 'sin fecha de vencimiento',
      progreso: '', faltan: '', premio: ctx.couponDescription ?? 'tu cupón', saldo: '', monto: '',
    }
    return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in coupon ? coupon[k] : m)).replace(/\s{2,}/g, ' ').trim()
  }
  if (isMoneyType(cardTypeOf(ctx.cardType))) {
    const saldo = formatMoney(ctx.balanceCents ?? 0)
    const money: Record<string, string> = {
      nombre: displayFirstName(ctx.customerName), negocio: ctx.businessName, saldo, progreso: saldo,
      monto: ctx.amountCents === undefined ? '' : formatMoney(ctx.amountCents), faltan: '', premio: '',
      vence: ctx.expiresText ?? 'sin fecha de vencimiento',
    }
    return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in money ? money[k] : m)).replace(/\s{2,}/g, ' ').trim()
  }
  const state = stampState(ctx.points, ctx.rewardThreshold)
  const progress = rewardProgress(ctx.points, ctx.rewardThreshold)
  const stamps = state.mode === 'stamps'
  const unit = (n: number) => (stamps ? (n === 1 ? 'sello' : 'sellos') : (n === 1 ? 'punto' : 'puntos'))
  const left = progress ? progress.threshold - progress.current : 0
  const values: Record<string, string> = {
    nombre: displayFirstName(ctx.customerName),
    negocio: ctx.businessName,
    progreso: progress ? `${progress.current} de ${progress.threshold} ${unit(progress.threshold)}` : `${ctx.points} ${unit(ctx.points)}`,
    faltan: progress ? `${left} ${unit(left)}` : '',
    premio: ctx.rewardDescription?.trim() || 'tu premio',
  }
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? values[k] : m)).replace(/\s{2,}/g, ' ').trim()
}
