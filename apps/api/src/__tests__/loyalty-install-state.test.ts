import { describe, it, expect } from 'vitest'
import crypto from 'node:crypto'
import { googleMaybeInstalled, installView } from '../lib/loyalty/install-state.js'
import { verifyGoogleCallback, lengthValue, type RootKey } from '../lib/loyalty/google-callback.js'
import { cardIdFromObjectId } from '../lib/loyalty/google-pass.js'

const NOW = Date.parse('2026-12-05T20:00:00Z')
const d = (s: string) => new Date(s)

describe('a quién se le envía por Google (solo se excluye lo seguro)', () => {
  const base = { googleLinkOpenedAt: null, googleHasUsers: null, googleCheckedAt: null }
  it('nunca revisada (tarjetas de antes de la migración): se incluye mientras corre la revisión', () => {
    expect(googleMaybeInstalled(base, true)).toBe(true)
  })
  it('abrió el enlace de Google: se incluye aunque Google diga que no tiene usuarios (avisos best-effort)', () => {
    expect(googleMaybeInstalled({ ...base, googleLinkOpenedAt: d('2026-12-01'), googleHasUsers: false, googleCheckedAt: d('2026-12-05') }, true)).toBe(true)
  })
  it('un aviso "guardada" de Google basta aunque no tengamos registrado el enlace', () => {
    expect(googleMaybeInstalled({ ...base, googleHasUsers: true, googleCheckedAt: d('2026-12-05') }, true)).toBe(true)
  })
  it('revisada y nunca abrió el enlace (p. ej. migrada sin reclamar o tarjeta nueva): no se manda a Google', () => {
    expect(googleMaybeInstalled({ ...base, googleHasUsers: false, googleCheckedAt: d('2026-12-05') }, true)).toBe(false)
  })
  it('sin Google configurado no se manda nada a Google', () => {
    expect(googleMaybeInstalled(base, false)).toBe(false)
  })
})

describe('lo que muestra el panel', () => {
  const g = { googleLinkOpenedAt: null, googleHasUsers: false, googleCheckedAt: d('2026-12-05') }
  it('iPhone, Android, ambos o ninguno', () => {
    expect(installView({ ...g, appleDevices: 1 }, true)).toMatchObject({ installed: 'yes', iphone: true, android: false })
    expect(installView({ ...g, googleHasUsers: true, appleDevices: 0 }, true)).toMatchObject({ installed: 'yes', iphone: false, android: true })
    expect(installView({ ...g, googleHasUsers: true, appleDevices: 2 }, true)).toMatchObject({ installed: 'yes', iphone: true, android: true })
    expect(installView({ ...g, appleDevices: 0 }, true)).toMatchObject({ installed: 'no', iphone: false, android: false })
  })
  it('sin iPhone y Google sin revisar todavía: "por confirmar", no "no instalada"', () => {
    expect(installView({ ...g, googleHasUsers: null, googleCheckedAt: null, appleDevices: 0 }, true).installed).toBe('unknown')
    expect(installView({ ...g, googleHasUsers: null, googleCheckedAt: null, appleDevices: 1 }, true).installed).toBe('yes')
  })
  it('abrió el enlace pero Google dice que no tiene usuarios: Android no se muestra como instalada', () => {
    expect(installView({ ...g, googleLinkOpenedAt: d('2026-12-01'), appleDevices: 0 }, true)).toMatchObject({ installed: 'no', android: false })
  })
})

// ─── Google callback signature (ECv2SigningOnly) with our own root and intermediate keys ───────────────────────────
const ISSUER = '3388000000022312345'
const keyPair = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const spki = (k: crypto.KeyObject) => k.export({ format: 'der', type: 'spki' }).toString('base64')
const sign = (k: crypto.KeyObject, data: Buffer) => crypto.sign('sha256', data, k).toString('base64')
const root = keyPair()
const inter = keyPair()
const roots: RootKey[] = [{ keyValue: spki(root.publicKey), protocolVersion: 'ECv2SigningOnly', keyExpiration: String(NOW + 86400_000) }]

function body(msg: Record<string, unknown>, o: { interExp?: number; issuer?: string; rootKey?: crypto.KeyObject } = {}) {
  const signedKey = JSON.stringify({ keyValue: spki(inter.publicKey), keyExpiration: String(o.interExp ?? NOW + 3600_000) })
  const signedMessage = JSON.stringify(msg)
  return {
    protocolVersion: 'ECv2SigningOnly',
    intermediateSigningKey: { signedKey, signatures: [sign(o.rootKey ?? root.privateKey, lengthValue('GooglePayPasses', 'ECv2SigningOnly', signedKey))] },
    signedMessage,
    signature: sign(inter.privateKey, lengthValue('GooglePayPasses', o.issuer ?? ISSUER, 'ECv2SigningOnly', signedMessage)),
  }
}
const CARD = '242eb3b1-08b4-4c03-888a-c8fce90ce3a5'
const msg = (eventType = 'save', exp = NOW + 60_000) => ({ classId: `${ISSUER}.program_x`, objectId: `${ISSUER}.card_${CARD}`, eventType, nonce: 'n1', expTimeMillis: exp })

describe('aviso de Google al guardar o eliminar (firma)', () => {
  it('formato LV: 4 bytes little-endian con la longitud + UTF-8', () => {
    expect(lengthValue('ab', 'ñ').toString('hex')).toBe('020000006162' + '02000000c3b1')
  })
  it('un aviso bien firmado se acepta con su evento', () => {
    const r = verifyGoogleCallback(body(msg()), ISSUER, roots, NOW)
    expect(r).toEqual({ ok: true, event: expect.objectContaining({ eventType: 'save', objectId: `${ISSUER}.card_${CARD}` }) })
    expect((verifyGoogleCallback(body(msg('del')), ISSUER, roots, NOW) as any).event.eventType).toBe('del')
  })
  it('mensaje alterado después de firmarlo: rechazado', () => {
    const b = body(msg('save'))
    b.signedMessage = b.signedMessage.replace('"save"', '"del"')
    expect(verifyGoogleCallback(b, ISSUER, roots, NOW)).toMatchObject({ ok: false, reason: 'firma del mensaje inválida' })
  })
  it('firmado para otro emisor: rechazado', () => {
    expect(verifyGoogleCallback(body(msg(), { issuer: '999' }), ISSUER, roots, NOW).ok).toBe(false)
  })
  it('clave intermedia no firmada por Google (otra raíz): rechazado', () => {
    expect(verifyGoogleCallback(body(msg(), { rootKey: keyPair().privateKey }), ISSUER, roots, NOW)).toMatchObject({ ok: false, reason: 'firma de la clave intermedia inválida' })
  })
  it('clave intermedia o mensaje vencidos: rechazado', () => {
    expect(verifyGoogleCallback(body(msg(), { interExp: NOW - 1 }), ISSUER, roots, NOW)).toMatchObject({ ok: false, reason: 'clave intermedia vencida' })
    expect(verifyGoogleCallback(body(msg('save', NOW - 1)), ISSUER, roots, NOW)).toMatchObject({ ok: false, reason: 'mensaje vencido' })
  })
  it('raíz vencida o de otro protocolo no cuenta', () => {
    expect(verifyGoogleCallback(body(msg()), ISSUER, [{ ...roots[0], keyExpiration: String(NOW - 1) }], NOW).ok).toBe(false)
    expect(verifyGoogleCallback(body(msg()), ISSUER, [{ ...roots[0], protocolVersion: 'ECv2' }], NOW).ok).toBe(false)
  })
  it('cuerpo basura o evento desconocido: rechazado sin lanzar error', () => {
    expect(verifyGoogleCallback(null, ISSUER, roots, NOW).ok).toBe(false)
    expect(verifyGoogleCallback({ protocolVersion: 'ECv2SigningOnly' }, ISSUER, roots, NOW).ok).toBe(false)
    expect(verifyGoogleCallback(body(msg('update')), ISSUER, roots, NOW)).toMatchObject({ ok: false, reason: 'evento desconocido' })
  })
  it('id de tarjeta desde el objeto, solo de nuestro emisor', () => {
    expect(cardIdFromObjectId(`${ISSUER}.card_${CARD}`, ISSUER)).toBe(CARD)
    expect(cardIdFromObjectId(`999.card_${CARD}`, ISSUER)).toBeNull()
    expect(cardIdFromObjectId(`${ISSUER}.program_x`, ISSUER)).toBeNull()
  })
})
