import { describe, it, expect } from 'vitest'
import { signScanReceipt, verifyScanReceipt, parseSaleCards, isLateScan, businessNoon, tooManyCards, SCAN_RECEIPT_TTL_MS } from '../lib/loyalty/pos-logic.js'

const T = 'tenant-a'
const NOW = Date.parse('2026-12-05T20:00:00Z')
const r = (c: string, extra: Partial<{ v: 'qr' | 'phone'; r: boolean; s: number; t: string }> = {}) =>
  signScanReceipt({ t: extra.t ?? T, c, v: extra.v ?? 'qr', r: extra.r ?? true, s: extra.s ?? NOW - 60_000 })

describe('comprobante de escaneo del POS', () => {
  it('el servidor lo firma y lo reconoce', () => {
    const v = verifyScanReceipt(r('card-1'), T, NOW)
    expect(v).toEqual({ ok: true, receipt: { t: T, c: 'card-1', v: 'qr', r: true, s: NOW - 60_000 } })
  })
  it('alterado (otra tarjeta u otra hora) no pasa', () => {
    const [body, sig] = r('card-1').split('.')
    const forged = Buffer.from(JSON.stringify({ t: T, c: 'card-2', v: 'qr', r: true, s: NOW })).toString('base64url')
    expect(verifyScanReceipt(`${forged}.${sig}`, T, NOW).ok).toBe(false)
    expect(verifyScanReceipt(`${body}.${sig}x`, T, NOW).ok).toBe(false)
    expect(verifyScanReceipt('basura', T, NOW).ok).toBe(false)
    expect(verifyScanReceipt(undefined, T, NOW).ok).toBe(false)
  })
  it('de otra tienda o vencido (24 h) no pasa', () => {
    expect(verifyScanReceipt(r('card-1', { t: 'otra' }), T, NOW)).toMatchObject({ ok: false, reason: 'la tarjeta es de otra tienda' })
    expect(verifyScanReceipt(r('card-1', { s: NOW - SCAN_RECEIPT_TTL_MS - 1 }), T, NOW).ok).toBe(false)
    expect(verifyScanReceipt(r('card-1', { s: NOW + 10 * 60_000 }), T, NOW).ok).toBe(false) // del futuro
  })
})

describe('reglas de la venta', () => {
  it('al menos 1 producto por tarjeta (cuenta unidades)', () => {
    expect(tooManyCards(1, 1)).toBe(false)
    expect(tooManyCards(2, 1)).toBe(true)
    expect(tooManyCards(2, 2)).toBe(false) // 2 lattes, 2 tarjetas
  })
  it('más de 2 h entre escaneo y cobro', () => {
    expect(isLateScan(NOW - 119 * 60_000, NOW)).toBe(false)
    expect(isLateScan(NOW - 121 * 60_000, NOW)).toBe(true)
  })
  it('venta normal (estricta): cualquier problema la rechaza', () => {
    expect(parseSaleCards([{ token: r('a') }, { token: r('a') }], T, 3, 'strict', NOW)).toMatchObject({ ok: false, error: expect.stringMatching(/dos veces/) })
    expect(parseSaleCards([{ token: r('a') }, { token: r('b') }], T, 1, 'strict', NOW)).toMatchObject({ ok: false, error: expect.stringMatching(/al menos 1 producto por tarjeta/) })
    expect(parseSaleCards([{ token: 'x.y' }], T, 1, 'strict', NOW).ok).toBe(false)
    const ok = parseSaleCards([{ token: r('a'), confirmLate: true }, { token: r('b') }], T, 2, 'strict', NOW)
    expect(ok).toMatchObject({ ok: true, cards: [{ receipt: { c: 'a' }, confirmLate: true }, { receipt: { c: 'b' }, confirmLate: false }] })
  })
  it('Point (ya se cobró): nunca rechaza; descarta lo inválido, repetidas y sobrantes', () => {
    const out = parseSaleCards([{ token: r('a') }, { token: 'x.y' }, { token: r('a') }, { token: r('b') }, { token: r('c') }], T, 2, 'lenient', NOW)
    expect(out.ok).toBe(true)
    if (out.ok) {
      expect(out.cards.map((c) => c.receipt.c)).toEqual(['a', 'b'])
      expect(out.warnings).toHaveLength(3)
    }
  })
  it('sin tarjetas no pasa nada', () => {
    expect(parseSaleCards(undefined, T, 1, 'strict', NOW)).toEqual({ ok: true, cards: [], warnings: [] })
  })
})

describe('mediodía del día de la venta (ventas con fecha atrasada)', () => {
  it('es las 12:00 en la zona del negocio', () => {
    const d = businessNoon('2026-12-04', 'America/Mexico_City')
    expect(d.toISOString()).toBe('2026-12-04T18:00:00.000Z')
    expect(d.toLocaleString('en-US', { timeZone: 'America/Mexico_City', hour: 'numeric', hourCycle: 'h23' })).toBe('12')
  })
})
