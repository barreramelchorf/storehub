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
import { resolveManualDiscount, discountLimitFor, manualDiscountOverLimitMessage } from '../lib/sale-pricing.js'
import { maxDiscountCents } from '@storehub/schemas'

describe('maxDiscountCents (límite por porcentaje, enteros y hacia abajo)', () => {
  it('100 % deja todo, 0 % no deja nada', () => {
    expect(maxDiscountCents(12345, 100)).toBe(12345)
    expect(maxDiscountCents(12345, 0)).toBe(0)
  })
  it('redondea hacia abajo al centavo: 20 % de $33.33 = $6.66 (666.6 centavos)', () => {
    expect(maxDiscountCents(3333, 20)).toBe(666)
    expect(maxDiscountCents(3333, 50)).toBe(1666)
    expect(maxDiscountCents(1, 50)).toBe(0)
    expect(maxDiscountCents(99, 33)).toBe(32)
  })
  it('exacto cuando la división es exacta (sin ruido de flotantes)', () => {
    expect(maxDiscountCents(10000, 20)).toBe(2000)
    expect(maxDiscountCents(29, 100)).toBe(29)
    expect(maxDiscountCents(1_000_000_000, 7)).toBe(70_000_000)
  })
  it('base negativa o inválida: 0; porcentaje inválido: se trata como 100 (no puede salir de un guardado validado)', () => {
    expect(maxDiscountCents(-5, 20)).toBe(0)
    expect(maxDiscountCents(Number.NaN, 20)).toBe(0)
    expect(maxDiscountCents(1000, 150)).toBe(1000)
    expect(maxDiscountCents(1000, 2.5)).toBe(1000)
    expect(maxDiscountCents(1000, Number.NaN)).toBe(1000)
  })
})

describe('resolveManualDiscount con límite por porcentaje', () => {
  const r = (requested: number, maxAmount: number, maxPercent: number | null, overLimit?: 'refuse' | 'clamp') =>
    resolveManualDiscount({ requested, maxAmount, allowed: true, maxPercent, overLimit })
  it('sin límite (null o no enviado): igual que antes', () => {
    expect(r(50, 100, null)).toMatchObject({ amount: 50, outcome: 'applied', limitPercent: null, limitAmount: null, percent: 50 })
    expect(resolveManualDiscount({ requested: 50, maxAmount: 100, allowed: true }).outcome).toBe('applied')
  })
  it('límite 100: no cambia nada, ni siquiera pedir más que el total (se recorta por el total, no por el límite)', () => {
    expect(r(100, 100, 100, 'refuse')).toMatchObject({ amount: 100, outcome: 'applied' })
    expect(r(5000, 100, 100, 'refuse')).toMatchObject({ amount: 100, outcome: 'clamped', clampedBy: 'total' })
  })
  it('límite 20 %: 20 % pasa y 21 % se rechaza en el mostrador', () => {
    expect(r(20, 100, 20, 'refuse')).toMatchObject({ amount: 20, outcome: 'applied', percent: 20, limitPercent: 20, limitAmount: 20 })
    expect(r(21, 100, 20, 'refuse')).toMatchObject({ amount: 0, outcome: 'over_limit', limitPercent: 20, limitAmount: 20 })
    expect(r(20.01, 100, 20, 'refuse').outcome).toBe('over_limit')
  })
  it('un descuento mayor al total también es rechazado con límite (no se recorta en silencio)', () => {
    expect(r(5000, 100, 20, 'refuse').outcome).toBe('over_limit')
  })
  it('en Point (clamp) se recorta al límite y se marca clampedBy limit', () => {
    expect(r(50, 100, 20, 'clamp')).toMatchObject({ amount: 20, outcome: 'clamped', clampedBy: 'limit', percent: 20, requested: 50 })
    expect(r(50, 100, 20)).toMatchObject({ amount: 20, outcome: 'clamped', clampedBy: 'limit' })
  })
  it('redondeo hacia abajo: 20 % de $33.33 deja $6.66, y $6.67 se rechaza', () => {
    expect(r(6.66, 33.33, 20, 'refuse')).toMatchObject({ amount: 6.66, outcome: 'applied', limitAmount: 6.66 })
    expect(r(6.67, 33.33, 20, 'refuse').outcome).toBe('over_limit')
    expect(r(10, 33.33, 20, 'clamp').amount).toBe(6.66)
  })
  it('el porcentaje aplicado queda con dos decimales sobre la misma base', () => {
    expect(r(6.66, 33.33, 20).percent).toBe(19.98)
    expect(r(1, 3, 100).percent).toBe(33.33)
  })
  it('límite 0 %: cualquier descuento se rechaza (mostrador) o se anula (Point)', () => {
    expect(r(0.01, 100, 0, 'refuse').outcome).toBe('over_limit')
    expect(r(5, 100, 0, 'clamp')).toMatchObject({ amount: 0, outcome: 'clamped', clampedBy: 'limit' })
    expect(r(0, 100, 0, 'refuse').outcome).toBe('none')
  })
  it('base cero (todo cubierto por ofertas o premios): con 100 % se recorta por el total, con límite menor se rechaza', () => {
    expect(r(5, 0, 100, 'refuse')).toMatchObject({ amount: 0, outcome: 'clamped', clampedBy: 'total', percent: 0 })
    expect(r(5, 0, 20, 'clamp')).toMatchObject({ amount: 0, outcome: 'clamped' })
  })
  it('sin permiso sigue ganando el rechazo por permiso; inválido sigue inválido', () => {
    expect(resolveManualDiscount({ requested: 5, maxAmount: 100, allowed: false, maxPercent: 20, overLimit: 'refuse' }).outcome).toBe('denied')
    expect(r(-1, 100, 20, 'refuse').outcome).toBe('invalid')
  })
  it('mensajes en español para el cajero', () => {
    expect(manualDiscountOverLimitMessage(20, 6.66)).toBe('Puedes dar hasta 20 % de descuento en esta venta ($6.66). Pídele a un encargado un descuento mayor.')
    expect(manualDiscountOverLimitMessage(0, 0)).toBe('En esta tienda los cajeros no pueden dar descuentos. Pídele a un encargado que lo haga.')
  })
})

describe('discountLimitFor (a quién aplica el límite)', () => {
  it('administrador y gerente (sales.override_price) no tienen límite de porcentaje', () => {
    expect(discountLimitFor({ cashierDiscountMaxPercent: 10 }, ['sales.create', 'sales.discount', 'sales.override_price'])).toBeNull()
  })
  it('el cajero toma el ajuste de la tienda; sin ajuste son 100', () => {
    expect(discountLimitFor({ cashierDiscountMaxPercent: 20 }, ['sales.create', 'sales.discount'])).toBe(20)
    expect(discountLimitFor({ cashierDiscountMaxPercent: 0 }, ['sales.create', 'sales.discount'])).toBe(0)
    expect(discountLimitFor({}, ['sales.discount'])).toBe(100)
    expect(discountLimitFor(null, ['sales.discount'])).toBe(100)
    expect(discountLimitFor(undefined, ['sales.discount'])).toBe(100)
  })
  it('un valor guardado que no es entero de 0 a 100 cuenta como 100 (no cierra ni abre nada raro)', () => {
    for (const v of [-1, 101, 2.5, '20', null, Number.NaN]) expect(discountLimitFor({ cashierDiscountMaxPercent: v }, ['sales.discount'])).toBe(100)
  })
})

describe('resolveManualDiscount', () => {
  it('sin permiso: rechaza cualquier descuento mayor a cero y no aplica nada', () => {
    expect(resolveManualDiscount({ requested: 5, maxAmount: 100, allowed: false })).toMatchObject({ amount: 0, requested: 5, outcome: 'denied' })
  })
  it('sin permiso pero sin descuento pedido: no es un rechazo', () => {
    expect(resolveManualDiscount({ requested: 0, maxAmount: 100, allowed: false }).outcome).toBe('none')
    expect(resolveManualDiscount({ requested: undefined, maxAmount: 100, allowed: false }).outcome).toBe('none')
    expect(resolveManualDiscount({ requested: 0.004, maxAmount: 100, allowed: false }).outcome).toBe('none')
  })
  it('con permiso: aplica lo pedido', () => {
    expect(resolveManualDiscount({ requested: 10, maxAmount: 100, allowed: true })).toMatchObject({ amount: 10, requested: 10, outcome: 'applied', clampedBy: null, limitPercent: null })
  })
  it('con permiso: lo limita al máximo (el total nunca queda negativo)', () => {
    expect(resolveManualDiscount({ requested: 5000, maxAmount: 100, allowed: true })).toMatchObject({ amount: 100, requested: 5000, outcome: 'clamped', clampedBy: 'total' })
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

async function postSale(body: Record<string, unknown>, permissions: string[], items = [{ productId: PRODUCT_ID, quantity: 1, unitPrice: 100 }], tenantConfig: Record<string, unknown> = {}) {
  mocks.permissions = permissions
  const app = Fastify()
  app.addHook('preHandler', async (request) => { request.tenant = { id: 'tenant-a', config: tenantConfig } as any })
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

describe('POST /api/admin/sales: límite de descuento del cajero', () => {
  const ITEM = [{ productId: PRODUCT_ID, quantity: 1, unitPrice: 100 }]
  const cashier = ['sales.create', 'sales.discount']
  const manager = ['sales.create', 'sales.discount', 'sales.override_price']
  const at = (percent: number) => ({ cashierDiscountMaxPercent: percent })
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.campaigns = { resolved: [], campaignDays: {} }
    mocks.findProduct.mockResolvedValue({ id: PRODUCT_ID, tenantId: 'tenant-a', categoryId: 'c', name: 'Latte', price: '100.00', stock: 10 })
    mocks.insert.mockImplementation(() => ({ values: mocks.insertValues }))
    mocks.insertValues.mockImplementation(() => ({ returning: mocks.insertReturning }))
    mocks.insertReturning.mockResolvedValue([{ id: SALE_ID }])
    mocks.update.mockImplementation(() => ({ set: () => ({ where: vi.fn().mockResolvedValue(undefined) }) }))
  })

  it('sin ajuste (tiendas existentes): el cajero descuenta como hoy, incluso 100 %', async () => {
    const r = await postSale({ discount: 100 }, cashier, ITEM, {})
    expect(r.statusCode).toBe(201)
    expect(audit('manual_discount')!.payload).toMatchObject({ applied: 100, percent: 100, limitPercent: 100, clamped: false })
  })

  it('con 20 %: 20 % pasa, 21 % da 403 con el mensaje claro y no se escribe nada', async () => {
    const ok = await postSale({ discount: 20 }, cashier, ITEM, at(20))
    expect(ok.statusCode).toBe(201)
    expect(insertedSale()).toMatchObject({ total: '80', discount: '20' })
    expect(audit('manual_discount')!.payload).toMatchObject({ requested: 20, applied: 20, percent: 20, limitPercent: 20, limitAmount: 20, clamped: false, clampedBy: null, appliedBy: 'user-a' })

    vi.clearAllMocks()
    const bad = await postSale({ discount: 21 }, cashier, ITEM, at(20))
    expect(bad.statusCode).toBe(403)
    expect(bad.json().error).toBe('Puedes dar hasta 20 % de descuento en esta venta ($20.00). Pídele a un encargado un descuento mayor.')
    expect(mocks.insert).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('un descuento mayor al total también se rechaza con límite (no se recorta en silencio)', async () => {
    expect((await postSale({ discount: 5000 }, cashier, ITEM, at(20))).statusCode).toBe(403)
  })

  it('con 0 %: el cajero no puede descontar, pero vender sin descuento sigue igual', async () => {
    const r = await postSale({ discount: 1 }, cashier, ITEM, at(0))
    expect(r.statusCode).toBe(403)
    expect(r.json().error).toBe('En esta tienda los cajeros no pueden dar descuentos. Pídele a un encargado que lo haga.')
    expect((await postSale({}, cashier, ITEM, at(0))).statusCode).toBe(201)
    expect((await postSale({ discount: 0 }, cashier, ITEM, at(0))).statusCode).toBe(201)
  })

  it('administrador y gerente (sales.override_price) no tienen límite de porcentaje, solo el total', async () => {
    const r = await postSale({ discount: 90 }, manager, ITEM, at(10))
    expect(r.statusCode).toBe(201)
    expect(insertedSale()).toMatchObject({ total: '10', discount: '90' })
    expect(audit('manual_discount')!.payload).toMatchObject({ percent: 90, limitPercent: null, limitAmount: null })
    vi.clearAllMocks()
    const over = await postSale({ discount: 5000 }, manager, ITEM, at(10))
    expect(over.statusCode).toBe(201)
    expect(insertedSale()).toMatchObject({ total: '0', discount: '100' })
  })

  it('el porcentaje se calcula sobre el total después de campañas', async () => {
    mocks.campaigns = {
      resolved: [{ id: 'camp-1', name: 'Mitad', type: 'percentage', config: { percent: 50 }, priority: 1, eligibleProductIds: new Set([PRODUCT_ID]) }],
      campaignDays: { 'camp-1': [] },
    }
    // $100 con 50 % de oferta: la base es $50, así que 20 % son $10
    expect((await postSale({ discount: 10 }, cashier, ITEM, at(20))).statusCode).toBe(201)
    expect((await postSale({ discount: 10.01 }, cashier, ITEM, at(20))).statusCode).toBe(403)
  })

  it('redondea hacia abajo al centavo: 20 % de $33.33 son $6.66', async () => {
    const item = [{ productId: PRODUCT_ID, quantity: 1, unitPrice: 33.33 }]
    mocks.findProduct.mockResolvedValue({ id: PRODUCT_ID, tenantId: 'tenant-a', categoryId: 'c', name: 'Latte', price: '33.33', stock: 10 })
    expect((await postSale({ discount: 6.66 }, cashier, item, at(20))).statusCode).toBe(201)
    expect((await postSale({ discount: 6.67 }, cashier, item, at(20))).statusCode).toBe(403)
  })

  it('un ajuste guardado inválido no cierra ni abre nada raro: cuenta como 100', async () => {
    expect((await postSale({ discount: 50 }, cashier, ITEM, { cashierDiscountMaxPercent: 'x' })).statusCode).toBe(201)
  })
})
