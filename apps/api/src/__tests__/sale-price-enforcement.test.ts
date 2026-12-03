import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

const PRODUCT_ID = '00000000-0000-4000-8000-000000000001'
const CATEGORY_ID = '00000000-0000-4000-8000-000000000002'
const MODIFIER_ID = '00000000-0000-4000-8000-000000000003'
const SALE_ID = '00000000-0000-4000-8000-000000000004'

const mocks = vi.hoisted(() => ({
  permissions: [] as string[],
  findProduct: vi.fn(),
  findModifiers: vi.fn(),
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
      query: {
        products: { findFirst: mocks.findProduct },
        modifierOptions: { findMany: mocks.findModifiers },
      },
      insert: mocks.insert,
      update: mocks.update,
    },
    products,
    sales: {},
    saleItems: {},
    auditLog: {},
    cashSessions: {},
  }
})

vi.mock('../middleware/auth.js', () => ({
  authenticate: async (request: any) => {
    request.user = {
      id: 'user-a',
      tenantId: 'tenant-a',
      email: 'user@a.test',
      permissions: mocks.permissions,
    }
  },
}))

vi.mock('../lib/campaign-loader.js', () => ({
  loadActiveCampaigns: vi.fn().mockResolvedValue({ resolved: [], campaignDays: {} }),
}))

import { saleRoutes } from '../routes/sales.js'

async function postSale(item: Record<string, unknown>, permissions = ['sales.create']) {
  mocks.permissions = permissions
  const app = Fastify()
  app.addHook('preHandler', async (request) => {
    request.tenant = { id: 'tenant-a', config: {} } as any
  })
  await app.register(saleRoutes)
  const response = await app.inject({
    method: 'POST',
    url: '/api/admin/sales',
    payload: {
      items: [{ productId: PRODUCT_ID, quantity: 1, unitPrice: 50, ...item }],
      paymentMethod: 'cash',
      discount: 0,
      tip: 0,
    },
  })
  await app.close()
  return response
}

function insertedItem() {
  return mocks.insertValues.mock.calls[1][0][0]
}

function mockExtraOption(overrides: Record<string, unknown> = {}) {
  mocks.findModifiers.mockResolvedValue([{
    id: MODIFIER_ID,
    name: 'Extra shot',
    price: '10.00',
    active: true,
    group: {
      id: 'group-a',
      tenantId: 'tenant-a',
      active: true,
      productLinks: [{ productId: PRODUCT_ID }],
      categoryLinks: [],
    },
    ...overrides,
  }])
}

describe('POST /api/admin/sales — precios y modificadores del servidor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.permissions = ['sales.create']
    mocks.findProduct.mockResolvedValue({
      id: PRODUCT_ID,
      tenantId: 'tenant-a',
      categoryId: CATEGORY_ID,
      name: 'Latte',
      price: '50.00',
      stock: 10,
    })
    mocks.findModifiers.mockResolvedValue([])
    mocks.insert.mockImplementation(() => ({ values: mocks.insertValues }))
    mocks.insertValues.mockImplementation(() => ({ returning: mocks.insertReturning }))
    mocks.insertReturning.mockResolvedValue([{ id: SALE_ID }])
    mocks.update.mockImplementation(() => ({
      set: () => ({ where: vi.fn().mockResolvedValue(undefined) }),
    }))
  })

  it('acepta el precio normal sin permiso de override', async () => {
    const response = await postSale({})

    expect(response.statusCode).toBe(201)
    expect(insertedItem()).toMatchObject({ unitPrice: '50', originalPrice: '50', overrideReason: null, modifiers: [] })
  })

  it('rechaza un precio cambiado sin permiso aunque no tenga overrideReason', async () => {
    const response = await postSale({ unitPrice: 0.01 })

    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ error: 'El precio de «Latte» cambió. Quítalo del carrito y vuelve a agregarlo.' })
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('rechaza un precio cambiado con razón pero sin permiso', async () => {
    const response = await postSale({ unitPrice: 45, overrideReason: 'Descuento informal' })

    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ error: 'No tienes permiso para cambiar el precio de «Latte».' })
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('exige una razón no vacía aunque el usuario tenga permiso', async () => {
    const response = await postSale(
      { unitPrice: 45, overrideReason: '   ' },
      ['sales.create', 'sales.override_price'],
    )

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: 'Escribe el motivo del cambio de precio de «Latte».' })
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('permite y audita un override con permiso y razón', async () => {
    const response = await postSale(
      { unitPrice: 45, overrideReason: 'Autorizado por gerencia' },
      ['sales.create', 'sales.override_price'],
    )

    expect(response.statusCode).toBe(201)
    expect(insertedItem()).toMatchObject({ unitPrice: '45', originalPrice: '50', overrideReason: 'Autorizado por gerencia' })
    expect(mocks.insertValues).toHaveBeenCalledTimes(3)
  })

  it('calcula y guarda los modificadores desde la base, no desde el navegador', async () => {
    mockExtraOption()

    const response = await postSale({
      unitPrice: 60,
      modifiers: [{ id: MODIFIER_ID, name: 'Fake free extra', price: 0.01 }],
    })

    expect(response.statusCode).toBe(201)
    expect(insertedItem()).toMatchObject({
      unitPrice: '60',
      originalPrice: '50',
      overrideReason: null,
      modifiers: [{ id: MODIFIER_ID, name: 'Extra shot', price: 10, quantity: 1 }],
    })
  })

  it('exige override cuando unitPrice no incluye el modificador calculado en el servidor', async () => {
    mockExtraOption()

    const response = await postSale({ unitPrice: 50, modifiers: [{ id: MODIFIER_ID, name: 'Extra shot', price: 10 }] })

    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ error: 'El precio de «Latte» cambió. Quítalo del carrito y vuelve a agregarlo.' })
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('rechaza modificadores de otro tenant o no asociados al producto', async () => {
    mockExtraOption({ group: { tenantId: 'tenant-b', active: true, productLinks: [{ productId: PRODUCT_ID }], categoryLinks: [] } })

    const response = await postSale({ unitPrice: 60, modifiers: [{ id: MODIFIER_ID, name: 'Extra shot', price: 10 }] })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: 'El extra «Extra shot» ya no está disponible para «Latte». Quítalo y vuelve a agregarlo.' })
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('cobra el mismo extra dos veces cuando viene con quantity', async () => {
    mockExtraOption()

    const response = await postSale({
      unitPrice: 70,
      modifiers: [{ id: MODIFIER_ID, name: 'Extra shot', price: 10, quantity: 2 }],
    })

    expect(response.statusCode).toBe(201)
    expect(insertedItem()).toMatchObject({
      unitPrice: '70',
      originalPrice: '50',
      overrideReason: null,
      modifiers: [{ id: MODIFIER_ID, name: 'Extra shot', price: 10, quantity: 2 }],
    })
  })

  it('fusiona entradas repetidas del mismo extra en una sola con la cantidad sumada', async () => {
    mockExtraOption()
    const modifier = { id: MODIFIER_ID, name: 'Extra shot', price: 10 }

    const response = await postSale({ unitPrice: 70, modifiers: [modifier, modifier] })

    expect(response.statusCode).toBe(201)
    expect(insertedItem()).toMatchObject({
      unitPrice: '70',
      modifiers: [{ id: MODIFIER_ID, name: 'Extra shot', price: 10, quantity: 2 }],
    })
  })

  it('sigue exigiendo permiso y razón cuando el precio no coincide con el extra duplicado', async () => {
    mockExtraOption()

    const noReason = await postSale({ unitPrice: 65, modifiers: [{ id: MODIFIER_ID, name: 'Extra shot', price: 10, quantity: 2 }] })
    expect(noReason.statusCode).toBe(403)
    expect(noReason.json()).toEqual({ error: 'El precio de «Latte» cambió. Quítalo del carrito y vuelve a agregarlo.' })

    const withReasonNoPermission = await postSale({
      unitPrice: 65,
      overrideReason: 'Promo verbal',
      modifiers: [{ id: MODIFIER_ID, name: 'Extra shot', price: 10, quantity: 2 }],
    })
    expect(withReasonNoPermission.statusCode).toBe(403)
    expect(withReasonNoPermission.json()).toEqual({ error: 'No tienes permiso para cambiar el precio de «Latte».' })

    const allowed = await postSale(
      { unitPrice: 65, overrideReason: 'Promo autorizada', modifiers: [{ id: MODIFIER_ID, name: 'Extra shot', price: 10, quantity: 2 }] },
      ['sales.create', 'sales.override_price'],
    )
    expect(allowed.statusCode).toBe(201)
    expect(insertedItem()).toMatchObject({ unitPrice: '65', overrideReason: 'Promo autorizada' })
  })

  it.each([0, -1, 11, 1.5])('rechaza cantidad %s en un extra', async (quantity) => {
    mockExtraOption()

    const response = await postSale({
      unitPrice: 60,
      modifiers: [{ id: MODIFIER_ID, name: 'Extra shot', price: 10, quantity }],
    })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: 'Cantidad no válida para el extra «Extra shot».' })
    expect(mocks.findModifiers).not.toHaveBeenCalled()
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('rechaza cuando las entradas repetidas suman más del límite', async () => {
    mockExtraOption()
    const modifier = { id: MODIFIER_ID, name: 'Extra shot', price: 10, quantity: 6 }

    const response = await postSale({ unitPrice: 170, modifiers: [modifier, modifier] })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: 'Cantidad no válida para el extra «Extra shot».' })
    expect(mocks.insert).not.toHaveBeenCalled()
  })

  it('rechaza el payload inválido con un mensaje genérico en español', async () => {
    const response = await postSale({ unitPrice: -5 })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: 'Revisa los datos de la venta.' })
    expect(mocks.insert).not.toHaveBeenCalled()
  })
})
