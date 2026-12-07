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
/** Stamps one demo card may ever receive (its whole 24 h life). */
export const DEMO_MAX_STAMPS = 12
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

export type VisitDecision = { ok: true } | { ok: false; reason: 'too_fast' | 'max_stamps'; retryAfterMs?: number }

/** Whether the card may take one more demo stamp. `lastVisitAt` = time of its latest earn movement. */
export function canStamp(o: { stamps: number; lastVisitAt: Date | null; now?: Date }): VisitDecision {
  const now = o.now ?? new Date()
  if (o.stamps >= DEMO_MAX_STAMPS) return { ok: false, reason: 'max_stamps' }
  if (o.lastVisitAt) {
    const wait = DEMO_MIN_GAP_MS - (now.getTime() - o.lastVisitAt.getTime())
    if (wait > 0) return { ok: false, reason: 'too_fast', retryAfterMs: wait }
  }
  return { ok: true }
}

export function canRedeem(redeems: number): boolean {
  return redeems < DEMO_MAX_REDEEMS
}

/**
 * Whether the next notification of this card will probably not make a sound on Android: Google allows 3 sounded
 * notifications per card per day, and each visit or redeem is one. `recentMovements` = earn + redeem movements in
 * the last 24 hours. iPhone has no such limit, so this is only a hint for the page, never a reason to refuse.
 */
export function androidMaySkipSound(recentMovements: number): boolean {
  return recentMovements >= GOOGLE_SOUNDS_PER_DAY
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
