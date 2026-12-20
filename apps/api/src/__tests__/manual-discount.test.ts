import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

const PRODUCT_ID = '00000000-0000-4000-8000-000000000001'
const SALE_ID = '00000000-0000-4000-8000-000000000004'

const mocks = vi.hoisted(() => ({
  permissions: [] as string[],
  campaigns: { resolved: [] as any[], campaignDays: {} as Record<string, number[]> },
  findProduct: vi.fn(),
  insert: vi.fn(),
  insertValues: vi.fn(),
  insertReturning: vi.fn(),
  update: vi.fn(),
}))

vi.mock('@storehub/db', async () => {
  const { pgTable, uuid, integer } = await import('drizzle-orm/pg-core')
  const products = pgTable('products', { id: uuid('id'), stock: integer('stock') })
  return {
    db: {
      query: { products: { findFirst: mocks.findProduct }, modifierOptions: { findMany: vi.fn().mockResolvedValue([]) } },
      insert: mocks.insert,
      update: mocks.update,
    },
    products, sales: {}, saleItems: {}, auditLog: {}, cashSessions: {},
  }
})

vi.mock('../middleware/auth.js', () => ({
  authenticate: async (request: any) => {
    request.user = { id: 'user-a', tenantId: 'tenant-a', email: 'user@a.test', permissions: mocks.permissions }
  },
}))

vi.mock('../lib/campaign-loader.js', () => ({
  loadActiveCampaigns: vi.fn(async () => mocks.campaigns),
}))

import { saleRoutes } from '../routes/sales.js'
import { resolveManualDiscount } from '../lib/sale-pricing.js'

describe('resolveManualDiscount', () => {
  it('sin permiso: rechaza cualquier descuento mayor a cero y no aplica nada', () => {
    expect(resolveManualDiscount({ requested: 5, maxAmount: 100, allowed: false })).toEqual({ amount: 0, requested: 5, outcome: 'denied' })
  })
  it('sin permiso pero sin descuento pedido: no es un rechazo', () => {
    expect(resolveManualDiscount({ requested: 0, maxAmount: 100, allowed: false }).outcome).toBe('none')
    expect(resolveManualDiscount({ requested: undefined, maxAmount: 100, allowed: false }).outcome).toBe('none')
    expect(resolveManualDiscount({ requested: 0.004, maxAmount: 100, allowed: false }).outcome).toBe('none')
  })
  it('con permiso: aplica lo pedido', () => {
    expect(resolveManualDiscount({ requested: 10, maxAmount: 100, allowed: true })).toEqual({ amount: 10, requested: 10, outcome: 'applied' })
  })
  it('con permiso: lo limita al máximo (el total nunca queda negativo)', () => {
    expect(resolveManualDiscount({ requested: 5000, maxAmount: 100, allowed: true })).toEqual({ amount: 100, requested: 5000, outcome: 'clamped' })
  })
  it('descuento igual al máximo: se aplica completo, no cuenta como recortado', () => {
    expect(resolveManualDiscount({ requested: 100, maxAmount: 100, allowed: true }).outcome).toBe('applied')
  })
  it('máximo cero o negativo: nunca aplica nada', () => {
    expect(resolveManualDiscount({ requested: 5, maxAmount: 0, allowed: true }).amount).toBe(0)
    expect(resolveManualDiscount({ requested: 5, maxAmount: -3, allowed: true }).amount).toBe(0)
    expect(resolveManualDiscount({ requested: 5, maxAmount: Number.NaN, allowed: true }).amount).toBe(0)
  })
  it('negativo, NaN, Infinity o texto: inválido, aun con permiso', () => {
    for (const requested of [-1, Number.NaN, Infinity, 'abc', {}]) {
      const r = resolveManualDiscount({ requested, maxAmount: 100, allowed: true })
      expect(r.outcome).toBe('invalid')
      expect(r.amount).toBe(0)
    }
  })
  it('centavos: redondea a 2 decimales y compara en enteros', () => {
    expect(resolveManualDiscount({ requested: 10.005, maxAmount: 100, allowed: true }).amount).toBe(10.01)
    // 0.1 + 0.2 en flotante es 0.30000000000000004: no debe pasarse del máximo
    expect(resolveManualDiscount({ requested: 0.1 + 0.2, maxAmount: 0.3, allowed: true })).toMatchObject({ amount: 0.3, outcome: 'applied' })
    expect(resolveManualDiscount({ requested: 33.33, maxAmount: 33.329999999, allowed: true }).amount).toBe(33.33)
  })
})

async function postSale(body: Record<string, unknown>, permissions: string[], items = [{ productId: PRODUCT_ID, quantity: 1, unitPrice: 100 }]) {
  mocks.permissions = permissions
  const app = Fastify()
  app.addHook('preHandler', async (request) => { request.tenant = { id: 'tenant-a', config: {} } as any })
  await app.register(saleRoutes)
  const response = await app.inject({
    method: 'POST', url: '/api/admin/sales',
    payload: { items, paymentMethod: 'cash', tip: 0, ...body },
  })
  await app.close()
  return response
}

const insertedRows = () => mocks.insertValues.mock.calls.map((c) => c[0])
const insertedSale = () => insertedRows()[0]
const audit = (eventType: string) => insertedRows().find((r) => r?.eventType === eventType)

describe('POST /api/admin/sales: descuento manual (SEC-024)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.campaigns = { resolved: [], campaignDays: {} }
    mocks.findProduct.mockResolvedValue({ id: PRODUCT_ID, tenantId: 'tenant-a', categoryId: 'c', name: 'Latte', price: '100.00', stock: 10 })
    mocks.insert.mockImplementation(() => ({ values: mocks.insertValues }))
    mocks.insertValues.mockImplementation(() => ({ returning: mocks.insertReturning }))
    mocks.insertReturning.mockResolvedValue([{ id: SALE_ID }])
    mocks.update.mockImplementation(() => ({ set: () => ({ where: vi.fn().mockResolvedValue(undefined) }) }))
  })

  it('cajero sin sales.discount: 403 con mensaje en español y no se escribe nada', async () => {
    const r = await postSale({ discount: 5000 }, ['sales.create'])
    expect(r.statusCode).toBe(403)
    expect(r.json().error).toMatch(/permiso para aplicar descuentos/)
    expect(mocks.insert).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('cajero sin permiso y descuento 0: la venta normal sigue funcionando y no deja auditoría de descuento', async () => {
    const r = await postSale({ discount: 0 }, ['sales.create'])
    expect(r.statusCode).toBe(201)
    expect(insertedSale()).toMatchObject({ total: '100', discount: '0' })
    expect(audit('manual_discount')).toBeUndefined()
  })

  it('cajero sin permiso que omite el campo: venta normal', async () => {
    const r = await postSale({}, ['sales.create'])
    expect(r.statusCode).toBe(201)
  })

  it('sales.override_price NO basta: el permiso es sales.discount', async () => {
    const r = await postSale({ discount: 5 }, ['sales.create', 'sales.override_price'])
    expect(r.statusCode).toBe(403)
  })

  it('con sales.discount: aplica el descuento y lo audita', async () => {
    const r = await postSale({ discount: 5 }, ['sales.create', 'sales.discount'])
    expect(r.statusCode).toBe(201)
    expect(insertedSale()).toMatchObject({ total: '95', discount: '5' })
    expect(audit('manual_discount')).toMatchObject({
      entityType: 'sale', entityId: SALE_ID, userId: 'user-a',
      payload: expect.objectContaining({ requested: 5, applied: 5, clamped: false, itemsTotal: 100, appliedBy: 'user-a' }),
    })
  })

  it('descuento de $5,000 sobre $100: se limita a $100, total $0 (nunca negativo) y la auditoría guarda lo pedido', async () => {
    const r = await postSale({ discount: 5000 }, ['sales.create', 'sales.discount'])
    expect(r.statusCode).toBe(201)
    expect(insertedSale()).toMatchObject({ total: '0', discount: '100' })
    expect(audit('manual_discount')!.payload).toMatchObject({ requested: 5000, applied: 100, clamped: true })
  })

  it('descuento igual al total: venta de $0', async () => {
    const r = await postSale({ discount: 100 }, ['sales.create', 'sales.discount'])
    expect(r.statusCode).toBe(201)
    expect(insertedSale()).toMatchObject({ total: '0', discount: '100' })
  })

  it('con propina: el tope no cuenta la propina (descuento no se come la propina)', async () => {
    const r = await postSale({ discount: 500, tip: 10 }, ['sales.create', 'sales.discount'])
    expect(r.statusCode).toBe(201)
    expect(insertedSale()).toMatchObject({ total: '10', discount: '100', tip: '10' })
  })

  it('con campaña activa: el tope se calcula después de la campaña', async () => {
    // 50 % sobre el producto de $100 -> la campaña descuenta $50; quedan $50 para el descuento manual
    mocks.campaigns = {
      resolved: [{ id: 'camp-1', name: 'Mitad', type: 'percentage', config: { percent: 50 }, priority: 1, eligibleProductIds: new Set([PRODUCT_ID]) }],
      campaignDays: { 'camp-1': [] },
    }
    const r = await postSale({ discount: 90 }, ['sales.create', 'sales.discount'])
    expect(r.statusCode).toBe(201)
    expect(insertedSale()).toMatchObject({ total: '0', discount: '100' }) // 50 campaña + 50 manual
    expect(audit('manual_discount')!.payload).toMatchObject({ requested: 90, applied: 50, clamped: true, campaignDiscount: 50 })
  })

  it('con campaña y descuento menor al tope: ambos se suman', async () => {
    mocks.campaigns = {
      resolved: [{ id: 'camp-1', name: 'Mitad', type: 'percentage', config: { percent: 50 }, priority: 1, eligibleProductIds: new Set([PRODUCT_ID]) }],
      campaignDays: { 'camp-1': [] },
    }
    const r = await postSale({ discount: 10 }, ['sales.create', 'sales.discount'])
    expect(r.statusCode).toBe(201)
    expect(insertedSale()).toMatchObject({ total: '40', discount: '60' })
  })

  it('centavos: $33.33 sobre 3 x $11.11 queda en $0 sin decimales sueltos', async () => {
    mocks.findProduct.mockResolvedValue({ id: PRODUCT_ID, tenantId: 'tenant-a', categoryId: 'c', name: 'Latte', price: '11.11', stock: 10 })
    const r = await postSale({ discount: 33.33 }, ['sales.create', 'sales.discount'], [{ productId: PRODUCT_ID, quantity: 3, unitPrice: 11.11 }])
    expect(r.statusCode).toBe(201)
    expect(insertedSale()).toMatchObject({ total: '0', discount: '33.33' })
  })

  it('descuento negativo: 400 aun con permiso (no sube el total)', async () => {
    const r = await postSale({ discount: -50 }, ['sales.create', 'sales.discount'])
    expect(r.statusCode).toBe(400)
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('descuento no numérico (texto o null): 400', async () => {
    for (const discount of ['10', null, 'NaN']) {
      const r = await postSale({ discount }, ['sales.create', 'sales.discount'])
      expect(r.statusCode).toBe(400)
    }
    expect(mocks.insert).not.toHaveBeenCalled()
  })
})
