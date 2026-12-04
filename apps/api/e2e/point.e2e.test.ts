import { describe, it, expect } from 'vitest'
import { as, world } from './helpers'

function cart(store = world().a) {
  // 1 × Café with 2 extras (110) + 1 × Galleta (40) = 150
  return [
    { productId: store.productId, name: 'Café E2E', quantity: 1, price: 110, modifiers: [{ id: store.extraId, name: 'Shot extra', price: 5, quantity: 2 }] },
    { productId: store.plainProductId, name: 'Galleta E2E', quantity: 1, price: 40 },
  ]
}
const CART_TOTAL = 150

async function charge(amount: number) {
  const r = await as(world().a, 'cashier').post('/api/admin/point/charge', { amount })
  expect(r.status).toBe(200)
  return r.body.orderId as string
}
async function resolve(orderId: string, outcome: 'paid' | 'canceled') {
  const r = await as(world().a, 'cashier').post(`/api/admin/point/mock-resolve/${orderId}`, { outcome })
  expect(r.status).toBe(200)
}
function register(orderId: string, total: number, extra: Record<string, unknown> = {}) {
  return as(world().a, 'cashier').post('/api/admin/point/register-sale', { orderId, items: cart(), total, ...extra })
}
async function sale(id: string) {
  const r = await as(world().a).get(`/api/admin/sales/${id}`)
  expect(r.status).toBe(200)
  return r.body
}
async function stock(productId: string) {
  const r = await as(world().a).get('/api/admin/products')
  return r.body.items.find((p: any) => p.id === productId).stock as number
}
async function salesCount() {
  const r = await as(world().a).get('/api/admin/sales?pageSize=100')
  return (r.body.items ?? r.body).length as number
}

describe('Point con el simulador', () => {
  it('venta normal: cobra, registra el mismo total y descuenta stock', async () => {
    const before = await stock(world().a.plainProductId)
    const orderId = await charge(CART_TOTAL)
    await resolve(orderId, 'paid')
    const r = await register(orderId, CART_TOTAL)
    expect(r.status).toBe(200)
    expect(r.body.ok).toBe(true)
    const s = await sale(r.body.saleId)
    expect(Number(s.total)).toBe(CART_TOTAL)
    expect(s.paymentMethod).toBe('card')
    expect(await stock(world().a.plainProductId)).toBe(before - 1)
  })

  it('la misma orden dos veces: una sola venta, el stock baja una vez', async () => {
    const orderId = await charge(CART_TOTAL)
    await resolve(orderId, 'paid')
    const before = await stock(world().a.plainProductId)
    const first = await register(orderId, CART_TOTAL)
    const second = await register(orderId, CART_TOTAL)
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(second.body.duplicate).toBe(true)
    expect(second.body.saleId).toBe(first.body.saleId)
    expect(await stock(world().a.plainProductId)).toBe(before - 1)
  })

  it('dos registros a la vez de la misma orden: una sola venta', async () => {
    const orderId = await charge(CART_TOTAL)
    await resolve(orderId, 'paid')
    const [x, y] = await Promise.all([register(orderId, CART_TOTAL), register(orderId, CART_TOTAL)])
    expect([x.status, y.status]).toEqual([200, 200])
    expect(x.body.saleId).toBe(y.body.saleId)
  })

  it('cobro de menos que el total: se rechaza y no se registra venta', async () => {
    const orderId = await charge(CART_TOTAL - 50)
    await resolve(orderId, 'paid')
    const count = await salesCount()
    const r = await register(orderId, CART_TOTAL)
    expect(r.status).toBe(400)
    expect(r.body.error).toBe('El monto cobrado no coincide con el total de la venta. Avísale al administrador.')
    expect(await salesCount()).toBe(count)
  })

  it('cobro de más (propina en la terminal): se registra lo cobrado y la diferencia va a propina', async () => {
    const orderId = await charge(CART_TOTAL + 15)
    await resolve(orderId, 'paid')
    const r = await register(orderId, CART_TOTAL)
    expect(r.status).toBe(200)
    const s = await sale(r.body.saleId)
    expect(Number(s.total)).toBe(CART_TOTAL + 15)
    expect(Number(s.tip)).toBe(15)
  })

  it('propina del recordatorio del POS + propina de la terminal se suman', async () => {
    const orderId = await charge(CART_TOTAL + 10 + 5) // total con propina del POS (10) + 5 en la terminal
    await resolve(orderId, 'paid')
    const r = await register(orderId, CART_TOTAL + 10, { tip: 10 })
    expect(r.status).toBe(200)
    const s = await sale(r.body.saleId)
    expect(Number(s.total)).toBe(CART_TOTAL + 15)
    expect(Number(s.tip)).toBe(15)
  })

  it('cancelada en la terminal: se rechaza con mensaje claro y sin venta', async () => {
    const orderId = await charge(CART_TOTAL)
    await resolve(orderId, 'canceled')
    const count = await salesCount()
    const r = await register(orderId, CART_TOTAL)
    expect(r.status).toBe(400)
    expect(r.body.error).toBe('El pago fue cancelado o rechazado en la terminal.')
    expect(await salesCount()).toBe(count)
  })

  it('en proceso: 409 con código POINT_ORDER_PENDING, y después de pagar sí se registra', async () => {
    const orderId = await charge(CART_TOTAL)
    const pending = await register(orderId, CART_TOTAL)
    expect(pending.status).toBe(409)
    expect(pending.body.code).toBe('POINT_ORDER_PENDING')
    expect(pending.body.error).toContain('se está procesando')

    await resolve(orderId, 'paid')
    const ok = await register(orderId, CART_TOTAL)
    expect(ok.status).toBe(200)
  })

  it('orden inventada: se rechaza y no se registra venta', async () => {
    const count = await salesCount()
    const r = await register('mock-no-existe', CART_TOTAL)
    expect(r.status).toBe(400)
    expect(r.body.error).toContain('No encontramos la orden de pago')
    expect(await salesCount()).toBe(count)
  })

  it('mismo total por todas las vías: efectivo, tarjeta Point sin propina y Point con propina', async () => {
    const { a: store } = world()
    const items = [{ productId: store.plainProductId, quantity: 2, unitPrice: 40 }]
    const lines = [{ productId: store.plainProductId, name: 'Galleta E2E', quantity: 2, price: 40 }]
    const tip = 12
    const expectedNoTip = 80
    const expectedTip = 92

    const cash = await as(store, 'cashier').post('/api/admin/sales', { items, paymentMethod: 'cash' })
    const cashTip = await as(store, 'cashier').post('/api/admin/sales', { items, paymentMethod: 'cash', tip })
    const card = await as(store, 'cashier').post('/api/admin/sales', { items, paymentMethod: 'card' })

    const o1 = await charge(expectedNoTip); await resolve(o1, 'paid')
    const p1 = await as(store, 'cashier').post('/api/admin/point/register-sale', { orderId: o1, items: lines, total: expectedNoTip })
    const o2 = await charge(expectedTip); await resolve(o2, 'paid')
    const p2 = await as(store, 'cashier').post('/api/admin/point/register-sale', { orderId: o2, items: lines, total: expectedTip, tip })

    expect(Number(cash.body.total)).toBe(expectedNoTip)
    expect(Number(card.body.total)).toBe(expectedNoTip)
    expect(Number((await sale(p1.body.saleId)).total)).toBe(expectedNoTip)
    expect(Number(cashTip.body.total)).toBe(expectedTip)
    const s2 = await sale(p2.body.saleId)
    expect(Number(s2.total)).toBe(expectedTip)
    expect(Number(s2.tip)).toBe(tip)
  })
})

const PAID_ERROR = 'El cobro sí se hizo en la terminal. No vuelvas a cobrar: avísale al administrador para registrar la venta.'

describe('Point: el cobro es definitivo (precios tolerantes, SEC-005)', () => {
  it('stock insuficiente: la orden pagada se registra y el stock queda negativo', async () => {
    const { a: store } = world()
    await as(store).put(`/api/admin/products/${store.plainProductId}`, { stock: 0 })
    try {
      const orderId = await charge(40)
      await resolve(orderId, 'paid')
      const r = await as(store, 'cashier').post('/api/admin/point/register-sale', {
        orderId, items: [{ productId: store.plainProductId, name: 'Galleta E2E', quantity: 1, price: 40 }], total: 40,
      })
      expect(r.status).toBe(200)
      expect(r.body.ok).toBe(true)
      expect(await stock(store.plainProductId)).toBe(-1)
    } finally {
      await as(store).put(`/api/admin/products/${store.plainProductId}`, { stock: 50 })
    }
  })

  it('producto desactivado entre el cobro y el registro: se registra con el precio de la BD', async () => {
    const { a: store } = world()
    const orderId = await charge(40)
    await resolve(orderId, 'paid')
    await as(store).put(`/api/admin/products/${store.plainProductId}`, { active: false })
    try {
      const r = await as(store, 'cashier').post('/api/admin/point/register-sale', {
        orderId, items: [{ productId: store.plainProductId, name: 'Galleta E2E', quantity: 1, price: 40 }], total: 40,
      })
      expect(r.status).toBe(200)
      const s = await sale(r.body.saleId)
      expect(Number(s.total)).toBe(40)
      const item = s.items.find((i: any) => i.productId === store.plainProductId)
      expect(Number(item.unitPrice)).toBe(40)
    } finally {
      await as(store).put(`/api/admin/products/${store.plainProductId}`, { active: true })
    }
  })

  it('extra desactivado a mitad de la venta: se cobra con el precio de la BD', async () => {
    const { a: store } = world()
    const lines = [{ productId: store.productId, name: 'Café E2E', quantity: 1, price: 105, modifiers: [{ id: store.extraId, name: 'Shot extra', price: 5 }] }]
    const orderId = await charge(105)
    await resolve(orderId, 'paid')
    await as(store).put(`/api/admin/modifiers/options/${store.extraId}`, { active: false })
    try {
      const r = await as(store, 'cashier').post('/api/admin/point/register-sale', { orderId, items: lines, total: 105 })
      expect(r.status).toBe(200)
      const s = await sale(r.body.saleId)
      expect(Number(s.total)).toBe(105)
      const item = s.items.find((i: any) => i.productId === store.productId)
      expect(Number(item.unitPrice)).toBe(105)
      expect(item.modifiers).toEqual([{ id: store.extraId, name: 'Shot extra', price: 5, quantity: 1 }])
    } finally {
      await as(store).put(`/api/admin/modifiers/options/${store.extraId}`, { active: true })
    }
  })

  it('producto de otra tienda: se rechaza con el mensaje de cobro realizado y sin venta', async () => {
    const count = await salesCount()
    const orderId = await charge(40)
    await resolve(orderId, 'paid')
    const r = await as(world().a, 'cashier').post('/api/admin/point/register-sale', {
      orderId, items: [{ productId: world().b.plainProductId, name: 'Galleta E2E', quantity: 1, price: 40 }], total: 40,
    })
    expect(r.status).toBe(400)
    expect(r.body.error).toBe(PAID_ERROR)
    expect(await salesCount()).toBe(count)
  })

  it('extra de otra tienda: se rechaza con el mensaje de cobro realizado y sin venta', async () => {
    const count = await salesCount()
    const orderId = await charge(105)
    await resolve(orderId, 'paid')
    const r = await as(world().a, 'cashier').post('/api/admin/point/register-sale', {
      orderId,
      items: [{ productId: world().a.productId, name: 'Café E2E', quantity: 1, price: 105, modifiers: [{ id: world().b.extraId, name: 'Shot extra', price: 5 }] }],
      total: 105,
    })
    expect(r.status).toBe(400)
    expect(r.body.error).toBe(PAID_ERROR)
    expect(await salesCount()).toBe(count)
  })
})
