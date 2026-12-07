/**
 * Pure rules of the landing demo (.kiro/specs/landing.md). No database, no I/O, so they are unit tested directly.
 * The routes (routes/loyalty-demo.ts) feed these functions rows and act on the result.
 */
import crypto from 'node:crypto'

/** Slug of the landing demo store (DEMO_TENANT_SLUG, default demo-storehub). */
export function demoTenantSlug(raw: string | undefined = process.env.DEMO_TENANT_SLUG): string {
  return (raw ?? 'demo-storehub').trim()
}

/**
 * Whether a store is the landing demo store: its slug is the configured one OR it carries `config.demo = true`. Either is
 * enough, so a missing flag never turns the demo store into a normal store. Only routes/loyalty-demo.ts may operate on it.
 */
export function isDemoTenant(t: { slug: string; config?: unknown } | null | undefined, slug: string = demoTenantSlug()): boolean {
  if (!t) return false
  return (!!slug && t.slug === slug) || (t.config as { demo?: boolean } | null | undefined)?.demo === true
}

/** An expired landing demo card (voided with demo_expires_at): its last pass must not carry the visitor's name. */
export function isRedactedDemoCard(c: { status?: string | null; demoExpiresAt?: Date | null } | null | undefined): boolean {
  return !!c?.demoExpiresAt && (c.status === 'voided' || c.status === 'blocked')
}

export const DEMO_TTL_MS = 24 * 3600_000
/**
 * Prizes one demo card may ever earn (its whole 24 h life), counted in points: 3 × the program goal. It bounds every way of
 * earning (visits and "Ganar mi premio") with one number that follows the program (15 stamps with a goal of 5).
 */
export const DEMO_MAX_PRIZES = 3
export const demoMaxEarned = (goal: number) => DEMO_MAX_PRIZES * goal
/** Simulated notices per card (birthday and last-visit once each, offers rotate among the examples) and the total of all notices. */
export const DEMO_MAX_ONCE_NOTICES = 1
export const DEMO_MAX_OFFERS = 6
export const DEMO_MAX_NOTICES_PER_CARD = 30
/** Prizes one demo card may redeem. */
export const DEMO_MAX_REDEEMS = 3
/** Minimum time between two visits of the same card (replaces the one-stamp-per-day rule, off only for the demo). */
export const DEMO_MIN_GAP_MS = 3000
/** Demo cards alive at once, and created per hour, across all visitors. Counted in the database. */
export const DEMO_MAX_LIVE_CARDS = 2000
export const DEMO_MAX_CREATED_PER_HOUR = 600
/**
 * Demo actions (cards created + visits + redemptions) the whole site accepts per minute, counted in the database. Every
 * action makes the phone pull the pass again (about 150 ms of API CPU each, see TECH_DEBT "Pases de Wallet"), so this keeps
 * a promotion peak from starving the real stores that share the API. Override with DEMO_MAX_ACTIONS_PER_MINUTE.
 */
export function demoMaxActionsPerMinute(raw: string | undefined = process.env.DEMO_MAX_ACTIONS_PER_MINUTE): number {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : 300
}
export const demoOverloaded = (actionsLastMinute: number, max: number = demoMaxActionsPerMinute()) => actionsLastMinute >= max

/** Google Wallet sounds at most this many notifications per card per day. */
export const GOOGLE_SOUNDS_PER_DAY = 3
/** The worker voids a card at expiry and deletes it this long after, so the phone can receive the "voided" first. */
export const DEMO_DELETE_AFTER_MS = 3600_000

export const DEMO_NAME_MAX = 40

/** Name typed by the visitor: no control characters or line breaks, whitespace collapsed, 1..40 characters. */
export function cleanDemoName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const name = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim()
  if (name.length < 1 || name.length > DEMO_NAME_MAX) return null
  return name
}

export function newDemoToken(): string {
  return crypto.randomBytes(32).toString('base64url')
}

export function hashDemoToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}

/** Constant-time check of a token against the stored hash. Missing or malformed values never match. */
export function demoTokenMatches(token: unknown, storedHash: string | null | undefined): boolean {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100 || !storedHash) return false
  const a = Buffer.from(hashDemoToken(token), 'hex')
  const b = Buffer.from(storedHash, 'hex')
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

export function isDemoExpired(expiresAt: Date | null | undefined, now: Date = new Date()): boolean {
  return !expiresAt || expiresAt.getTime() <= now.getTime()
}

export interface DemoCardCounts {
  /** Points earned in total by movements of the system user (visits and "Ganar mi premio"), redeems not subtracted. */
  earned: number
  /** Notices already sent to the card (visit, prize, redeem and the simulated ones). */
  noticesTotal: number
  /** Time of the last notice sent to the card. */
  lastNoticeAt: Date | null
}

export type SendDecision = { ok: true } | { ok: false; reason: 'too_fast' | 'max_points' | 'max_notices'; retryAfterMs?: number }

function gap(lastNoticeAt: Date | null, now: Date): number {
  return lastNoticeAt ? DEMO_MIN_GAP_MS - (now.getTime() - lastNoticeAt.getTime()) : 0
}

/** Whether the card may take one more demo stamp (one visit). The one-stamp-per-day rule is not asked here. */
export function canStamp(o: DemoCardCounts & { goal: number; pointsPerVisit?: number; now?: Date }): SendDecision {
  const now = o.now ?? new Date()
  if (o.earned + (o.pointsPerVisit ?? 1) > demoMaxEarned(o.goal)) return { ok: false, reason: 'max_points' }
  if (o.noticesTotal >= DEMO_MAX_NOTICES_PER_CARD) return { ok: false, reason: 'max_notices' }
  const wait = gap(o.lastNoticeAt, now)
  if (wait > 0) return { ok: false, reason: 'too_fast', retryAfterMs: wait }
  return { ok: true }
}

/** Stamps "Ganar mi premio" adds: up to the NEXT multiple of the goal (2 of 5 → 3; 0 of 5 → 5; 5 of 5 → 5, a second prize). */
export function winAmount(points: number, goal: number): number {
  return goal - (((points % goal) + goal) % goal)
}

export type WinDecision = { ok: true; add: number } | { ok: false; reason: 'too_fast' | 'max_points' | 'max_notices'; retryAfterMs?: number }

/** Whether "Ganar mi premio" may fill the card (never past 3 prizes in total). */
export function canWin(o: DemoCardCounts & { points: number; goal: number; now?: Date }): WinDecision {
  const now = o.now ?? new Date()
  const add = winAmount(o.points, o.goal)
  if (o.earned + add > demoMaxEarned(o.goal)) return { ok: false, reason: 'max_points' }
  if (o.noticesTotal >= DEMO_MAX_NOTICES_PER_CARD) return { ok: false, reason: 'max_notices' }
  const wait = gap(o.lastNoticeAt, now)
  if (wait > 0) return { ok: false, reason: 'too_fast', retryAfterMs: wait }
  return { ok: true, add }
}

export type DemoNoticeKind = 'visit' | 'prize' | 'redeem' | 'birthday' | 'inactive' | 'offer'
export type SimulatedKind = 'birthday' | 'inactive' | 'offer'
export const SIMULATED_KINDS: readonly SimulatedKind[] = ['birthday', 'inactive', 'offer']

/**
 * Example offers (fixed text, no free text: a screenshot can never carry an insult signed by the demo store). They rotate in this
 * order and the same text never goes twice in a row, because an iPhone does not notify a text equal to the previous one.
 * Variables are filled by renderCampaignMessage, the same render a real campaign uses per card.
 */
export const DEMO_OFFERS: readonly string[] = [
  '¡{nombre}, hoy 2x1 en capuchinos! Muestra tu tarjeta y aprovecha.',
  '{nombre}, solo esta semana: una galleta de regalo con tu café.',
  '¡Hola {nombre}! Llevas {progreso}. Ven hoy y te acercas a tu {premio}.',
  '{nombre}, este fin de semana: 15% de descuento en toda la carta.',
]
export const offerVariant = (offersSent: number): number => ((offersSent % DEMO_OFFERS.length) + DEMO_OFFERS.length) % DEMO_OFFERS.length

export interface SimulatedCounts extends DemoCardCounts { birthday: number; inactive: number; offer: number }
export type NoticeDecision =
  | { ok: true; variant?: number }
  | { ok: false; reason: 'already' | 'max_offers' | 'max_notices' | 'too_fast'; retryAfterMs?: number }

/** Whether a simulated notice may go to the card: birthday and last-visit once, offers up to 6, 30 notices in total, 3 s apart. */
export function canSendNotice(kind: SimulatedKind, c: SimulatedCounts, now: Date = new Date()): NoticeDecision {
  if (kind !== 'offer' && c[kind] >= DEMO_MAX_ONCE_NOTICES) return { ok: false, reason: 'already' }
  if (kind === 'offer' && c.offer >= DEMO_MAX_OFFERS) return { ok: false, reason: 'max_offers' }
  if (c.noticesTotal >= DEMO_MAX_NOTICES_PER_CARD) return { ok: false, reason: 'max_notices' }
  const wait = gap(c.lastNoticeAt, now)
  if (wait > 0) return { ok: false, reason: 'too_fast', retryAfterMs: wait }
  return kind === 'offer' ? { ok: true, variant: offerVariant(c.offer) } : { ok: true }
}

export function canRedeem(redeems: number): boolean {
  return redeems < DEMO_MAX_REDEEMS
}

/** Notices with sound Google still allows on the card today: 3 per card per 24 h, each notice sent counts (visit, prize, redeem and the simulated ones). */
export function soundsLeft(noticesLast24h: number): number {
  return Math.max(0, GOOGLE_SOUNDS_PER_DAY - Math.max(0, noticesLast24h))
}

/** The next notice of this card will probably arrive without sound on Android. Only a hint for the page, never a reason to refuse. */
export function androidMaySkipSound(noticesLast24h: number): boolean {
  return soundsLeft(noticesLast24h) === 0
}

export type DemoInstall = 'yes' | 'no' | 'unknown'

/**
 * What the page says about installation. iPhone is certain (the device registers/unregisters with us). Android is
 * only a hint (Google's callbacks are best-effort), so it is never used to block anything:
 *  - iPhone registered → yes (iphone).
 *  - Google link opened and Google says it has users → yes (android).
 *  - Google link opened, no confirmation yet → unknown.
 *  - nothing opened → no.
 */
export function demoInstallState(o: { appleDevices: number; googleLinkOpened: boolean; googleHasUsers: boolean | null }): { installed: DemoInstall; iphone: boolean; android: boolean } {
  const iphone = o.appleDevices > 0
  const android = o.googleHasUsers === true
  if (iphone || android) return { installed: 'yes', iphone, android }
  return { installed: o.googleLinkOpened ? 'unknown' : 'no', iphone, android }
}

/** Remaining life in whole minutes (never negative). */
export function minutesLeft(expiresAt: Date, now: Date = new Date()): number {
  return Math.max(0, Math.ceil((expiresAt.getTime() - now.getTime()) / 60_000))
}
