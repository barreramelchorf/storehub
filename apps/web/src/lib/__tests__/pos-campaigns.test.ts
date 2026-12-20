import { describe, expect, it } from 'vitest'
import { calculateCampaignDiscount, readCampaignsResponse, type PosCampaign, type PosCartLine } from '../pos-campaigns'
import { calculateCampaigns, type ResolvedCampaign } from '../../../../api/src/lib/campaigns'

// Parity guard: the POS computes campaign discounts client-side to display them
// and to set the Point charge amount; the server recomputes them at sale time
// (SEC-005). If they disagree, legitimate paid sales get rejected with
// amount_mismatch even though the payment was approved.

function toServer(campaigns: PosCampaign[]): { resolved: ResolvedCampaign[]; campaignDays: Record<string, number[]> } {
  return {
    resolved: campaigns.map(c => ({
      id: c.id, name: c.name, type: c.type, config: c.config, priority: c.priority,
      eligibleProductIds: new Set(c.eligibleProductIds),
    })),
    campaignDays: Object.fromEntries(campaigns.map(c => [c.id, c.daysOfWeek])),
  }
}

function expectParity(cart: PosCartLine[], campaigns: PosCampaign[], dayOfWeek = 1) {
  const client = calculateCampaignDiscount(cart, campaigns, dayOfWeek)
  const { resolved, campaignDays } = toServer(campaigns)
  const server = calculateCampaigns(
    cart.map(i => ({ productId: i.productId, unitPrice: i.price, quantity: i.quantity })),
    resolved, dayOfWeek, campaignDays,
  )
  expect(client.totalDiscount).toBe(server.totalDiscount)
  expect(client.applied).toEqual(server.results.map(r => ({ name: r.name, discount: r.discount })))
}

describe('paridad de campañas POS ↔ servidor (SEC-005)', () => {
  it('3x2 en un solo producto: la unidad más barata gratis', () => {
    expectParity(
      [{ productId: 'a', price: 50, quantity: 3 }],
      [{ id: 'c1', name: '3x2', type: 'nxm', config: { buy: 3, pay: 2 }, priority: 1, daysOfWeek: [], eligibleProductIds: ['a'] }],
    )
  })

  it('3x2 en varios productos: la más barata del grupo gratis', () => {
    expectParity(
      [{ productId: 'a', price: 100, quantity: 2 }, { productId: 'b', price: 40, quantity: 1 }],
      [{ id: 'c1', name: '3x2', type: 'nxm', config: { buy: 3, pay: 2 }, priority: 1, daysOfWeek: [], eligibleProductIds: ['a', 'b'] }],
    )
  })

  it('el mismo producto en varias líneas del carrito cuenta igual', () => {
    expectParity(
      [{ productId: 'a', price: 50, quantity: 2 }, { productId: 'a', price: 50, quantity: 1 }],
      [{ id: 'c1', name: '3x2', type: 'nxm', config: { buy: 3, pay: 2 }, priority: 1, daysOfWeek: [], eligibleProductIds: ['a'] }],
    )
  })

  it('porcentaje sobre productos elegibles', () => {
    expectParity(
      [{ productId: 'a', price: 100, quantity: 1 }, { productId: 'b', price: 80, quantity: 2 }],
      [{ id: 'c1', name: '10% off', type: 'percentage', config: { percent: 10 }, priority: 1, daysOfWeek: [], eligibleProductIds: ['a', 'b'] }],
    )
  })

  it('redondeo de centavos en porcentaje', () => {
    expectParity(
      [{ productId: 'a', price: 33.33, quantity: 3 }],
      [{ id: 'c1', name: '10% off', type: 'percentage', config: { percent: 10 }, priority: 1, daysOfWeek: [], eligibleProductIds: ['a'] }],
    )
  })

  it('filtro por día de la semana: fuera de día no aplica', () => {
    expectParity(
      [{ productId: 'a', price: 100, quantity: 1 }],
      [{ id: 'c1', name: '10% martes', type: 'percentage', config: { percent: 10 }, priority: 1, daysOfWeek: [2], eligibleProductIds: ['a'] }],
      1, // lunes
    )
  })

  it('prioridad: la campaña de mayor prioridad reclama las unidades', () => {
    expectParity(
      [{ productId: 'a', price: 50, quantity: 3 }],
      [
        { id: 'c1', name: '3x2', type: 'nxm', config: { buy: 3, pay: 2 }, priority: 2, daysOfWeek: [], eligibleProductIds: ['a'] },
        { id: 'c2', name: '10% off', type: 'percentage', config: { percent: 10 }, priority: 1, daysOfWeek: [], eligibleProductIds: ['a'] },
      ],
    )
  })

  it('carrito vacío y productos no elegibles dan cero', () => {
    const campaigns: PosCampaign[] = [
      { id: 'c1', name: '10% off', type: 'percentage', config: { percent: 10 }, priority: 1, daysOfWeek: [], eligibleProductIds: ['a'] },
    ]
    expectParity([], campaigns)
    expectParity([{ productId: 'b', price: 100, quantity: 1 }], campaigns)
  })
})

describe('día de la semana del servidor (DC-9)', () => {
  const sunday: PosCampaign[] = [
    { id: 'c1', name: 'Domingo 10%', type: 'percentage', config: { percent: 10 }, priority: 1, daysOfWeek: [0], eligibleProductIds: ['a'] },
  ]
  const cart: PosCartLine[] = [{ productId: 'a', price: 100, quantity: 1 }]

  it('el día que manda el servidor decide, aunque el navegador crea que es otro día', () => {
    // Domingo 21:30 en México: un navegador en otra zona ya está en lunes (1). El servidor dice domingo (0).
    expect(calculateCampaignDiscount(cart, sunday, 1).totalDiscount).toBe(0)
    expect(calculateCampaignDiscount(cart, sunday, 0).totalDiscount).toBe(10)
    expectParity(cart, sunday, 0)
  })

  it('readCampaignsResponse: objeto nuevo, arreglo de un servidor anterior y respuestas raras', () => {
    expect(readCampaignsResponse({ dayOfWeek: 0, campaigns: sunday })).toEqual({ campaigns: sunday, dayOfWeek: 0 })
    expect(readCampaignsResponse(sunday)).toEqual({ campaigns: sunday })
    expect(readCampaignsResponse({ dayOfWeek: 9, campaigns: sunday }).dayOfWeek).toBeUndefined()
    expect(readCampaignsResponse({ dayOfWeek: '1', campaigns: sunday }).dayOfWeek).toBeUndefined()
    expect(readCampaignsResponse(null)).toEqual({ campaigns: [], dayOfWeek: undefined })
    expect(readCampaignsResponse({ campaigns: 'x' }).campaigns).toEqual([])
  })
})
