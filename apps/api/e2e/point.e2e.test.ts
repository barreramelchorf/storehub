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

  it('cobro de menos que el total: el cobro es definitivo, se registra al total del servidor y se audita (DC-9)', async () => {
    const orderId = await charge(CART_TOTAL - 50)
    await resolve(orderId, 'paid')
    const r = await register(orderId, CART_TOTAL)
    expect(r.status).toBe(200)
    const s = await sale(r.body.saleId)
    expect(Number(s.total)).toBe(CART_TOTAL)
    expect(Number(s.tip)).toBe(0)
    const rows = (await as(world().a).get('/api/admin/audit?eventType=point_underpaid')).body as any[]
    expect(rows.find((a) => a.entityId === r.body.saleId)?.payload).toMatchObject({ paid: CART_TOTAL - 50, shortfall: 50, registeredTotal: CART_TOTAL })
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

// Batch L05 (DC-4, DC-5): quantities and order ids of register-sale / status / cancel / print-ticket.
// Amount of the one-cookie test order
const APPROX_PAID = 40
const uuid0 = '00000000-0000-4000-8000-000000000000'

async function health() {
  const r = await fetch(`${process.env.E2E_API_URL ?? 'http://localhost:3001'}/health`).catch(() => null)
  return r?.status
}
async function auditRows(eventType: string) {
  const r = await as(world().a).get(`/api/admin/audit?eventType=${eventType}`)
  expect(r.status).toBe(200)
  return r.body as any[]
}
function registerLines(orderId: string, lines: unknown[], total = APPROX_PAID, extra: Record<string, unknown> = {}) {
  return as(world().a, 'cashier').post('/api/admin/point/register-sale', { orderId, items: lines, total, ...extra })
}
const galleta = (quantity: unknown, extra: Record<string, unknown> = {}) => ({ productId: world().a.plainProductId, name: 'Galleta E2E', price: 40, quantity, ...extra })

describe('Point: cantidades (DC-4)', () => {
  const BAD: Array<[string, unknown]> = [['negativa', -1], ['cero', 0], ['fraccionaria', 0.5], ['texto', '2'], ['de 1e12', 1e12], ['de 300 millones', 300_000_000], ['nula', null]]

  it.each(BAD)('orden SIN pagar con cantidad %s: se rechaza, sin venta, sin tocar el stock y sin auditoría', async (_n, q) => {
    const orderId = await charge(APPROX_PAID) // queda "en proceso": no está pagada
    const count = await salesCount()
    const before = await stock(world().a.plainProductId)
    const auditBefore = (await auditRows('point_paid_not_registered')).length
    const r = await registerLines(orderId, [galleta(q)])
    expect(r.status).toBe(409) // aún no paga: el POS no puede registrar nada
    expect(await salesCount()).toBe(count)
    expect(await stock(world().a.plainProductId)).toBe(before)
    expect((await auditRows('point_paid_not_registered')).length).toBe(auditBefore)
  })

  it('orden cancelada con cantidad inválida: se rechaza como cancelada, sin auditoría', async () => {
    const orderId = await charge(APPROX_PAID)
    await resolve(orderId, 'canceled')
    const r = await registerLines(orderId, [galleta(-3)])
    expect(r.status).toBe(400)
    expect(r.body.error).toBe('El pago fue cancelado o rechazado en la terminal.')
    expect((await auditRows('point_paid_not_registered')).some((a: any) => a.entityId === orderId)).toBe(false)
  })

  it.each(BAD)('orden PAGADA con cantidad %s: no se pierde, responde «el cobro sí se hizo» y deja fila de auditoría', async (_n, q) => {
    const orderId = await charge(APPROX_PAID)
    await resolve(orderId, 'paid')
    const count = await salesCount()
    const before = await stock(world().a.plainProductId)
    const r = await registerLines(orderId, [galleta(q)])
    expect(r.status).toBe(400)
    expect(r.body.error).toBe(PAID_ERROR)
    expect(await salesCount()).toBe(count)
    expect(await stock(world().a.plainProductId)).toBe(before) // una cantidad negativa no sube el inventario
    const rows = (await auditRows('point_paid_not_registered')).filter((a: any) => a.entityId === orderId)
    expect(rows).toHaveLength(1)
    expect(rows[0].payload).toMatchObject({ orderId, reason: 'invalid_quantities', paidAmount: APPROX_PAID })
    expect(rows[0].payload.lines).toHaveLength(1)

    // El POS reintenta: sigue sin venta y no se llena la auditoría de filas repetidas.
    const again = await registerLines(orderId, [galleta(q)])
    expect(again.status).toBe(400)
    expect((await auditRows('point_paid_not_registered')).filter((a: any) => a.entityId === orderId)).toHaveLength(1)
  })

  it('orden pagada con carrito inválido: el administrador puede registrar la venta después con la misma orden', async () => {
    const orderId = await charge(APPROX_PAID)
    await resolve(orderId, 'paid')
    expect((await registerLines(orderId, [galleta(0.5)])).status).toBe(400)
    const ok = await registerLines(orderId, [galleta(1)])
    expect(ok.status).toBe(200)
    expect(ok.body.ok).toBe(true)
  })

  it('renglón con id que no es UUID en una orden pagada: no es un 500, queda auditado', async () => {
    const orderId = await charge(APPROX_PAID)
    await resolve(orderId, 'paid')
    const r = await registerLines(orderId, [{ productId: 'no-es-uuid', name: 'x', quantity: 1, price: 40 }])
    expect(r.status).toBe(400)
    expect(r.body.error).toBe(PAID_ERROR)
    expect((await auditRows('point_paid_not_registered')).some((a: any) => a.entityId === orderId)).toBe(true)
  })

  it('cantidad enorme con una campaña activa: la API sigue viva, respuesta clara y sin venta', async () => {
    const { a: store } = world()
    const camp = await as(store).post('/api/admin/campaigns', {
      name: 'Prueba 3x2 L05', type: 'nxm', config: { buy: 3, pay: 2 }, productIds: [store.plainProductId], categoryIds: [],
    })
    expect(camp.status).toBe(201)
    try {
      const orderId = await charge(APPROX_PAID)
      await resolve(orderId, 'paid')
      const count = await salesCount()
      const r = await registerLines(orderId, [galleta(300_000_000)])
      expect(r.status).toBe(400)
      expect(r.body.error).toBe(PAID_ERROR)
      expect(await health()).toBe(200)
      expect(await salesCount()).toBe(count)
      // También por el camino normal del POS
      const sale = await as(store, 'cashier').post('/api/admin/sales', { items: [{ productId: store.plainProductId, quantity: 300_000_000, unitPrice: 40 }], paymentMethod: 'cash' })
      expect(sale.status).toBe(400)
      expect(await health()).toBe(200)
    } finally {
      await as(store).del(`/api/admin/campaigns/${camp.body.id}`)
    }
  })

  it('con campaña 3x2 activa, una venta Point normal de 3 piezas sigue cobrando 2 (camino sin cambios)', async () => {
    const { a: store } = world()
    const camp = await as(store).post('/api/admin/campaigns', {
      name: 'Prueba 3x2 L05b', type: 'nxm', config: { buy: 3, pay: 2 }, productIds: [store.plainProductId], categoryIds: [],
    })
    expect(camp.status).toBe(201)
    try {
      const orderId = await charge(80)
      await resolve(orderId, 'paid')
      const r = await registerLines(orderId, [galleta(3)], 80)
      expect(r.status).toBe(200)
      const s = await sale(r.body.saleId)
      expect(Number(s.total)).toBe(80)
      expect(Number(s.discount)).toBe(40)
    } finally {
      await as(store).del(`/api/admin/campaigns/${camp.body.id}`)
    }
  })

  it('venta normal de POS con cantidad enorme o fraccionaria: 400 y sin venta', async () => {
    const { a: store } = world()
    const count = await salesCount()
    for (const q of [-1, 0, 0.5, 1e12, '2', 1000]) {
      const r = await as(store, 'cashier').post('/api/admin/sales', { items: [{ productId: store.plainProductId, quantity: q, unitPrice: 40 }], paymentMethod: 'cash' })
      expect(r.status).toBe(400)
    }
    expect(await salesCount()).toBe(count)
  })

  it('extra con cantidad inválida en una orden pagada: auditado, sin venta', async () => {
    const { a: store } = world()
    const orderId = await charge(105)
    await resolve(orderId, 'paid')
    const r = await registerLines(orderId, [{ productId: store.productId, name: 'Café E2E', price: 105, quantity: 1, modifiers: [{ id: store.extraId, name: 'Shot extra', price: 5, quantity: 11 }] }], 105)
    expect(r.status).toBe(400)
    expect(r.body.error).toBe(PAID_ERROR)
    expect((await auditRows('point_paid_not_registered')).some((a: any) => a.entityId === orderId)).toBe(true)
  })

  it('producto inexistente (falsificación) sigue rechazado como antes, sin fila de «pagada sin registrar»', async () => {
    const orderId = await charge(APPROX_PAID)
    await resolve(orderId, 'paid')
    const r = await registerLines(orderId, [{ productId: uuid0, name: 'x', quantity: 1, price: 40 }])
    expect(r.status).toBe(400)
    expect(r.body.error).toBe(PAID_ERROR)
    expect((await auditRows('point_paid_not_registered')).some((a: any) => a.entityId === orderId)).toBe(false)
  })
})

describe('Point: orderId (DC-5)', () => {
  const BAD_IDS: Array<[string, unknown]> = [
    ['con #', 'mock-abc#a'], ['con ?', 'mock-abc?x=1'], ['con /', 'a/b'], ['con ..', '..'], ['con espacio', 'mock abc'],
    ['con espacio al final', 'mock-abc '], ['con salto de línea', 'mock-abc\n'], ['de 65 caracteres', 'a'.repeat(65)], ['vacío', ''],
    ['arreglo', ['mock-abc']], ['objeto', { id: 'mock-abc' }], ['número', 12345], ['con %23', 'mock-abc%23a'],
  ]

  it.each(BAD_IDS)('register-sale con orderId %s: 400, sin venta, y la orden pagada de verdad no se duplica', async (_n, bad) => {
    const real = await charge(APPROX_PAID)
    await resolve(real, 'paid')
    const count = await salesCount()
    const r = await registerLines(bad as any, [galleta(1)])
    expect(r.status).toBe(400)
    expect(r.body.error).toBe(PAID_ERROR)
    expect(await salesCount()).toBe(count)
  })

  it('la orden pagada se registra una sola vez aunque se intente con variantes del id', async () => {
    const real = await charge(APPROX_PAID)
    await resolve(real, 'paid')
    const count = await salesCount()
    for (const variant of [`${real}#a`, `${real} `, `${real}/`, `${real}?`, `${real}%00`]) {
      expect((await registerLines(variant, [galleta(1)])).status).toBe(400)
    }
    expect(await salesCount()).toBe(count)
    const ok = await registerLines(real, [galleta(1)])
    expect(ok.status).toBe(200)
    expect(await salesCount()).toBe(count + 1)
  })

  it('status y cancel con ids raros: 400 y la orden queda intacta', async () => {
    const real = await charge(APPROX_PAID)
    const cashier = as(world().a, 'cashier')
    for (const bad of ['a%23b', 'a%3Fb', 'a%2Fb', '..%2F..', 'a%20b', 'x'.repeat(65)]) {
      expect((await cashier.get(`/api/admin/point/status/${bad}`)).status).toBe(400)
      expect((await cashier.post(`/api/admin/point/cancel/${bad}`)).status).toBe(400)
    }
    const st = await cashier.get(`/api/admin/point/status/${real}`)
    expect(st.status).toBe(200)
    expect(st.body.status).toBe('processing')
    expect((await cashier.post(`/api/admin/point/cancel/${real}`)).body.status).toBe('canceled')
  })

  it('print-ticket: cantidades o totales que no son números dan 400; uno normal sigue imprimiendo', async () => {
    const cashier = as(world().a, 'cashier')
    const ticket = (items: unknown, total: unknown = 40) => cashier.post('/api/admin/point/print-ticket', { items, total, tenantName: 'Tienda E2E', paymentMethod: 'card' })
    expect((await ticket([{ name: 'Galleta', quantity: 1, price: 40 }])).status).toBe(200)
    for (const items of [[{ name: 'x', quantity: -1, price: 40 }], [{ name: 'x', quantity: 0.5, price: 40 }], [{ name: 'x', quantity: 1e12, price: 40 }], [{ name: 'x', quantity: '1', price: 40 }], 'x', []]) {
      expect((await ticket(items)).status).toBe(400)
    }
    expect((await ticket([{ name: 'x', quantity: 1, price: 40 }], 'mucho')).status).toBe(400)
  })
})
