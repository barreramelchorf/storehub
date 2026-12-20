import { describe, expect, it } from 'vitest'
import { buildServerChargeBody, readPendingPointOrder, PENDING_POINT_MAX_AGE_MS } from '../point-server-order'

describe('buildServerChargeBody (D-5: el navegador manda el carrito, nunca un monto)', () => {
  const cart = [
    { productId: 'p1', quantity: 2, price: 999999, name: 'Café', modifiers: [{ id: 'm1', name: 'Shot', price: 5, quantity: 2 }, { id: 'm2', name: 'Leche', price: 0 }] },
    { productId: 'p2', quantity: 1, price: 1, name: 'Galleta' },
  ]
  const body = buildServerChargeBody({ cart: cart as any, discount: 10, tip: 20, expectedTotal: 150, clientRequestId: 'k' })

  it('manda solo ids y cantidades: ningún precio, nombre ni monto de cobro', () => {
    expect(body.items).toEqual([
      { productId: 'p1', quantity: 2, modifiers: [{ id: 'm1', name: 'Shot', quantity: 2 }, { id: 'm2', name: 'Leche', quantity: 1 }] },
      { productId: 'p2', quantity: 1 },
    ])
    const text = JSON.stringify(body)
    expect(text).not.toContain('999999')
    expect(text).not.toContain('price')
    expect(text).not.toContain('"amount"')
  })
  it('lleva el total en pantalla solo como comprobación', () => {
    expect(body).toMatchObject({ discount: 10, tip: 20, expectedTotal: 150, clientRequestId: 'k' })
  })
  it('incluye tarjetas y cajero solo cuando los hay', () => {
    expect(body).not.toHaveProperty('loyaltyCards')
    expect(body).not.toHaveProperty('onBehalfOfUserId')
    const full = buildServerChargeBody({ cart: cart as any, loyaltyCards: [{ token: 't', rewardItemIndex: 0 }], discount: 0, tip: 0, expectedTotal: 1, clientRequestId: 'k', onBehalfOfUserId: 'u' })
    expect(full.loyaltyCards).toEqual([{ token: 't', rewardItemIndex: 0 }])
    expect(full.onBehalfOfUserId).toBe('u')
  })
})

describe('readPendingPointOrder (volver a una cobranza abierta)', () => {
  const now = 1_000_000_000_000
  const ok = JSON.stringify({ orderId: 'ORD01abc', total: 150, at: now - 60_000, comandaId: 'c1' })
  it('lee un cobro reciente', () => {
    expect(readPendingPointOrder(ok, now)).toEqual({ orderId: 'ORD01abc', total: 150, at: now - 60_000, comandaId: 'c1' })
  })
  it('descarta lo vencido, lo roto y los ids con forma rara', () => {
    expect(readPendingPointOrder(null, now)).toBeNull()
    expect(readPendingPointOrder('{', now)).toBeNull()
    expect(readPendingPointOrder(JSON.stringify({ orderId: 'a', total: 1, at: now - PENDING_POINT_MAX_AGE_MS - 1 }), now)).toBeNull()
    expect(readPendingPointOrder(JSON.stringify({ orderId: '../x', total: 1, at: now }), now)).toBeNull()
    expect(readPendingPointOrder(JSON.stringify({ orderId: 'a', total: 'x', at: now }), now)).toBeNull()
    expect(readPendingPointOrder(JSON.stringify({ orderId: 'a', total: 1, at: now + 3_600_000 }), now)).toBeNull()
  })
})
