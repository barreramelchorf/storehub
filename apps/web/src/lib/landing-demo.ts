/**
 * Rules and requests of the landing demo (.kiro/specs/landing.md). Pure functions plus a small fetch wrapper, so the
 * behavior is unit tested without a browser. The component (components/landing/LandingDemo.tsx) only renders.
 */
import type { WalletPlatform } from './wallet-platform'

export type Installed = 'yes' | 'no' | 'unknown'

export interface DemoCard {
  cardId: string
  points: number
  goal: number
  prizeReady: boolean
  /** Prizes earned and not redeemed yet. */
  prizes: number
  rewardDescription: string | null
  canVisit: boolean
  /** "Ganar mi premio": how many stamps it would add and whether the card can still take it. */
  winAdd: number
  canWin: boolean
  canRedeem: boolean
  stampsLeft: number
  prizesLeft: number
  redeemsLeft: number
  installed: Installed
  iphone: boolean
  android: boolean
  /** Simulated notices (no real data): once flags, offers left, and the days of the program's "Te extrañamos". */
  notices: {
    birthday: { used: boolean; canSend: boolean }
    inactive: { used: boolean; canSend: boolean; days: number }
    offer: { sent: number; left: number; canSend: boolean }
  }
  noticesLast24h: number
  /** Notices with sound Google still allows today on this card (the page shows it on Android only). */
  soundsLeft: number
  androidMaySkipSound: boolean
  expiresAt: string
  minutesLeft: number
  appleUrl: string | null
  googleUrl: string | null
}

export interface DemoSession { cardId: string; token: string; appleUrl: string | null; googleUrl: string | null }
export interface DemoConfig {
  available: boolean; businessName?: string; goal?: number; rewardDescription?: string; ttlHours?: number; apple?: boolean; google?: boolean
  /** The demo store's look, to draw the card with PassPreview (the same component as the panel). */
  programName?: string
  programBranding?: Record<string, string | undefined>
  tenantBranding?: { primaryColor?: string; secondaryColor?: string; logoUrl?: string }
}

/**
 * Props for PassPreview (the panel's card preview) with the demo store's own program and colors, so the landing draws
 * the card with the same component and the same rules as the panel and the real pass (stampState, rewardProgress,
 * buildStampsSvg). Without config (API down) it falls back to PassPreview's neutral defaults.
 */
export function demoCardProps(config: DemoConfig | null | undefined, points: number) {
  return {
    businessName: config?.businessName ?? 'Tu negocio',
    programName: config?.programName ?? 'Tarjeta de sellos',
    programBranding: config?.programBranding ?? {},
    tenantBranding: config?.tenantBranding ?? {},
    samplePoints: points,
    rewardThreshold: config?.goal ?? 5,
    rewardDescription: config?.rewardDescription ?? null,
  }
}

export const DEMO_STORAGE_KEY = 'storehub-landing-demo'
export const DEMO_NAME_MAX = 40

/**
 * Privacy texts of the demo. Exact on purpose: our systems delete the card (and the worker erases the name in Google and in
 * the Apple pass when it expires), but the card stays on the phone as expired until the visitor removes it.
 */
export const PRIVACY_FORM = (hours: number) =>
  `Guardamos solo tu nombre para mostrarlo en la tarjeta de prueba. A las ${hours} horas lo borramos de nuestros sistemas y en tu celular la tarjeta queda como vencida hasta que la quites. No lo compartimos.`
export const PRIVACY_FOOTER = 'La tarjeta de prueba solo guarda tu nombre. A las 24 horas se borra de nuestros sistemas y en tu celular queda como vencida hasta que la quites.'
export const EXPIRY_NOTE = 'Después se borra de nuestros sistemas y en tu celular queda como vencida hasta que la quites.'

/** `#demo=<cardId>.<token>` from the QR shown on a computer: the phone continues with the same card. */
export function parseHandoff(hash: string): { cardId: string; token: string } | null {
  const m = /^#demo=([0-9a-f-]{36})\.([A-Za-z0-9_-]{20,100})$/i.exec(hash)
  return m ? { cardId: m[1], token: m[2] } : null
}
export function handoffHash(session: Pick<DemoSession, 'cardId' | 'token'>): string {
  return `#demo=${session.cardId}.${session.token}`
}

/** Same API address rule as lib/api.ts: empty in production (same origin through the ingress). */
const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? ''

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function loadSession(storage: StorageLike | null): DemoSession | null {
  try {
    const raw = storage?.getItem(DEMO_STORAGE_KEY)
    if (!raw) return null
    const s = JSON.parse(raw)
    if (typeof s?.cardId === 'string' && typeof s?.token === 'string') {
      return { cardId: s.cardId, token: s.token, appleUrl: s.appleUrl ?? null, googleUrl: s.googleUrl ?? null }
    }
  } catch { /* corrupt value: same as none */ }
  return null
}

/** Returns false when the browser refuses to store (private mode, blocked storage): the page tells the visitor. */
export function saveSession(storage: StorageLike | null, session: DemoSession): boolean {
  try { storage?.setItem(DEMO_STORAGE_KEY, JSON.stringify(session)); return !!storage } catch { return false }
}

export function clearSession(storage: StorageLike | null) {
  try { storage?.removeItem(DEMO_STORAGE_KEY) } catch { /* nothing to clear */ }
}

/** "23 h 41 min", "45 min", "menos de 1 min". */
export function formatTimeLeft(minutes: number): string {
  if (minutes <= 0) return 'menos de 1 min'
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  if (h === 0) return `${m} min`
  return m === 0 ? `${h} h` : `${h} h ${m} min`
}

/** How long to wait before asking the card state again: fast while the visitor installs, slow once installed. */
export function pollDelayMs(installed: Installed, elapsedMs: number): number {
  if (installed === 'yes') return 30_000
  return elapsedMs < 120_000 ? 4_000 : 10_000
}

export type Tone = 'ok' | 'wait' | 'warn'

/** What the page says about the card on the phone. `wasInstalled`: it was seen installed before (the visitor deleted it). */
export function installNotice(o: { platform: WalletPlatform; installed: Installed; wasInstalled: boolean }): { tone: Tone; text: string } {
  if (o.installed === 'yes') return { tone: 'ok', text: 'Tarjeta agregada a tu celular.' }
  if (o.wasInstalled) return { tone: 'warn', text: 'Parece que quitaste la tarjeta de tu billetera. Agrégala de nuevo para recibir los avisos.' }
  if (o.installed === 'unknown') return { tone: 'wait', text: 'Esperando la confirmación de Google Wallet. Mientras tanto puedes probar la visita.' }
  if (o.platform === 'apple') return { tone: 'warn', text: 'Aún no vemos la tarjeta en tu iPhone. Toca "Agregar a Apple Wallet" y luego "Agregar", arriba a la derecha.' }
  return { tone: 'wait', text: 'Agrega la tarjeta a tu billetera del celular para recibir los avisos.' }
}

export const NOT_INSTALLED_REASON = 'Agrega la tarjeta a tu celular primero.'

/**
 * Why the buttons that send a notice are off, or null. `installed = 'no'` is certain on any phone: no iPhone registered with us
 * and the Google link was never opened, so the server would send nothing to that card. `unknown` (Google link opened, Google has
 * not confirmed yet) never blocks: Google's confirmation is best-effort and must not be the reason to leave someone out.
 */
export function actionBlockedReason(o: { installed: Installed }): string | null {
  return o.installed === 'no' ? NOT_INSTALLED_REASON : null
}

/**
 * The Android line about notices with sound: Google allows 3 per card per 24 h. Only on Android (an iPhone has no such limit).
 * Never blocks anything: past the limit the notice still reaches the card, just without sound.
 */
export function soundLine(platform: WalletPlatform, soundsLeft: number): string | null {
  if (platform !== 'google') return null
  if (soundsLeft > 0) return `Te quedan ${soundsLeft} ${soundsLeft === 1 ? 'aviso' : 'avisos'} con sonido hoy.`
  return 'Ya usaste los 3 avisos con sonido de hoy. Los siguientes llegan a tu tarjeta sin sonido: ábrela en Google Wallet para verlos.'
}

/** Stamps drawn full on the card: the progress toward the next prize (a full card shows all of them). */
/** The six steps of the walk-through (Lealtad only: nothing here depends on the point of sale or mentions it). */
export type StepKey = 'visit' | 'win' | 'redeem' | 'offer' | 'birthday' | 'inactive'
export const JOURNEY: Array<{ key: StepKey; title: string; button: string; how: (days: number) => string }> = [
  { key: 'visit', title: 'Suma una visita', button: 'Simular una visita', how: () => 'Es lo que pasa cuando escaneas la tarjeta de un cliente: su celular recibe el sello como notificación.' },
  { key: 'win', title: 'Gana tu premio', button: '🎁 Ganar mi premio', how: () => 'Con un toque llenas la tarjeta hasta la meta y llega el aviso del premio.' },
  { key: 'redeem', title: 'Canjéalo', button: 'Canjear premio', how: () => 'Al entregar el premio, los sellos vuelven a empezar y llega el aviso del canje.' },
  { key: 'offer', title: 'Recibe una oferta', button: 'Mandar una oferta', how: () => 'Tú escribes la oferta y la mandas a todos tus clientes desde tu panel.' },
  { key: 'birthday', title: 'Tu cumpleaños', button: 'Mandar aviso de cumpleaños', how: () => 'En tu negocio llega solo, el día de su cumpleaños, a la hora que elijas.' },
  { key: 'inactive', title: 'Te extrañamos', button: 'Mandar aviso de "Te extrañamos"', how: (days) => `Llega solo cuando un cliente lleva ${days} días sin venir.` },
]

export const REASON_NO_PRIZE = 'Gana tu premio primero.'
export const REASON_USED = 'Ya lo probaste.'

/** What each step's button does right now: off with the reason beside it, or on. Reasons come in priority order. */
export function stepState(key: StepKey, card: DemoCard): { disabled: boolean; reason: string | null } {
  const blocked = actionBlockedReason(card)
  if (blocked) return { disabled: true, reason: blocked }
  switch (key) {
    case 'visit':
      if (card.prizeReady) return { disabled: true, reason: 'Ya tienes un premio: canjéalo o toca "Ganar mi premio" para otra ronda.' }
      return card.canVisit ? { disabled: false, reason: null } : { disabled: true, reason: 'Ya probaste todas las visitas de esta tarjeta.' }
    case 'win':
      return card.canWin ? { disabled: false, reason: null } : { disabled: true, reason: 'Ya ganaste los 3 premios que permite esta tarjeta de prueba.' }
    case 'redeem':
      if (!card.prizeReady) return { disabled: true, reason: REASON_NO_PRIZE }
      return card.canRedeem ? { disabled: false, reason: null } : { disabled: true, reason: 'Ya canjeaste el máximo de premios de esta tarjeta de prueba.' }
    case 'offer':
      return card.notices.offer.canSend ? { disabled: false, reason: null } : { disabled: true, reason: 'Ya probaste todas las ofertas de ejemplo.' }
    case 'birthday':
      return card.notices.birthday.used ? { disabled: true, reason: REASON_USED } : card.notices.birthday.canSend ? { disabled: false, reason: null } : { disabled: true, reason: 'Esta tarjeta ya recibió todos los avisos de la demo.' }
    case 'inactive':
      return card.notices.inactive.used ? { disabled: true, reason: REASON_USED } : card.notices.inactive.canSend ? { disabled: false, reason: null } : { disabled: true, reason: 'Esta tarjeta ya recibió todos los avisos de la demo.' }
  }
}

export function errorMessage(status: number, body: { error?: string; message?: string } | null): string {
  if (status === 0) return 'No pudimos conectar. Revisa tu internet e intenta de nuevo.'
  if (status === 410) return 'Tu tarjeta de prueba ya caducó. Crea otra para seguir probando.'
  if (status === 404) return 'No encontramos tu tarjeta de prueba. Crea una nueva.'
  if (status === 503) return 'La demo no está disponible por ahora. Intenta más tarde.'
  if (status === 429) return body?.error ?? body?.message ?? 'Demasiados intentos. Espera unos minutos e intenta de nuevo.'
  return body?.error ?? 'Algo salió mal. Intenta de nuevo.'
}

export interface DemoResult<T> { status: number; ok: boolean; body: T & { error?: string; message?: string; expired?: boolean; retryAfterMs?: number } }

export async function demoRequest<T = DemoCard>(path: string, o: { method?: string; token?: string; body?: unknown } = {}): Promise<DemoResult<T>> {
  try {
    const res = await fetch(`${API_BASE}/api/public/demo${path}`, {
      method: o.method ?? 'GET',
      headers: { ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.token ? { 'x-demo-token': o.token } : {}) },
      ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
      cache: 'no-store',
    })
    const body = await res.json().catch(() => ({}))
    return { status: res.status, ok: res.ok, body }
  } catch {
    return { status: 0, ok: false, body: {} as DemoResult<T>['body'] }
  }
}

export function newRequestId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto
  if (c?.randomUUID) return c.randomUUID()
  const b = new Uint8Array(16)
  c?.getRandomValues?.(b)
  if (!c?.getRandomValues) for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256)
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** wa.me link from a Mexican number typed in any common way. Null when it is not a usable number. */
export function whatsappUrl(raw: string | undefined | null, text: string): string | null {
  const digits = (raw ?? '').replace(/\D/g, '')
  let n: string | null = null
  if (digits.length === 10) n = `52${digits}`
  else if (digits.length === 12 && digits.startsWith('52')) n = digits
  else if (digits.length === 13 && digits.startsWith('521')) n = `52${digits.slice(3)}`
  return n ? `https://wa.me/${n}?text=${encodeURIComponent(text)}` : null
}
