/**
 * Google Wallet save/delete callbacks: signature check (protocol ECv2SigningOnly, the one Google's Tink
 * PaymentMethodTokenRecipient verifies) and the event they carry.
 * https://developers.google.com/wallet/generic/use-cases/use-callbacks-for-saves-and-deletions
 *
 * Body: { protocolVersion, signature, intermediateSigningKey: { signedKey, signatures[] }, signedMessage }.
 *  1. One of `intermediateSigningKey.signatures` must verify, with one of Google's current root keys
 *     (https://pay.google.com/gp/m/issuer/keys), over LV("GooglePayPasses", "ECv2SigningOnly", signedKey).
 *  2. The intermediate key must not be expired (signedKey.keyExpiration, ms).
 *  3. `signature` must verify, with the intermediate key, over
 *     LV("GooglePayPasses", <issuerId>, "ECv2SigningOnly", signedMessage).
 *  4. The message must not be expired (expTimeMillis).
 * LV(...) = for each part: 4-byte little-endian length + UTF-8 bytes. Keys: base64 DER SubjectPublicKeyInfo (P-256);
 * signatures: base64 DER ECDSA-SHA256.
 */
import crypto from 'node:crypto'

const SENDER_ID = 'GooglePayPasses'
const PROTOCOL = 'ECv2SigningOnly'
export const GOOGLE_ROOT_KEYS_URL = 'https://pay.google.com/gp/m/issuer/keys'

export interface RootKey { keyValue: string; protocolVersion: string; keyExpiration?: string }
export interface CallbackEvent { classId: string; objectId: string; eventType: 'save' | 'del'; nonce?: string; expTimeMillis: number }

export function lengthValue(...parts: string[]): Buffer {
  return Buffer.concat(parts.flatMap((p) => {
    const bytes = Buffer.from(p, 'utf8')
    const len = Buffer.alloc(4)
    len.writeUInt32LE(bytes.length)
    return [len, bytes]
  }))
}

function verify(keyB64: string, data: Buffer, sigB64: string): boolean {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(keyB64, 'base64'), format: 'der', type: 'spki' })
    return crypto.verify('sha256', data, key, Buffer.from(sigB64, 'base64'))
  } catch {
    return false
  }
}

const notExpired = (ms: unknown, now: number) => {
  const n = Number(ms)
  return Number.isFinite(n) && n > now
}

/** Verified event, or a reason why the body is rejected. Never throws. */
export function verifyGoogleCallback(
  body: unknown, issuerId: string, rootKeys: RootKey[], now = Date.now(),
): { ok: true; event: CallbackEvent } | { ok: false; reason: string } {
  const b = body as Record<string, any> | null
  if (!b || typeof b !== 'object') return { ok: false, reason: 'cuerpo inválido' }
  if (b.protocolVersion !== PROTOCOL) return { ok: false, reason: 'protocolo no soportado' }
  const isk = b.intermediateSigningKey
  if (typeof b.signature !== 'string' || typeof b.signedMessage !== 'string' || !isk || typeof isk.signedKey !== 'string' || !Array.isArray(isk.signatures)) {
    return { ok: false, reason: 'faltan campos' }
  }
  const roots = rootKeys.filter((k) => k.protocolVersion === PROTOCOL && (k.keyExpiration === undefined || notExpired(k.keyExpiration, now)))
  const keyBytes = lengthValue(SENDER_ID, PROTOCOL, isk.signedKey)
  const keyOk = isk.signatures.some((sig: unknown) => typeof sig === 'string' && roots.some((r) => verify(r.keyValue, keyBytes, sig)))
  if (!keyOk) return { ok: false, reason: 'firma de la clave intermedia inválida' }
  let signedKey: { keyValue?: string; keyExpiration?: string }
  try { signedKey = JSON.parse(isk.signedKey) } catch { return { ok: false, reason: 'clave intermedia ilegible' } }
  if (!signedKey.keyValue || !notExpired(signedKey.keyExpiration, now)) return { ok: false, reason: 'clave intermedia vencida' }
  if (!verify(signedKey.keyValue, lengthValue(SENDER_ID, issuerId, PROTOCOL, b.signedMessage), b.signature)) {
    return { ok: false, reason: 'firma del mensaje inválida' }
  }
  let msg: Partial<CallbackEvent>
  try { msg = JSON.parse(b.signedMessage) } catch { return { ok: false, reason: 'mensaje ilegible' } }
  if (!notExpired(msg.expTimeMillis, now)) return { ok: false, reason: 'mensaje vencido' }
  if (msg.eventType !== 'save' && msg.eventType !== 'del') return { ok: false, reason: 'evento desconocido' }
  if (typeof msg.objectId !== 'string' || typeof msg.classId !== 'string') return { ok: false, reason: 'faltan ids' }
  return { ok: true, event: { classId: msg.classId, objectId: msg.objectId, eventType: msg.eventType, nonce: msg.nonce, expTimeMillis: Number(msg.expTimeMillis) } }
}

/** Google's root keys, cached 1 h (they rotate rarely; a fetch failure keeps the last good copy). */
let cache: { keys: RootKey[]; at: number } | null = null
export async function googleRootKeys(fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<RootKey[]> {
  if (cache && now - cache.at < 60 * 60 * 1000) return cache.keys
  try {
    const res = await fetchImpl(GOOGLE_ROOT_KEYS_URL)
    if (res.ok) {
      const keys = ((await res.json()) as { keys?: RootKey[] }).keys ?? []
      if (keys.length) cache = { keys, at: now }
    }
  } catch { /* keep the last good copy */ }
  return cache?.keys ?? []
}
