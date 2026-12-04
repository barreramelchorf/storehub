import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

const PRODUCT_ID = '00000000-0000-4000-8000-000000000001'
const SALE_ID = '00000000-0000-4000-8000-000000000002'
const ORDER_ID = 'order-abc-123'

const mocks = vi.hoisted(() => ({
  findSale: vi.fn(),
  findCashSession: vi.fn(),
  insert: vi.fn(),
  insertValues: vi.fn(),
  insertReturning: vi.fn(),
  update: vi.fn(),
  fetch: vi.fn(),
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
      },
      insert: mocks.insert,
      update: mocks.update,
    },
    products,
    sales: {},
    saleItems: {},
    cashSessions: {},
  }
})

vi.mock('../middleware/auth.js', () => ({
  authenticate: async (request: any) => {
    request.user = {
      id: 'user-a',
      tenantId: 'tenant-a',
      email: 'user@a.test',
      permissions: ['sales.create'],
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

describe('POST /api/admin/point/register-sale — verificación e idempotencia (SEC-005)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('fetch', mocks.fetch)
    delete process.env.POINT_MOCK
    mocks.findSale.mockResolvedValue(null)
    mocks.findCashSession.mockResolvedValue(null)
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

  it('rechaza cuando el monto cobrado es MENOR que el total', async () => {
    mocks.fetch.mockResolvedValue(mpOrderResponse({ transactions: { payments: [{ status: 'processed', paid_amount: '90.00', amount: '90.00' }] } }))

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: 'El monto cobrado no coincide con el total de la venta. Avísale al administrador.' })
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('acepta cuando el monto cobrado es MAYOR y registra la diferencia como propina', async () => {
    mocks.fetch.mockResolvedValue(mpOrderResponse({ transactions: { payments: [{ status: 'processed', paid_amount: '110.00', amount: '110.00' }] } }))

    const response = await postRegisterSale({ tip: 5 })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ ok: true, saleId: SALE_ID })
    expect(insertedSale()).toMatchObject({ total: '110', tip: '15' }) // $5 del POS + $10 cobrados de más
  })

  it('la tolerancia de un centavo no rechaza pagos equivalentes', async () => {
    mocks.fetch.mockResolvedValue(mpOrderResponse({ transactions: { payments: [{ status: 'processed', paid_amount: '100.004', amount: '100.004' }] } }))

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(200)
    expect(insertedSale()).toMatchObject({ total: '100', tip: '0' })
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

  it('una segunda llamada con la misma orden devuelve la venta existente sin consultar MP ni insertar', async () => {
    mocks.findSale.mockResolvedValue({ id: 'sale-existing' })

    const response = await postRegisterSale()

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ ok: true, saleId: 'sale-existing', duplicate: true })
    expect(mocks.fetch).not.toHaveBeenCalled()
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

    it('rechaza un monto mock menor al total', async () => {
      process.env.POINT_MOCK = 'true'
      const { orderId } = createMockOrder(90)
      resolveMockOrder(orderId, 'paid')

      const response = await postRegisterSale({ orderId }, {})

      expect(response.statusCode).toBe(400)
      expect(mocks.insert).not.toHaveBeenCalled()
    })
  })
})
