import { describe, it, expect, vi } from 'vitest'
vi.mock('@storehub/db', () => ({ db: {} }))
import { checkSaleQuantities } from '../lib/sale-pricing.js'
import { calculateCampaigns, type ResolvedCampaign } from '../lib/campaigns.js'
import { saleSchema, POINT_ORDER_ID_PATTERN, MAX_LINE_QUANTITY, MAX_SALE_UNITS } from '@storehub/schemas'

const P1 = '11111111-1111-4111-8111-111111111111'
const P2 = '22222222-2222-4222-8222-222222222222'
const line = (quantity: unknown, extra: Record<string, unknown> = {}) => ({ productId: P1, quantity, ...extra })

describe('checkSaleQuantities (DC-4)', () => {
  it('acepta enteros de 1 al máximo y extras con cantidad opcional', () => {
    expect(checkSaleQuantities([line(1), line(MAX_LINE_QUANTITY, { productId: P2 })]).ok).toBe(true)
    expect(checkSaleQuantities([line(2, { modifiers: [{ id: P2, quantity: 10 }, { id: P1 }] })]).ok).toBe(true)
  })

  it.each([[-1], [0], [0.5], [1e12], [300_000_000], ['2'], [null], [NaN], [Infinity], [MAX_LINE_QUANTITY + 1]])('rechaza la cantidad %s', (q) => {
    expect(checkSaleQuantities([line(q)]).ok).toBe(false)
  })

  it('rechaza carritos vacíos, no arreglos, renglones basura e ids que no son UUID', () => {
    for (const bad of [[], undefined, null, {}, 'x', [null], [1], [{ productId: 'abc', quantity: 1 }], [{ quantity: 1 }]]) {
      expect(checkSaleQuantities(bad).ok).toBe(false)
    }
  })

  it('rechaza más piezas por venta que el máximo, sumando renglones', () => {
    const lines = Array.from({ length: Math.ceil(MAX_SALE_UNITS / MAX_LINE_QUANTITY) + 1 }, () => line(MAX_LINE_QUANTITY))
    expect(checkSaleQuantities(lines).ok).toBe(false)
  })

  it('extras: cantidad fuera de 1-10, repetidos que suman más de 10 o ids malos se rechazan con el nombre del extra', () => {
    const bad = (modifiers: unknown) => checkSaleQuantities([line(1, { modifiers })])
    expect(bad([{ id: P2, name: 'Shot', quantity: 11 }])).toEqual({ ok: false, error: 'Cantidad no válida para el extra «Shot».' })
    expect(bad([{ id: P2, name: 'Shot', quantity: 6 }, { id: P2, name: 'Shot', quantity: 6 }]).ok).toBe(false)
    expect(bad([{ id: P2, quantity: 0.5 }]).ok).toBe(false)
    expect(bad([{ id: 'no-uuid' }]).ok).toBe(false)
    expect(bad('x').ok).toBe(false)
    expect(bad([null]).ok).toBe(false)
  })
})

describe('saleSchema comparte los mismos límites (POST /api/admin/sales)', () => {
  const body = (items: unknown[]) => saleSchema.safeParse({ items, paymentMethod: 'cash' })
  it('acepta lo normal y rechaza lo que Point rechaza', () => {
    expect(body([{ productId: P1, quantity: 2, unitPrice: 40 }]).success).toBe(true)
    expect(body([{ productId: P1, quantity: 300_000_000, unitPrice: 40 }]).success).toBe(false)
    expect(body(Array.from({ length: 6 }, () => ({ productId: P1, quantity: MAX_LINE_QUANTITY, unitPrice: 1 }))).success).toBe(false)
  })
})

describe('POINT_ORDER_ID_PATTERN (DC-5)', () => {
  it.each(['ORD01J8XK3', 'mock-ab12cd34', 'a_b-C', 'x'.repeat(64)])('acepta %s', (id) => {
    expect(POINT_ORDER_ID_PATTERN.test(id)).toBe(true)
  })
  it.each(['', 'ORD#a', 'ORD?x=1', 'a/b', '..', 'a b', ' ORD', 'ORD\n', 'x'.repeat(65), 'ORD%23a', 'ÓRD'])('rechaza %j', (id) => {
    expect(POINT_ORDER_ID_PATTERN.test(id)).toBe(false)
  })
})

describe('motor de campañas con cantidades grandes', () => {
  const nxm = (buy: number, pay: number): ResolvedCampaign => ({ id: 'c', name: 'n', type: 'nxm', config: { buy, pay }, priority: 1, eligibleProductIds: new Set([P1, P2]) })
  const run = (campaign: ResolvedCampaign, items: Array<{ productId: string; unitPrice: number; quantity: number }>) =>
    calculateCampaigns(items, [campaign], 1, { c: [] }).totalDiscount

  it('300 millones de piezas con 3x2 terminan al instante y dan el descuento exacto', () => {
    const t0 = Date.now()
    expect(run(nxm(3, 2), [{ productId: P1, unitPrice: 10, quantity: 300_000_000 }])).toBe(1_000_000_000)
    expect(Date.now() - t0).toBeLessThan(200)
  })
  it('porcentaje con cantidades enormes no arma arreglos', () => {
    expect(run({ ...nxm(3, 2), type: 'percentage', config: { percent: 10 } }, [{ productId: P1, unitPrice: 10, quantity: 1e12 }])).toBe(1e12)
  })
  it('lo mismo que unidad por unidad en un caso mixto (2 de $30, 3 de $10, 3x2)', () => {
    // sorted desc: 30,30,10,10,10 -> only the first group of 3 is complete: free = 10 (cheapest of 30,30,10)
    expect(run(nxm(3, 2), [{ productId: P1, unitPrice: 30, quantity: 2 }, { productId: P2, unitPrice: 10, quantity: 3 }])).toBe(10)
  })
  it('cantidades no positivas o raras no descuentan ni truenan', () => {
    for (const q of [-5, 0, NaN, Infinity, 0.4]) expect(run(nxm(3, 2), [{ productId: P1, unitPrice: 10, quantity: q }])).toBe(0)
  })
})
