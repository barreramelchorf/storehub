import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { call, settleUsers } from './helpers'

// Cashier discount limit (owner decision 2026-12-20). Cashiers MUST be able to discount during a live sale; the store
// sets the biggest percentage they may give (Configuración, `cashierDiscountMaxPercent`, 0..100, absent = 100).
// Administrador and gerente (sales.override_price) have no percentage limit, only the total of the sale.
//  - Counter sale (POST /api/admin/sales): above the limit is refused with 403 and a plain Spanish message.
//  - Point (register-sale, order already paid): never refused; clamped to the limit and audited.
// One store of its own, so the limit changes here never reach the other suites' shared stores.

const PLATFORM_KEY = process.env.E2E_PLATFORM_KEY ?? 'dev-platform-key-not-a-secret'
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PASSWORD = 'E2e-Test-Pass1!'
const sql = postgres(DATABASE_URL, { max: 1 })
const platform = (method: string, path: string, body?: unknown) => call(method, path, { headers: { 'x-platform-key': PLATFORM_KEY }, body })

const slug = `e2e-dlim-${Date.now().toString(36)}`
let tenantId = ''
let adminToken = ''
let cashierToken = ''
let managerToken = ''
let productId = '' // $100.00
let oddProductId = '' // $33.33
const admin = { get: (p: string) => call('GET', p, { slug, token: adminToken }), put: (p: string, b: unknown) => call('PUT', p, { slug, token: adminToken, body: b }) }
const setLimit = (percent: unknown) => admin.put('/api/admin/settings', { config: { cashierDiscountMaxPercent: percent } })
const sell = (token: string, body: Record<string, unknown>, item = productId, unitPrice = 100) =>
  call('POST', '/api/admin/sales', { slug, token, body: { paymentMethod: 'cash', items: [{ productId: item, quantity: 1, unitPrice }], ...body } })
const stockOf = async (id: string) => Number((await sql`select stock from products where id = ${id}`)[0].stock)
const salesCount = async () => Number((await sql`select count(*)::int as n from sales where tenant_id = ${tenantId}`)[0].n)
const auditOf = async (saleId: string, eventType = 'manual_discount') => {
  const r = await admin.get(`/api/admin/audit?eventType=${eventType}&limit=200`)
  expect(r.status).toBe(200)
  return (r.body as any[]).filter((e) => e.entityId === saleId)
}
async function newUser(roleName: string, tag: string) {
  const roles = (await admin.get('/api/admin/roles')).body as any[]
  const email = `${tag}@${slug}.invalid`
  const created = await call('POST', '/api/admin/users', { slug, token: adminToken, body: { email, password: PASSWORD, roleId: roles.find((r) => r.name === roleName).id } })
  expect(created.status).toBe(201)
  await settleUsers({ email })
  const login = await call('POST', '/api/auth/login', { slug, body: { email, password: PASSWORD } })
  expect(login.status).toBe(200)
  return login.body.accessToken as string
}
/** The terminal charges `paid` (mock), then the POS registers the sale as `token`'s user with the discount it typed. */
async function pointSale(token: string, paid: number, body: Record<string, unknown>) {
  const charge = await call('POST', '/api/admin/point/charge', { slug, token, body: { amount: paid } })
  expect(charge.status).toBe(200)
  const orderId = charge.body.orderId as string
  expect((await call('POST', `/api/admin/point/mock-resolve/${orderId}`, { slug, token, body: { outcome: 'paid' } })).status).toBe(200)
  return call('POST', '/api/admin/point/register-sale', {
    slug, token, body: { orderId, items: [{ productId, name: 'Producto', quantity: 1, price: 100 }], total: paid, ...body },
  })
}

beforeAll(async () => {
  const adminEmail = `admin@${slug}.invalid`
  const created = await platform('POST', '/api/platform/tenants', { name: 'E2E Descuento cajero', slug, adminEmail, adminPassword: PASSWORD, products: ['pos'] })
  expect(created.status).toBe(201)
  tenantId = created.body.tenant.id
  await settleUsers({ tenantId })
  const login = await call('POST', '/api/auth/login', { slug, body: { email: adminEmail, password: PASSWORD } })
  expect(login.status).toBe(200)
  adminToken = login.body.accessToken
  const cat = await call('POST', '/api/admin/categories', { slug, token: adminToken, body: { name: 'Bebidas' } })
  const p1 = await call('POST', '/api/admin/products', { slug, token: adminToken, body: { categoryId: cat.body.id, name: 'Latte', price: 100, stock: 1000 } })
  const p2 = await call('POST', '/api/admin/products', { slug, token: adminToken, body: { categoryId: cat.body.id, name: 'Rara', price: 33.33, stock: 1000 } })
  expect(p1.status).toBe(201); expect(p2.status).toBe(201)
  productId = p1.body.id; oddProductId = p2.body.id
  cashierToken = await newUser('cajero', 'cajero')
  managerToken = await newUser('gerente', 'gerente')
})

afterAll(async () => {
  await sql`delete from sales where tenant_id = ${tenantId}`
  await sql`delete from tenants where id = ${tenantId}`
  await sql.end()
})

describe('valor inicial: nada cambia al desplegar', () => {
  it('una tienda nueva trae sales.discount en cajero y cajero_almacenista (y el ajuste sin fijar equivale a 100 %)', async () => {
    const roles = (await admin.get('/api/admin/roles')).body as any[]
    for (const name of ['cajero', 'cajero_almacenista']) expect(roles.find((r) => r.name === name).permissions, name).toContain('sales.discount')
    expect(roles.find((r) => r.name === 'almacenista').permissions).not.toContain('sales.discount') // does not sell
    const settings = await admin.get('/api/admin/settings')
    expect(settings.body.config.cashierDiscountMaxPercent).toBeUndefined()
  })

  it('el cajero descuenta como hoy, hasta el 100 %, y la auditoría guarda quién, venta, monto, porcentaje, tope y recorte', async () => {
    const r = await sell(cashierToken, { discount: 100 })
    expect(r.status).toBe(201)
    expect([Number(r.body.total), Number(r.body.discount)]).toEqual([0, 100])
    const [event] = await auditOf(r.body.id)
    expect(event.payload).toMatchObject({ requested: 100, applied: 100, percent: 100, limitPercent: 100, limitAmount: 100, clamped: false, clampedBy: null })
    expect(event.payload.appliedBy).toBe(event.userId)
  })
})

describe('Configuración: el ajuste se valida', () => {
  it('rechaza -1, 101, 2.5, texto, vacío y nulo con un mensaje claro, y no guarda nada', async () => {
    for (const bad of [-1, 101, 2.5, 'x', '20', '', null, true, [], {}]) {
      const r = await setLimit(bad)
      expect(r.status, JSON.stringify(bad)).toBe(400)
      expect(r.body.error).toBe('El descuento máximo del cajero debe ser un número entero de 0 a 100.')
    }
    expect((await admin.get('/api/admin/settings')).body.config.cashierDiscountMaxPercent).toBeUndefined()
  })

  it('un cajero no puede cambiarlo (settings.manage)', async () => {
    const r = await call('PUT', '/api/admin/settings', { slug, token: cashierToken, body: { config: { cashierDiscountMaxPercent: 100 } } })
    expect(r.status).toBe(403)
  })

  it('guarda 20, lo devuelve a Configuración, y no sale en la información pública de la tienda', async () => {
    const r = await setLimit(20)
    expect(r.status).toBe(200)
    expect(r.body.config.cashierDiscountMaxPercent).toBe(20)
    expect((await admin.get('/api/admin/settings')).body.config.cashierDiscountMaxPercent).toBe(20)
    const pub = await call('GET', '/api/public/info', { slug })
    expect(pub.status).toBe(200)
    expect(JSON.stringify(pub.body)).not.toContain('cashierDiscountMaxPercent')
    const pubAuth = await call('GET', '/api/public/info', { slug, token: cashierToken })
    expect(JSON.stringify(pubAuth.body)).not.toContain('cashierDiscountMaxPercent')
  })

  it('guardar otra sección sin mandar el ajuste (página vieja) no lo borra', async () => {
    const r = await admin.put('/api/admin/settings', { config: { meta: { title: 'E2E' } } })
    expect(r.status).toBe(200)
    expect(r.body.config.cashierDiscountMaxPercent).toBe(20)
  })

  it('el POS lo lee de una ruta autenticada: cajero con tope 20, administrador sin tope', async () => {
    const c = await call('GET', '/api/admin/profile', { slug, token: cashierToken })
    expect(c.body.discount).toEqual({ allowed: true, limitPercent: 20 })
    const a = await call('GET', '/api/admin/profile', { slug, token: adminToken })
    expect(a.body.discount).toEqual({ allowed: true, limitPercent: null })
  })
})

describe('venta en el mostrador con tope de 20 %', () => {
  it('20 % pasa; 21 % da 403 en español y no queda venta ni baja el stock', async () => {
    const ok = await sell(cashierToken, { discount: 20 })
    expect(ok.status).toBe(201)
    expect([Number(ok.body.total), Number(ok.body.discount)]).toEqual([80, 20])
    const [event] = await auditOf(ok.body.id)
    expect(event.payload).toMatchObject({ applied: 20, percent: 20, limitPercent: 20, limitAmount: 20, clamped: false })

    const stock = await stockOf(productId); const count = await salesCount()
    const bad = await sell(cashierToken, { discount: 21 })
    expect(bad.status).toBe(403)
    expect(bad.body.error).toBe('Puedes dar hasta 20 % de descuento en esta venta ($20.00). Pídele a un encargado un descuento mayor.')
    expect(await stockOf(productId)).toBe(stock)
    expect(await salesCount()).toBe(count)
  })

  it('un descuento de $5,000 sobre $100 también se rechaza (no se recorta en silencio)', async () => {
    expect((await sell(cashierToken, { discount: 5000 })).status).toBe(403)
  })

  it('redondeo hacia abajo: 20 % de $33.33 son $6.66; $6.67 se rechaza', async () => {
    expect((await sell(cashierToken, { discount: 6.66 }, oddProductId, 33.33)).status).toBe(201)
    expect((await sell(cashierToken, { discount: 6.67 }, oddProductId, 33.33)).status).toBe(403)
  })

  it('el cajero sigue vendiendo normal, sin descuento o con descuento 0', async () => {
    expect((await sell(cashierToken, {})).status).toBe(201)
    expect((await sell(cashierToken, { discount: 0 })).status).toBe(201)
  })

  it('administrador y gerente no tienen tope de porcentaje: 90 % pasa; arriba del total se recorta al total', async () => {
    for (const token of [adminToken, managerToken]) {
      const r = await sell(token, { discount: 90 })
      expect(r.status).toBe(201)
      expect([Number(r.body.total), Number(r.body.discount)]).toEqual([10, 90])
      expect((await auditOf(r.body.id))[0].payload).toMatchObject({ applied: 90, percent: 90, limitPercent: null, limitAmount: null })
      const over = await sell(token, { discount: 5000 })
      expect(over.status).toBe(201)
      expect([Number(over.body.total), Number(over.body.discount)]).toEqual([0, 100])
      expect((await auditOf(over.body.id))[0].payload).toMatchObject({ requested: 5000, applied: 100, clamped: true, clampedBy: 'total' })
    }
  })

  it('el cambio del ajuste vale al instante, sin que el cajero vuelva a entrar', async () => {
    expect((await setLimit(50)).status).toBe(200)
    expect((await sell(cashierToken, { discount: 40 })).status).toBe(201)
    expect((await sell(cashierToken, { discount: 51 })).status).toBe(403)
    expect((await setLimit(20)).status).toBe(200)
    expect((await sell(cashierToken, { discount: 40 })).status).toBe(403)
  })

  it('con 0 % el cajero no puede descontar pero sí vender', async () => {
    expect((await setLimit(0)).status).toBe(200)
    const r = await sell(cashierToken, { discount: 1 })
    expect(r.status).toBe(403)
    expect(r.body.error).toBe('En esta tienda los cajeros no pueden dar descuentos. Pídele a un encargado que lo haga.')
    expect((await sell(cashierToken, {})).status).toBe(201)
    expect((await setLimit(20)).status).toBe(200)
  })
})

describe('Point con tope de 20 %: la orden ya está pagada, nunca se rechaza', () => {
  it('50 % se recorta a 20 %: la venta se registra y la auditoría dice quién, cuánto, porcentaje, tope y recorte', async () => {
    const r = await pointSale(cashierToken, 50, { discount: 50 })
    expect(r.status).toBe(200)
    const sale = (await admin.get(`/api/admin/sales/${r.body.saleId}`)).body
    expect([Number(sale.total), Number(sale.discount), Number(sale.tip)]).toEqual([80, 20, 0])
    const [event] = await auditOf(r.body.saleId)
    expect(event.payload).toMatchObject({ requested: 50, applied: 20, percent: 20, limitPercent: 20, limitAmount: 20, clamped: true, clampedBy: 'limit' })
    expect(event.payload.appliedBy).toBe(event.userId)
    // What the terminal charged was less than the sale is worth: the shortfall is audited like every other Point shortfall.
    expect((await auditOf(r.body.saleId, 'point_underpaid'))[0].payload).toMatchObject({ paid: 50, shortfall: 30, causes: ['discount_over_cashier_limit'] })
  })

  it('20 % cobrado en la terminal: se registra completo y sin faltante', async () => {
    const r = await pointSale(cashierToken, 80, { discount: 20 })
    expect(r.status).toBe(200)
    const sale = (await admin.get(`/api/admin/sales/${r.body.saleId}`)).body
    expect([Number(sale.total), Number(sale.discount)]).toEqual([80, 20])
    expect((await auditOf(r.body.saleId))[0].payload).toMatchObject({ applied: 20, clamped: false })
    expect(await auditOf(r.body.saleId, 'point_underpaid')).toHaveLength(0)
  })

  it('administrador: 50 % se respeta tal cual (sin tope de porcentaje)', async () => {
    const r = await pointSale(adminToken, 50, { discount: 50 })
    expect(r.status).toBe(200)
    const sale = (await admin.get(`/api/admin/sales/${r.body.saleId}`)).body
    expect([Number(sale.total), Number(sale.discount)]).toEqual([50, 50])
    expect((await auditOf(r.body.saleId))[0].payload).toMatchObject({ applied: 50, percent: 50, limitPercent: null, clamped: false })
  })

  it('con 0 %: el descuento se anula, la venta se registra y queda la fila que explica por qué', async () => {
    expect((await setLimit(0)).status).toBe(200)
    const r = await pointSale(cashierToken, 90, { discount: 10 })
    expect(r.status).toBe(200)
    const sale = (await admin.get(`/api/admin/sales/${r.body.saleId}`)).body
    expect([Number(sale.total), Number(sale.discount)]).toEqual([100, 0])
    expect(await auditOf(r.body.saleId)).toHaveLength(0)
    expect((await auditOf(r.body.saleId, 'point_discount_ignored'))[0].payload).toMatchObject({ requested: 10, applied: 0, reason: 'over_cashier_limit', limitPercent: 0 })
    expect((await setLimit(20)).status).toBe(200)
  })
})

describe('migración 0052: los roles que venden reciben sales.discount', () => {
  const file = fileURLToPath(new URL('../../../packages/db/migrations/0052_cashier_discount_permission.sql', import.meta.url))
  const migration = readFileSync(file, 'utf8')
  const permsOf = async (name: string) => (await sql`select permissions from roles where tenant_id = ${tenantId} and name = ${name}`)[0].permissions as string[]

  it('agrega el permiso a todo rol con sales.create, no toca a los que no venden, y correrla otra vez no cambia nada', async () => {
    await sql`insert into roles (tenant_id, name, permissions) values
      (${tenantId}, 'mig-vende', ${sql.json(['sales.create', 'loyalty.scan'])}),
      (${tenantId}, 'mig-ya-tiene', ${sql.json(['sales.create', 'sales.discount'])}),
      (${tenantId}, 'mig-no-vende', ${sql.json(['inventory.view', 'inventory.restock'])}),
      (${tenantId}, 'mig-solo-descuento', ${sql.json(['sales.discount'])})`
    await sql`update roles set permissions = ${sql.json(['sales.create', 'sales.delete', 'loyalty.scan'])} where tenant_id = ${tenantId} and name = 'cajero'`
    await sql.unsafe(migration)
    expect(await permsOf('mig-vende')).toEqual(['sales.create', 'loyalty.scan', 'sales.discount'])
    expect(await permsOf('mig-ya-tiene')).toEqual(['sales.create', 'sales.discount']) // not duplicated
    expect(await permsOf('mig-no-vende')).toEqual(['inventory.view', 'inventory.restock'])
    expect(await permsOf('mig-solo-descuento')).toEqual(['sales.discount'])
    expect(await permsOf('cajero')).toEqual(['sales.create', 'sales.delete', 'loyalty.scan', 'sales.discount'])
    const before = JSON.stringify(await sql`select id, permissions from roles where tenant_id = ${tenantId} order by id`)
    await sql.unsafe(migration)
    expect(JSON.stringify(await sql`select id, permissions from roles where tenant_id = ${tenantId} order by id`)).toBe(before)
  })

  it('quedó en el diario de migraciones', () => {
    const journal = JSON.parse(readFileSync(fileURLToPath(new URL('../../../packages/db/migrations/meta/_journal.json', import.meta.url)), 'utf8'))
    expect(journal.entries.map((e: any) => e.tag)).toContain('0052_cashier_discount_permission')
  })
})
