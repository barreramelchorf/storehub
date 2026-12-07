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
  rewardDescription: string | null
  canVisit: boolean
  canRedeem: boolean
  stampsLeft: number
  redeemsLeft: number
  installed: Installed
  iphone: boolean
  android: boolean
  androidMaySkipSound: boolean
  expiresAt: string
  minutesLeft: number
  appleUrl: string | null
  googleUrl: string | null
}

export interface DemoSession { cardId: string; token: string; appleUrl: string | null; googleUrl: string | null }
export interface DemoConfig { available: boolean; businessName?: string; goal?: number; rewardDescription?: string; ttlHours?: number; apple?: boolean; google?: boolean }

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

/**
 * Why the visit button is off, or null. Only an iPhone without the card is blocked: iOS tells us for certain whether the
 * card is installed. Android and computers are never blocked by an install state (Google's signal is best-effort).
 */
export function visitBlockedReason(o: { platform: WalletPlatform; installed: Installed }): string | null {
  if (o.platform === 'apple' && o.installed === 'no') return 'Primero agrega la tarjeta a Apple Wallet para recibir el aviso.'
  return null
}

/** Android note: Google Wallet makes a sound for at most 3 notices per card per day. */
export function androidSoundNote(platform: WalletPlatform, maySkipSound: boolean): string | null {
  if (platform === 'apple' || !maySkipSound) return null
  return 'En Android, la billetera avisa con sonido hasta 3 veces al día por tarjeta. Si el siguiente aviso no suena, tu sello sí queda en la tarjeta.'
}

export function stampsText(card: Pick<DemoCard, 'points' | 'goal'>): string {
  return `${Math.min(card.points, card.goal)} de ${card.goal} sellos`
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
