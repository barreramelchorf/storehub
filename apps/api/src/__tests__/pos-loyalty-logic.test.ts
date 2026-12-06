import { describe, it, expect } from 'vitest'
import { signScanReceipt, verifyScanReceipt, parseSaleCards, isLateScan, businessNoon, tooManyCards, applyRewardUnits, SCAN_RECEIPT_TTL_MS } from '../lib/loyalty/pos-logic.js'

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
    expect(parseSaleCards([{ token: r('a') }, { token: r('a') }], T, [3], 'strict', NOW)).toMatchObject({ ok: false, error: expect.stringMatching(/dos veces/) })
    expect(parseSaleCards([{ token: r('a') }, { token: r('b') }], T, [1], 'strict', NOW)).toMatchObject({ ok: false, error: expect.stringMatching(/al menos 1 producto por tarjeta/) })
    expect(parseSaleCards([{ token: 'x.y' }], T, [1], 'strict', NOW).ok).toBe(false)
    const ok = parseSaleCards([{ token: r('a'), confirmLate: true }, { token: r('b') }], T, [2], 'strict', NOW)
    expect(ok).toMatchObject({ ok: true, cards: [{ receipt: { c: 'a' }, confirmLate: true }, { receipt: { c: 'b' }, confirmLate: false }] })
  })
  it('Point (ya se cobró): nunca rechaza; descarta lo inválido, repetidas y sobrantes', () => {
    const out = parseSaleCards([{ token: r('a') }, { token: 'x.y' }, { token: r('a') }, { token: r('b') }, { token: r('c') }], T, [2], 'lenient', NOW)
    expect(out.ok).toBe(true)
    if (out.ok) {
      expect(out.cards.map((c) => c.receipt.c)).toEqual(['a', 'b'])
      expect(out.warnings).toHaveLength(3)
    }
  })
  it('sin tarjetas no pasa nada', () => {
    expect(parseSaleCards(undefined, T, [1], 'strict', NOW)).toEqual({ ok: true, cards: [], rewardUnits: [0], warnings: [] })
  })
})

describe('mediodía del día de la venta (ventas con fecha atrasada)', () => {
  it('es las 12:00 en la zona del negocio', () => {
    const d = businessNoon('2026-12-04', 'America/Mexico_City')
    expect(d.toISOString()).toBe('2026-12-04T18:00:00.000Z')
    expect(d.toLocaleString('en-US', { timeZone: 'America/Mexico_City', hour: 'numeric', hourCycle: 'h23' })).toBe('12')
  })
})

describe('premio dentro de la venta (parte 2)', () => {
  it('solo con el QR de la tarjeta; una unidad por tarjeta y nunca más unidades que las de la línea', () => {
    const phone = signScanReceipt({ t: T, c: 'p', v: 'phone', r: false, s: NOW - 60_000 })
    expect(parseSaleCards([{ token: phone, rewardItemIndex: 0 }], T, [1], 'strict', NOW)).toMatchObject({ ok: false, error: expect.stringMatching(/QR/) })
    expect(parseSaleCards([{ token: r('a'), rewardItemIndex: 3 }], T, [1], 'strict', NOW)).toMatchObject({ ok: false, error: expect.stringMatching(/no está en la venta/) })
    expect(parseSaleCards([{ token: r('a'), rewardItemIndex: 0 }, { token: r('b'), rewardItemIndex: 0 }], T, [1], 'strict', NOW).ok).toBe(false)
    expect(parseSaleCards([{ token: r('a'), rewardItemIndex: 0 }, { token: r('b'), rewardItemIndex: 0 }], T, [2], 'strict', NOW)).toMatchObject({ ok: true, rewardUnits: [2] })
  })
  it('la tarjeta que canjea no cuenta para "1 producto por tarjeta", y la unidad del premio tampoco', () => {
    // 1 latte: Ana lo canjea, nadie más puede sumar sello con ese mismo latte.
    expect(parseSaleCards([{ token: r('a'), rewardItemIndex: 0 }], T, [1], 'strict', NOW).ok).toBe(true)
    expect(parseSaleCards([{ token: r('a'), rewardItemIndex: 0 }, { token: r('b') }], T, [1], 'strict', NOW)).toMatchObject({ ok: false, error: expect.stringMatching(/al menos 1 producto/) })
    // 2 lattes: Ana canjea uno, Beto suma sello con el otro.
    expect(parseSaleCards([{ token: r('a'), rewardItemIndex: 0 }, { token: r('b') }], T, [2], 'strict', NOW)).toMatchObject({ ok: true, rewardUnits: [1] })
  })
  it('Point: un premio mal pedido se ignora (nunca bloquea); el resto sigue', () => {
    const phone = signScanReceipt({ t: T, c: 'p', v: 'phone', r: false, s: NOW - 60_000 })
    const out = parseSaleCards([{ token: phone, rewardItemIndex: 0 }], T, [2], 'lenient', NOW)
    expect(out).toMatchObject({ ok: true, rewardUnits: [0], cards: [{ receipt: { c: 'p' } }] })
  })
  it('importe: precio de catálogo (los modificadores se cobran) y las campañas corren sin la unidad gratis', () => {
    const items = [
      { productId: 'latte', quantity: 2, unitPrice: 85, originalPrice: 70, subtotal: 170 }, // 70 + shot 15
      { productId: 'galleta', quantity: 1, unitPrice: 40, originalPrice: 40, subtotal: 40 },
    ]
    const out = applyRewardUnits(items, [1, 0])
    expect(out.rewardDiscount).toBe(70)
    expect(out.campaignItems).toEqual([{ ...items[0], quantity: 1, subtotal: 85 }, items[1]])
    expect(applyRewardUnits(items, [0, 1]).campaignItems.map((i) => i.productId)).toEqual(['latte'])
    // A unit sold below catalog (price override) is never worth more than what it costs in the sale.
    expect(applyRewardUnits([{ productId: 'x', quantity: 1, unitPrice: 50, originalPrice: 70, subtotal: 50 }], [1]).rewardDiscount).toBe(50)
  })
})
