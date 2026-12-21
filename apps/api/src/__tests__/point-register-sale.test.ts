import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

const PRODUCT_ID = '00000000-0000-4000-8000-000000000001'
const SALE_ID = '00000000-0000-4000-8000-000000000002'
const ORDER_ID = 'order-abc-123'

const PAID_ERROR = 'El cobro sí se hizo en la terminal. No vuelvas a cobrar: avísale al administrador para registrar la venta.'

function dbProduct(overrides: Record<string, unknown> = {}) {
  return { id: PRODUCT_ID, tenantId: 'tenant-a', categoryId: 'cat-1', name: 'Latte', price: '100.00', stock: 10, active: true, ...overrides }
}

const mocks = vi.hoisted(() => ({
  findSale: vi.fn(),
  findCashSession: vi.fn(),
  findProduct: vi.fn(),
  findModifiers: vi.fn(),
  loadCampaigns: vi.fn(),
  insert: vi.fn(),
  insertValues: vi.fn(),
  insertReturning: vi.fn(),
  update: vi.fn(),
  fetch: vi.fn(),
  userPermissions: ['sales.create'] as string[],
}))

vi.mock('@storehub/db', async () => {
  const { pgTable, uuid, integer } = await import('drizzle-orm/pg-core')
  const products = pgTable('products', { id: uuid('id'), stock: integer('stock') })
  return {
    db: {
      query: {
        sales: { findFirst: mocks.findSale },
        cashSessions: { findFirst: mocks.findCashSession },
        users: { findFirst: vi.fn() },
        // L21: register-sale first looks for a server-frozen order; these tests are the old flow (none exists).
        pointOrders: { findFirst: vi.fn().mockResolvedValue(undefined) },
        products: { findFirst: mocks.findProduct },
        modifierOptions: { findMany: mocks.findModifiers },
      },
      insert: mocks.insert,
      update: mocks.update,
    },
    products,
    sales: {},
    saleItems: {},
    cashSessions: {},
    auditLog: {},
    pointOrders: {},
    loyaltyPrizeProofs: {},
  }
})

// These tests cover the browser-cart flow (internal flag OFF); the flag itself is tested in feature-flags.test.ts and the e2e.
vi.mock('../lib/feature-flags.js', () => ({ featureFlagOn: async () => false }))
vi.mock('../lib/campaign-loader.js', () => ({
  loadActiveCampaigns: mocks.loadCampaigns,
}))

vi.mock('../middleware/auth.js', () => ({
  authenticate: async (request: any) => {
    request.user = {
      id: 'user-a',
      tenantId: 'tenant-a',
      email: 'user@a.test',
      permissions: [...mocks.userPermissions],
    }
  },
}))

import { pointRoutes } from '../routes/point.js'
import { createMockOrder, resolveMockOrder } from '../lib/point-mock.js'

function mpOrderResponse(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      status: 'processed',
      config: { point: { terminal_id: 'term-1' } },
      transactions: { payments: [{ status: 'processed', paid_amount: '100.00', amount: '100.00' }] },
      ...overrides,
    }),
  }
}

function mpPaidAmount(amount: string) {
  return mpOrderResponse({ transactions: { payments: [{ status: 'processed', paid_amount: amount, amount }] } })
}

async function postRegisterSale(
  body: Record<string, unknown> = {},
  tenantConfig: Record<string, unknown> = { payments: { pointAccessToken: 'tok', pointTerminalId: 'term-1' } },
) {
  const app = Fastify()
  app.addHook('preHandler', async (request) => {
    request.tenant = { id: 'tenant-a', config: tenantConfig } as any
  })
  await app.register(pointRoutes)
  const response = await app.inject({
    method: 'POST',
    url: '/api/admin/point/register-sale',
    payload: {
      orderId: ORDER_ID,
      items: [{ productId: PRODUCT_ID, name: 'Latte', quantity: 1, price: 100 }],
      total: 100,
      ...body,
    },
  })
  await app.close()
  return response
}

function insertedSale() {
  return mocks.insertValues.mock.calls[0][0]
}

function insertedItems() {
  return mocks.insertValues.mock.calls[1][0]
}

function insertedAudit(eventType: string) {
  return mocks.insertValues.mock.calls.map(c => c[0]).find(v => v?.eventType === eventType)
}

describe('POST /api/admin/point/register-sale — verificación e idempotencia (SEC-005)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('fetch', mocks.fetch)
    delete process.env.POINT_MOCK
    mocks.userPermissions = ['sales.create']
    mocks.findSale.mockResolvedValue(null)
    mocks.findCashSession.mockResolvedValue(null)
    mocks.findProduct.mockResolvedValue(dbProduct())
    mocks.findModifiers.mockResolvedValue([])
    mocks.loadCampaigns.mockResolvedValue({ resolved: [], campaignDays: {} })
    mocks.insert.mockImplementation(() => ({ values: mocks.insertValues }))
    mocks.insertValues.mockImplementation(() => ({ returning: mocks.insertReturning }))
    mocks.insertReturning.mockResolvedValue([{ id: SALE_ID }])
    mocks.update.mockImplementation(() => ({
      set: () => ({ where: vi.fn().mockResolvedValue(undefined) }),
    }))
    mocks.fetch.mockResolvedValue(mpOrderResponse())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    delete process.env.POINT_MOCK
  })

  it('registra la venta cuando MP confirma la orden aprobada con el monto correcto', async () => {
    const response = await postRegisterSale()

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ ok: true, saleId: SALE_ID })
    expect(mocks.fetch).toHaveBeenCalledWith(
      expect.stringContaining(`/v1/orders/${ORDER_ID}`),
      expect.objectContaining({ headers: { Authorization: 'Bearer tok' } }),
    )
    expect(insertedSale()).toMatchObject({
      tenantId: 'tenant-a',
      paymentMethod: 'card',
      pointOrderId: ORDER_ID,
      notes: `point:${ORDER_ID}`,
      status: 'approved',
    })
    expect(mocks.update).toHaveBeenCalled() // stock deduction
  })

  it('espera y reintenta cuando MP aún reporta la orden en proceso', async () => {
    mocks.fetch
      .mockResolvedValueOnce(mpOrderResponse({ status: 'processing', transactions: { payments: [{ status: 'processing' }] } }))
      .mockResolvedValueOnce(mpOrderResponse())

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ ok: true, saleId: SALE_ID })
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
  })

  it('rechaza una orden cancelada o rechazada sin crear la venta', async () => {
    mocks.fetch.mockResolvedValue(mpOrderResponse({ status: 'canceled', transactions: { payments: [{ status: 'cancelled' }] } }))

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: 'El pago fue cancelado o rechazado en la terminal.' })
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('cobro MENOR que el total: el cobro es definitivo, se registra al total del servidor y se audita la diferencia', async () => {
    mocks.fetch.mockResolvedValue(mpPaidAmount('90.00'))

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(200)
    expect(insertedSale()).toMatchObject({ total: '100', tip: '0', discount: '0' })
    expect(insertedAudit('point_underpaid')).toMatchObject({
      entityId: SALE_ID, payload: expect.objectContaining({ orderId: ORDER_ID, paid: 90, registeredTotal: 100, shortfall: 10, causes: [] }),
    })
  })

  it('acepta cuando el monto cobrado es MAYOR y registra la diferencia como propina', async () => {
    mocks.fetch.mockResolvedValue(mpPaidAmount('110.00'))

    const response = await postRegisterSale({ tip: 5, total: 105 })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ ok: true, saleId: SALE_ID })
    expect(insertedSale()).toMatchObject({ total: '110', tip: '10' }) // $5 del POS + $5 cobrados de más
  })

  it('la tolerancia de un centavo no rechaza pagos equivalentes', async () => {
    mocks.fetch.mockResolvedValue(mpPaidAmount('100.004'))

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(200)
    expect(insertedSale()).toMatchObject({ total: '100', tip: '0' })
    expect(insertedAudit('point_underpaid')).toBeUndefined()
  })

  it('rechaza una orden que no existe en la cuenta del tenant (otro tenant o id falso)', async () => {
    mocks.fetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({ message: 'Order not found' }) })

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: 'No encontramos la orden de pago en Mercado Pago. Si el cobro sí se realizó, avísale al administrador.' })
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('rechaza una orden aprobada cobrada en una terminal distinta a la configurada', async () => {
    mocks.fetch.mockResolvedValue(mpOrderResponse({ config: { point: { terminal_id: 'term-otra' } } }))

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(400)
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('devuelve 409 POINT_ORDER_PENDING si la orden sigue en proceso tras los reintentos', async () => {
    mocks.fetch.mockResolvedValue(mpOrderResponse({ status: 'processing', transactions: { payments: [{ status: 'processing' }] } }))

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ code: 'POINT_ORDER_PENDING' })
    expect(mocks.insert).not.toHaveBeenCalled()
  }, 15000)

  it('una segunda llamada con la misma orden devuelve la venta existente sin consultar MP, recalcular precios ni insertar', async () => {
    mocks.findSale.mockResolvedValue({ id: 'sale-existing' })

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ ok: true, saleId: 'sale-existing', duplicate: true })
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.findProduct).not.toHaveBeenCalled()
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('una carrera contra el índice único devuelve la venta existente', async () => {
    mocks.findSale.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'sale-existing' })
    mocks.insertReturning.mockRejectedValueOnce({ code: '23505' })

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ ok: true, saleId: 'sale-existing', duplicate: true })
  })

  describe('con el simulador POINT_MOCK (staging, sin credenciales reales)', () => {
    it('registra la venta de una orden mock pagada, sin token configurado', async () => {
      process.env.POINT_MOCK = 'true'
      const { orderId } = createMockOrder(100)
      resolveMockOrder(orderId, 'paid')

      const response = await postRegisterSale({ orderId }, {})

      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({ ok: true, saleId: SALE_ID })
      expect(mocks.fetch).not.toHaveBeenCalled()
      expect(insertedSale()).toMatchObject({ pointOrderId: orderId })
    })

    it('rechaza una orden mock cancelada', async () => {
      process.env.POINT_MOCK = 'true'
      const { orderId } = createMockOrder(100)
      resolveMockOrder(orderId, 'canceled')

      const response = await postRegisterSale({ orderId }, {})

      expect(response.statusCode).toBe(400)
      expect(response.json()).toEqual({ error: 'El pago fue cancelado o rechazado en la terminal.' })
      expect(mocks.insert).not.toHaveBeenCalled()
    })

    it('una orden mock sin resolver queda pendiente', async () => {
      process.env.POINT_MOCK = 'true'
      const { orderId } = createMockOrder(100)

      const response = await postRegisterSale({ orderId }, {})

      expect(response.statusCode).toBe(409)
      expect(response.json()).toMatchObject({ code: 'POINT_ORDER_PENDING' })
      expect(mocks.insert).not.toHaveBeenCalled()
    })

    it('acepta un monto mock mayor y lo registra como propina', async () => {
      process.env.POINT_MOCK = 'true'
      const { orderId } = createMockOrder(110)
      resolveMockOrder(orderId, 'paid')

      const response = await postRegisterSale({ orderId }, {})

      expect(response.statusCode).toBe(200)
      expect(insertedSale()).toMatchObject({ total: '110', tip: '10' })
    })

    it('un monto mock menor al total se registra al total del servidor y queda auditado', async () => {
      process.env.POINT_MOCK = 'true'
      const { orderId } = createMockOrder(90)
      resolveMockOrder(orderId, 'paid')

      const response = await postRegisterSale({ orderId }, {})

      expect(response.statusCode).toBe(200)
      expect(insertedSale()).toMatchObject({ total: '100', tip: '0' })
      expect(insertedAudit('point_underpaid')).toMatchObject({ payload: expect.objectContaining({ shortfall: 10 }) })
    })
  })
})

describe('POST /api/admin/point/register-sale — precios del lado del servidor (SEC-005)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('fetch', mocks.fetch)
    delete process.env.POINT_MOCK
    mocks.userPermissions = ['sales.create']
    mocks.findSale.mockResolvedValue(null)
    mocks.findCashSession.mockResolvedValue(null)
    mocks.findProduct.mockResolvedValue(dbProduct())
    mocks.findModifiers.mockResolvedValue([])
    mocks.loadCampaigns.mockResolvedValue({ resolved: [], campaignDays: {} })
    mocks.insert.mockImplementation(() => ({ values: mocks.insertValues }))
    mocks.insertValues.mockImplementation(() => ({ returning: mocks.insertReturning }))
    mocks.insertReturning.mockResolvedValue([{ id: SALE_ID }])
    mocks.update.mockImplementation(() => ({
      set: () => ({ where: vi.fn().mockResolvedValue(undefined) }),
    }))
    mocks.fetch.mockResolvedValue(mpOrderResponse())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    delete process.env.POINT_MOCK
  })

  it('rechaza un producto que no existe o es de otro tenant (falsificación) con el mensaje de cobro realizado', async () => {
    mocks.findProduct.mockResolvedValue(null)

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: PAID_ERROR })
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('registra una orden pagada aunque no haya stock suficiente (el stock queda negativo)', async () => {
    // El cobro Point es final: con stock 0 la venta igual se registra y la
    // deducción de stock corre (queda en -1), con advertencia en logs.
    mocks.findProduct.mockResolvedValue(dbProduct({ stock: 0 }))

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(200)
    expect(insertedSale()).toMatchObject({ total: '100', status: 'approved' })
    expect(mocks.update).toHaveBeenCalled() // stock deduction runs (goes negative)
  })

  it('registra una orden pagada cuyo producto se desactivó durante la venta', async () => {
    mocks.findProduct.mockResolvedValue(dbProduct({ active: false }))

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(200)
    expect(insertedItems()[0]).toMatchObject({ productId: PRODUCT_ID, unitPrice: '100', originalPrice: '100' })
  })

  it('carrito desactualizado: registra con precios del servidor y la diferencia como propina', async () => {
    // El precio bajó de $100 a $90 mientras el producto estaba en el carrito.
    // El cliente ya pagó $100: la venta se registra a $90 y los $10 como propina.
    mocks.findProduct.mockResolvedValue(dbProduct({ price: '90.00' }))

    const response = await postRegisterSale() // total del cliente: 100, pagado: 100

    expect(response.statusCode).toBe(200)
    expect(insertedSale()).toMatchObject({ total: '100', tip: '10', discount: '0' })
    expect(insertedItems()[0]).toMatchObject({ productId: PRODUCT_ID, unitPrice: '90', originalPrice: '90' })
  })

  it('cobrar $10 y registrar un producto de $100: se registra a $100 (el precio de la BD) y queda auditado el faltante', async () => {
    mocks.fetch.mockResolvedValue(mpPaidAmount('10.00'))

    const response = await postRegisterSale({ total: 10 })

    expect(response.statusCode).toBe(200)
    expect(insertedSale()).toMatchObject({ total: '100', tip: '0', discount: '0' })
    expect(insertedAudit('point_underpaid')).toMatchObject({ payload: expect.objectContaining({ paid: 10, shortfall: 90, browserTotal: 10 }) })
  })

  it('el precio sube a mitad de la venta: el cobro de $100 se registra a $120 con el faltante auditado', async () => {
    mocks.findProduct.mockResolvedValue(dbProduct({ price: '120.00' }))

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(200)
    expect(insertedSale()).toMatchObject({ total: '120', tip: '0' })
    expect(insertedAudit('point_underpaid')).toMatchObject({ payload: expect.objectContaining({ shortfall: 20 }) })
  })

  it('una propina que el navegador dice pero que no se cobró no se registra como propina', async () => {
    const response = await postRegisterSale({ tip: 30, total: 130 }) // cobrado: 100

    expect(response.statusCode).toBe(200)
    expect(insertedSale()).toMatchObject({ total: '100', tip: '0' })
    expect(insertedAudit('point_underpaid')).toBeUndefined()
  })

  it('calcula el descuento de campaña en el servidor y lo audita', async () => {
    mocks.loadCampaigns.mockResolvedValue({
      resolved: [{ id: 'camp-1', name: '10% en lattes', type: 'percentage', config: { percent: 10 }, priority: 1, eligibleProductIds: new Set([PRODUCT_ID]) }],
      campaignDays: {},
    })
    mocks.fetch.mockResolvedValue(mpPaidAmount('90.00'))

    const response = await postRegisterSale({ total: 90 })

    expect(response.statusCode).toBe(200)
    expect(insertedSale()).toMatchObject({ total: '90', discount: '10' })
    expect(insertedAudit('campaign_applied')).toMatchObject({
      entityType: 'sale',
      entityId: SALE_ID,
      payload: { campaigns: [{ campaignId: 'camp-1', name: '10% en lattes', type: 'percentage', discount: 10 }], totalCampaignDiscount: 10 },
    })
  })

  it('cobra modificadores repetidos con precio de base de datos (×2)', async () => {
    mocks.findModifiers.mockResolvedValue([
      { id: '00000000-0000-4000-8000-0000000000a1', name: 'Shot extra', price: '10.00', active: true, group: { active: true, tenantId: 'tenant-a', productLinks: [{ productId: PRODUCT_ID }], categoryLinks: [] } },
    ])
    mocks.fetch.mockResolvedValue(mpPaidAmount('120.00'))

    const response = await postRegisterSale({
      items: [{ productId: PRODUCT_ID, name: 'Latte', quantity: 1, price: 120, modifiers: [{ id: '00000000-0000-4000-8000-0000000000a1', name: 'Shot extra', price: 10, quantity: 2 }] }],
      total: 120,
    })

    expect(response.statusCode).toBe(200)
    expect(insertedItems()[0]).toMatchObject({ unitPrice: '120', originalPrice: '100', subtotal: '120' })
    expect(insertedItems()[0].modifiers).toEqual([{ id: '00000000-0000-4000-8000-0000000000a1', name: 'Shot extra', price: 10, quantity: 2 }])
  })

  it('cobra con precio de BD un modificador desactivado o desligado durante la venta', async () => {
    // El cobro Point es final: la opción se desactivó y se desligó del producto
    // después de agregarla al carrito; igual se registra con el precio de la BD.
    mocks.findModifiers.mockResolvedValue([
      { id: '00000000-0000-4000-8000-0000000000a1', name: 'Shot extra', price: '10.00', active: false, group: { active: true, tenantId: 'tenant-a', productLinks: [], categoryLinks: [] } },
    ])
    mocks.fetch.mockResolvedValue(mpPaidAmount('110.00'))

    const response = await postRegisterSale({
      items: [{ productId: PRODUCT_ID, name: 'Latte', quantity: 1, price: 110, modifiers: [{ id: '00000000-0000-4000-8000-0000000000a1', name: 'Shot extra', price: 10 }] }],
      total: 110,
    })

    expect(response.statusCode).toBe(200)
    expect(insertedItems()[0]).toMatchObject({ unitPrice: '110', originalPrice: '100', subtotal: '110' })
    expect(insertedItems()[0].modifiers).toEqual([{ id: '00000000-0000-4000-8000-0000000000a1', name: 'Shot extra', price: 10, quantity: 1 }])
  })

  it('rechaza un modificador que no existe o es de otro tenant (falsificación) con el mensaje de cobro realizado', async () => {
    mocks.findModifiers.mockResolvedValue([]) // la opción no existe
    mocks.fetch.mockResolvedValue(mpPaidAmount('110.00'))

    const response = await postRegisterSale({
      items: [{ productId: PRODUCT_ID, name: 'Latte', quantity: 1, price: 110, modifiers: [{ id: '00000000-0000-4000-8000-0000000000a2', name: 'Shot extra', price: 10 }] }],
      total: 110,
    })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: PAID_ERROR })
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('rechaza un modificador de otro tenant con el mensaje de cobro realizado', async () => {
    mocks.findModifiers.mockResolvedValue([
      { id: '00000000-0000-4000-8000-0000000000a1', name: 'Shot extra', price: '10.00', active: true, group: { active: true, tenantId: 'tenant-b', productLinks: [{ productId: PRODUCT_ID }], categoryLinks: [] } },
    ])
    mocks.fetch.mockResolvedValue(mpPaidAmount('110.00'))

    const response = await postRegisterSale({
      items: [{ productId: PRODUCT_ID, name: 'Latte', quantity: 1, price: 110, modifiers: [{ id: '00000000-0000-4000-8000-0000000000a1', name: 'Shot extra', price: 10 }] }],
      total: 110,
    })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: PAID_ERROR })
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('descuento manual SIN el permiso sales.discount: se ignora, se registra al total real y se audita', async () => {
    mocks.fetch.mockResolvedValue(mpPaidAmount('80.00'))

    const response = await postRegisterSale({ discount: 20, total: 80 })

    expect(response.statusCode).toBe(200)
    expect(insertedSale()).toMatchObject({ total: '100', discount: '0', tip: '0' })
    expect(insertedAudit('manual_discount')).toBeUndefined()
    expect(insertedAudit('point_discount_ignored')).toMatchObject({
      entityId: SALE_ID, payload: expect.objectContaining({ orderId: ORDER_ID, requested: 20, applied: 0, reason: 'user_without_sales_discount' }),
    })
    expect(insertedAudit('point_underpaid')).toMatchObject({ payload: expect.objectContaining({ shortfall: 20, causes: ['discount_ignored'] }) })
  })

  it('descuento manual con sales.discount: se respeta y se audita como manual_discount', async () => {
    mocks.userPermissions = ['sales.create', 'sales.discount']
    mocks.fetch.mockResolvedValue(mpPaidAmount('80.00'))

    const response = await postRegisterSale({ discount: 20, total: 80 })

    expect(response.statusCode).toBe(200)
    expect(insertedSale()).toMatchObject({ total: '80', discount: '20', tip: '0' })
    expect(insertedAudit('manual_discount')).toMatchObject({ payload: expect.objectContaining({ requested: 20, applied: 20, clamped: false, orderId: ORDER_ID }) })
    expect(insertedAudit('point_discount_ignored')).toBeUndefined()
    expect(insertedAudit('point_underpaid')).toBeUndefined()
  })

  it('descuento mayor al total con permiso: se topa, el total nunca baja de cero y lo cobrado de más es propina', async () => {
    mocks.userPermissions = ['sales.create', 'sales.discount']
    mocks.fetch.mockResolvedValue(mpPaidAmount('0.01'))

    const response = await postRegisterSale({ discount: 5000, total: 0.01 })

    expect(response.statusCode).toBe(200)
    expect(insertedSale()).toMatchObject({ total: '0.01', discount: '100', tip: '0.01' })
    expect(insertedAudit('manual_discount')).toMatchObject({ payload: expect.objectContaining({ requested: 5000, applied: 100, clamped: true }) })
  })

  describe('límite de descuento del cajero (Point nunca rechaza: recorta y audita)', () => {
    const config = (percent: number) => ({ payments: { pointAccessToken: 'tok', pointTerminalId: 'term-1' }, cashierDiscountMaxPercent: percent })

    it('50 % con límite de 20 %: se recorta a 20 %, la venta se registra y la auditoría trae porcentaje, límite y recorte', async () => {
      mocks.userPermissions = ['sales.create', 'sales.discount']
      mocks.fetch.mockResolvedValue(mpPaidAmount('50.00'))

      const response = await postRegisterSale({ discount: 50, total: 50 }, config(20))

      expect(response.statusCode).toBe(200)
      expect(insertedSale()).toMatchObject({ total: '80', discount: '20', tip: '0' })
      expect(insertedAudit('manual_discount')).toMatchObject({
        entityId: SALE_ID,
        payload: expect.objectContaining({ requested: 50, applied: 20, clamped: true, clampedBy: 'limit', percent: 20, limitPercent: 20, limitAmount: 20, appliedBy: 'user-a', orderId: ORDER_ID }),
      })
      expect(insertedAudit('point_underpaid')).toMatchObject({ payload: expect.objectContaining({ shortfall: 30, causes: ['discount_over_cashier_limit'] }) })
    })

    it('dentro del límite: se respeta tal cual y no hay recorte ni faltante', async () => {
      mocks.userPermissions = ['sales.create', 'sales.discount']
      mocks.fetch.mockResolvedValue(mpPaidAmount('80.00'))

      const response = await postRegisterSale({ discount: 20, total: 80 }, config(20))

      expect(response.statusCode).toBe(200)
      expect(insertedSale()).toMatchObject({ total: '80', discount: '20' })
      expect(insertedAudit('manual_discount')).toMatchObject({ payload: expect.objectContaining({ applied: 20, clamped: false, clampedBy: null, percent: 20, limitPercent: 20 }) })
      expect(insertedAudit('point_underpaid')).toBeUndefined()
    })

    it('límite de 0 %: se anula el descuento, se registra al total y la auditoría explica por qué', async () => {
      mocks.userPermissions = ['sales.create', 'sales.discount']
      mocks.fetch.mockResolvedValue(mpPaidAmount('90.00'))

      const response = await postRegisterSale({ discount: 10, total: 90 }, config(0))

      expect(response.statusCode).toBe(200)
      expect(insertedSale()).toMatchObject({ total: '100', discount: '0' })
      expect(insertedAudit('manual_discount')).toBeUndefined()
      expect(insertedAudit('point_discount_ignored')).toMatchObject({ payload: expect.objectContaining({ requested: 10, applied: 0, reason: 'over_cashier_limit', limitPercent: 0 }) })
    })

    it('administrador y gerente (sales.override_price) no tienen límite de porcentaje', async () => {
      mocks.userPermissions = ['sales.create', 'sales.discount', 'sales.override_price']
      mocks.fetch.mockResolvedValue(mpPaidAmount('10.00'))

      const response = await postRegisterSale({ discount: 90, total: 10 }, config(10))

      expect(response.statusCode).toBe(200)
      expect(insertedSale()).toMatchObject({ total: '10', discount: '90' })
      expect(insertedAudit('manual_discount')).toMatchObject({ payload: expect.objectContaining({ applied: 90, percent: 90, limitPercent: null, clamped: false }) })
    })

    it('sin ajuste (tiendas existentes): 100 %, nada cambia', async () => {
      mocks.userPermissions = ['sales.create', 'sales.discount']
      mocks.fetch.mockResolvedValue(mpPaidAmount('0.01'))

      const response = await postRegisterSale({ discount: 100, total: 0.01 })

      expect(response.statusCode).toBe(200)
      expect(insertedSale()).toMatchObject({ discount: '100' })
      expect(insertedAudit('manual_discount')).toMatchObject({ payload: expect.objectContaining({ limitPercent: 100, clamped: false }) })
    })
  })

  it('descuento que no es un número válido: se ignora y se audita sin romper el registro', async () => {
    mocks.userPermissions = ['sales.create', 'sales.discount']
    const response = await postRegisterSale({ discount: 'abc' })

    expect(response.statusCode).toBe(200)
    expect(insertedSale()).toMatchObject({ total: '100', discount: '0' })
    expect(insertedAudit('point_discount_ignored')).toMatchObject({ payload: expect.objectContaining({ reason: 'invalid_amount' }) })
  })

  it('ignora un descuento manual negativo', async () => {
    const response = await postRegisterSale({ discount: -50 })

    expect(response.statusCode).toBe(200)
    expect(insertedSale()).toMatchObject({ total: '100', discount: '0' })
  })
})
