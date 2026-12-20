/**
 * "Cerca del local" on loyalty passes (spec .kiro/specs/loyalty-geo-notices.md).
 *
 * The pass carries the coordinates of the STORE and the phone decides when to suggest it (Apple `locations` +
 * `relevantText`, Google `merchantLocations`). StoreHub never receives the customer's position.
 *
 * Text: the default says the customer is near the business and invites them in. The business name is allowed in the text
 * ({negocio}: it is not private; the customer's own name is, because a lock screen is public).
 *
 * Where it lives (no migration): `loyalty_programs.notifications.nearby = { enabled, message, location }`.
 *  - `enabled` and `message` are edited from the program form (the web sends them).
 *  - `location` is set ONLY by PUT /api/admin/loyalty/location (the API copies it to every program of the store and keeps
 *    it when a program is saved). It is not in `tenants.config` because PUT /api/admin/settings replaces `config` as a whole
 *    with the fields of its form, so a saved Configuración would erase it silently.
 * Pure functions only (no database): shared by the API (pass content) and the panel (preview, validation).
 */
import { z } from 'zod'
import { stampState, rewardProgress } from './loyalty-stamps'
import { cardTypeOf, couponState, discountExpired, type CardType } from './loyalty-card-types'
import { renderNotification, NEARBY_MESSAGE_MAX, type NotificationContext } from './loyalty-notifications'


/** Rough box around Mexico. A point outside it is almost surely a typo (lat/lng swapped, missing minus sign). */
export const MEXICO_BOUNDS = { latMin: 14, latMax: 33, lngMin: -119, lngMax: -86 } as const

/** "19,4326" and "19.4326" both work; an empty box is "nothing typed" (Number('') would be 0, the classic wrong point). */
export function parseCoordinate(raw: string): number | null {
  const t = raw.trim().replace(',', '.')
  if (!t) return null
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

/** Why a point cannot be the store's location (Spanish, for the owner), or null when it is valid. */
export function nearbyLocationProblem(lat: unknown, lng: unknown): string | null {
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) return 'Escribe la latitud y la longitud como números.'
  if (lat < -90 || lat > 90) return 'La latitud va de -90 a 90.'
  if (lng < -180 || lng > 180) return 'La longitud va de -180 a 180.'
  if (lat === 0 && lng === 0) return 'Ese punto (0, 0) no es una ubicación real. Usa «Estoy en mi local» o escribe las coordenadas de tu local.'
  if (lat < MEXICO_BOUNDS.latMin || lat > MEXICO_BOUNDS.latMax || lng < MEXICO_BOUNDS.lngMin || lng > MEXICO_BOUNDS.lngMax) {
    return 'Ese punto no está en México. Revisa la ubicación (la longitud en México es negativa, por ejemplo -99.13).'
  }
  return null
}

/** Body of PUT /api/admin/loyalty/location. `confirmed` is the owner's explicit OK that the point is the store. */
export const nearbyLocationBodySchema = z.object({
  lat: z.number({ invalid_type_error: 'Escribe la latitud como número.', required_error: 'Falta la latitud.' }),
  lng: z.number({ invalid_type_error: 'Escribe la longitud como número.', required_error: 'Falta la longitud.' }),
  confirmed: z.literal(true, { errorMap: () => ({ message: 'Confirma que el punto es tu local.' }) }),
}).superRefine((v, ctx) => {
  const problem = nearbyLocationProblem(v.lat, v.lng)
  if (problem) ctx.addIssue({ code: 'custom', message: problem })
})


export interface NearbyLocation {
  lat: number
  lng: number
  /** ISO time the owner confirmed the point. */
  confirmedAt: string
  /** The store address text when the point was confirmed (to warn when the address changes later). */
  address: string | null
}
export interface NearbySettings { enabled: boolean; message: string; location: NearbyLocation | null }

/** Round to 6 decimals (about 0.1 m): more digits mean nothing and only clutter the pass. */
export const roundCoordinate = (n: number): number => Math.round(n * 1e6) / 1e6

/** Stored value (partial / old / empty) → settings. Anything malformed counts as "off, no location". */
export function resolveNearby(raw: unknown): NearbySettings {
  const n = (raw && typeof raw === 'object' ? (raw as { nearby?: unknown }).nearby : undefined) as Record<string, unknown> | undefined
  const loc = n?.location as Record<string, unknown> | undefined
  const location: NearbyLocation | null = loc && typeof loc.lat === 'number' && typeof loc.lng === 'number' && nearbyLocationProblem(loc.lat, loc.lng) === null
    ? { lat: loc.lat, lng: loc.lng, confirmedAt: typeof loc.confirmedAt === 'string' ? loc.confirmedAt : '', address: typeof loc.address === 'string' ? loc.address : null }
    : null
  return {
    enabled: n?.enabled === true && !!location, // no confirmed point = never on
    message: typeof n?.message === 'string' ? n.message.trim().slice(0, NEARBY_MESSAGE_MAX) : '',
    location,
  }
}

/**
 * Variables an owner may use in the text, per card type. No customer name (it would be readable on a locked screen) and no
 * money amounts (the balance can change without a re-issue and a lock screen is public). The business name is fine.
 */
export const NEARBY_VARIABLES: Record<CardType, Array<{ key: string; help: string }>> = {
  stamps: [
    { key: '{negocio}', help: 'nombre de tu negocio' },
    { key: '{faltan}', help: 'ej. "2 sellos"' },
    { key: '{progreso}', help: 'ej. "3 de 10 sellos"' },
    { key: '{premio}', help: 'el premio del programa' },
  ],
  coupon: [
    { key: '{negocio}', help: 'nombre de tu negocio' },
    { key: '{cupon}', help: 'lo que da el cupón' },
    { key: '{usos}', help: 'usos que le quedan' },
    { key: '{vence}', help: 'fecha de vencimiento' },
  ],
  discount: [
    { key: '{negocio}', help: 'nombre de tu negocio' },
    { key: '{descuento}', help: 'ej. "10 % de descuento"' },
    { key: '{vence}', help: 'fecha de vencimiento' },
  ],
  cashback: [
    { key: '{negocio}', help: 'nombre de tu negocio' },
  ],
  gift: [],
}

/**
 * Problem with the text of a program of this type (variables that are not allowed, or, when `example` is given, a text that
 * does not fit in NEARBY_MESSAGE_MAX once filled in with the real business name and card data), or null. Empty text is fine.
 */
export function nearbyMessageProblem(message: string, cardType?: string | null, example?: NotificationContext): string | null {
  const allowed = new Set(NEARBY_VARIABLES[cardTypeOf(cardType)].map((v) => v.key))
  const vars = [...message.matchAll(/\{(\w+)\}/g)].map((m) => m[0])
  for (const v of vars) {
    if (!allowed.has(v)) return allowed.size === 0 ? `Este tipo de tarjeta no admite variables como ${v} en este aviso.` : `La variable ${v} no se puede usar aquí. Puedes usar: ${[...allowed].join(' ')}.`
  }
  if (example && vars.length > 0) {
    const len = renderNotification(message, example).length
    if (len > NEARBY_MESSAGE_MAX) {
      return `Ya con los datos de tu tarjeta${vars.includes('{negocio}') ? ' y el nombre de tu negocio' : ''}, el texto mide ${len} caracteres y el máximo es ${NEARBY_MESSAGE_MAX}. Acórtalo.`
    }
  }
  return null
}

/** State of one card, for deciding whether its pass carries the location. */
export interface NearbyCardState {
  cardType: CardType | string | null | undefined
  /** Card status in the database: only 'active' cards are suggested. */
  status: string | null | undefined
  points: number
  rewardThreshold: number | null | undefined
  balanceCents: number
  /** Coupon / discount / money balance expiry. */
  expiresAt: Date | null
  usesLeft: number | null
  /** Landing demo store or demo card: never carries a location, whatever the settings say. */
  isDemo: boolean
  now?: Date
}

/**
 * Whether the pass should be suggested near the store: only while the customer can do something useful with it there.
 * Stamps: any active card. Discount: not expired. Coupon: has a use left and is not expired. Cashback: money on it and
 * the balance not expired. Gift: never (a one-off balance; a stale suggestion would be false).
 */
export function nearbyEligible(s: NearbyCardState): boolean {
  if (s.isDemo || s.status !== 'active') return false
  const now = s.now ?? new Date()
  switch (cardTypeOf(s.cardType)) {
    case 'stamps': return true
    case 'discount': return !discountExpired({ expiresAt: s.expiresAt }, now)
    case 'coupon': return couponState({ usesLeft: s.usesLeft, expiresAt: s.expiresAt }, now) === 'available'
    case 'cashback': return s.balanceCents > 0 && (!s.expiresAt || s.expiresAt.getTime() > now.getTime())
    default: return false // gift
  }
}

/**
 * One line of transparency for the customer, shown on the enrollment page only while the store has the feature on, and as
 * help in the panel. PENDING LEGAL REVIEW (Fernando's adviser) before turning the feature on in production: do not change
 * the meaning (the phone decides, StoreHub receives no location) without that review. Spec §10.
 */
export const NEARBY_PRIVACY_NOTE = 'Si tienes activada la ubicación para Wallet, tu teléfono puede mostrarte esta tarjeta cuando estés cerca de nuestro local. Esa decisión la toma tu teléfono: nosotros no recibimos ni guardamos tu ubicación. Puedes desactivarlo en los ajustes de tu teléfono.'

/** Name as it will be written in the text: single spaces, and null when empty or when it would break the {braces} checks. */
function cleanBusinessName(name: string | null | undefined): string | null {
  const n = (name ?? '').replace(/\s+/g, ' ').trim()
  return n && !/[{}]/.test(n) ? n : null
}

/**
 * Default text per card: tells the customer they are near the business and invites them in, and says nothing that is not
 * true for this card right now. Always at most NEARBY_MESSAGE_MAX characters once filled in: with the business name when it
 * fits ("Estás cerca de Café Luna. ¡Pasa por tu sello!"), otherwise without it ("Estás muy cerca. ¡Pasa por tu sello!").
 * A word is never cut. Length is counted in UTF-16 units, the same way the limit is validated (an emoji counts 2: safe side).
 */
export function defaultNearbyText(s: Pick<NearbyCardState, 'cardType' | 'points' | 'rewardThreshold'> & { businessName?: string | null; discountText?: string | null }): string {
  const type = cardTypeOf(s.cardType)
  if (type === 'gift') return ''
  const name = cleanBusinessName(s.businessName)
  const leads = [...(name ? [`Estás cerca de ${name}.`] : []), 'Estás muy cerca.']
  // Each tail is tried with every lead before the next (shorter) tail, so a long discount text degrades to "descuento".
  let tails: string[]
  switch (type) {
    case 'discount': {
      const d = (s.discountText ?? '').replace(/\s+/g, ' ').trim()
      tails = [...(d && !/[{}]/.test(d) ? [`Tu ${d} te espera`] : []), 'Tu descuento te espera']
      break
    }
    case 'coupon': tails = ['Tu cupón sigue vigente']; break
    case 'cashback': tails = ['Tienes saldo para usar']; break
    default: {
      const state = stampState(s.points, s.rewardThreshold)
      const progress = rewardProgress(s.points, s.rewardThreshold)
      const unit = state.mode === 'stamps' ? 'sello' : 'punto'
      if (progress && progress.prizes > 0) tails = ['¡Pasa por tu premio!']
      else if (progress && progress.threshold - progress.current === 1) tails = [`¡Te falta 1 ${unit}!`]
      else tails = [state.mode === 'stamps' ? '¡Pasa por tu sello!' : '¡Pasa a sumar puntos!']
    }
  }
  for (const tail of tails) {
    for (const lead of leads) {
      const text = `${lead} ${tail}`
      if (text.length <= NEARBY_MESSAGE_MAX) return text
    }
  }
  return `Estás muy cerca. ${tails[tails.length - 1]}`
}

/**
 * Text of the suggestion for one card. The program's own text is rendered with the shared notice renderer; when it is
 * empty, uses a variable this card cannot fill (e.g. {faltan} without a goal, {vence} without a date), or comes out too
 * long, the default text of the type is used instead (never a text with a hole in it).
 */
export function nearbyText(message: string, ctx: NotificationContext, s: Pick<NearbyCardState, 'cardType' | 'points' | 'rewardThreshold'> & { hasExpiry?: boolean }): string {
  const custom = message.trim()
  if (custom) {
    const vars = [...custom.matchAll(/\{(\w+)\}/g)].map((m) => m[0])
    const allowed = new Set(NEARBY_VARIABLES[cardTypeOf(s.cardType)].map((v) => v.key))
    const usable = vars.every((v) => allowed.has(v) && renderNotification(v, ctx) !== '' && renderNotification(v, ctx) !== v && !(v === '{vence}' && !s.hasExpiry))
    if (usable) {
      const out = renderNotification(custom, ctx)
      if (out && out.length <= NEARBY_MESSAGE_MAX && !/[{}]/.test(out)) return out
    }
  }
  return defaultNearbyText({ ...s, businessName: ctx.businessName, discountText: ctx.discountText })
}

export interface NearbyPassLocation { latitude: number; longitude: number; text: string }
/**
 * What goes on the pass: `null` = no location (feature off, no confirmed point, or the card is not eligible).
 * `configured` tells the Google builder whether to send an explicit "clear" (a PATCH only merges): true when the program
 * has a confirmed point, so a card that stops being eligible, or a program that turns the feature off, loses it.
 */
export interface NearbyPassData { configured: boolean; location: NearbyPassLocation | null }

export function nearbyForPass(settings: NearbySettings, state: NearbyCardState, ctx: NotificationContext): NearbyPassData {
  if (!settings.location || state.isDemo) return { configured: false, location: null }
  if (!settings.enabled || !nearbyEligible(state)) return { configured: true, location: null }
  return {
    configured: true,
    location: {
      latitude: roundCoordinate(settings.location.lat),
      longitude: roundCoordinate(settings.location.lng),
      text: nearbyText(settings.message, ctx, { ...state, hasExpiry: !!state.expiresAt }),
    },
  }
}
