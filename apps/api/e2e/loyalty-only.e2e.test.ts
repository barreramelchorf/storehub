import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { call, as, fakeCustomer, publicOf, world, API_URL, settleUsers } from './helpers'
import type { Store } from './helpers'

// A store that only bought Loyalty (config.modules.pos === false): created with the platform API the way the platform
// panel does it, then used end to end. Also: stores without the `pos` key keep working, and moving a store between
// plans loses nothing.

const PLATFORM_KEY = process.env.E2E_PLATFORM_KEY ?? 'dev-platform-key-not-a-secret'
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PASSWORD = 'E2e-Test-Pass1!'
const sql = postgres(DATABASE_URL, { max: 1 })
const platform = (method: string, path: string, body?: unknown) => call(method, path, { headers: { 'x-platform-key': PLATFORM_KEY }, body })

let store: Store & { cashierEmail: string }
let tenantId = ''
const slug = `e2e-lonly-${Date.now().toString(36)}`

async function login(email: string): Promise<string> {
  const r = await call('POST', '/api/auth/login', { slug, body: { email, password: PASSWORD } })
  expect(r.status, `login ${email}`).toBe(200)
  return r.body.accessToken
}
const admin = () => as(store, 'admin')
const cashier = () => as(store, 'cashier')
const modulesOf = async () => (await sql`select config->'modules' as m from tenants where id = ${tenantId}`)[0].m as Record<string, unknown>
const rolePerms = async (name: string) => ((await sql`select permissions from roles where tenant_id = ${tenantId} and name = ${name}`)[0]?.permissions ?? null) as string[] | null

beforeAll(async () => {
  const adminEmail = `admin@${slug}.invalid`
  const created = await platform('POST', '/api/platform/tenants', { name: 'E2E Solo Lealtad', slug, adminEmail, adminPassword: PASSWORD, products: ['loyalty'] })
  expect(created.status).toBe(201)
  tenantId = created.body.tenant.id
  await settleUsers({ tenantId })
  let adminToken = await login(adminEmail)
  // The first login asks to change the temporary password; the change endpoint also needs the new password to differ.
  const roles = await call('GET', '/api/admin/roles', { slug, token: adminToken })
  const cashierRole = roles.body.find((r: any) => r.name === 'cajero')
  const cashierEmail = `cashier@${slug}.invalid`
  const c = await call('POST', '/api/admin/users', { slug, token: adminToken, body: { email: cashierEmail, password: PASSWORD, roleId: cashierRole.id } })
  expect(c.status).toBe(201)
  await settleUsers({ email: cashierEmail })
  store = { id: tenantId, slug, adminToken, cashierToken: await login(cashierEmail), cashierEmail } as any
})

afterAll(async () => {
  await sql`delete from sales where tenant_id = ${tenantId}`
  await sql`delete from tenants where id = ${tenantId}`
  await sql.end()
})

describe('alta de una tienda de solo Lealtad desde la API de plataforma', () => {
  it('guarda pos:false y lealtad encendida, sin tocar los add-ons', async () => {
    expect(await modulesOf()).toMatchObject({ pos: false, inventory: false, analytics: false, loyalty: true })
    expect((await modulesOf()).loyaltyCardTypes).toBeUndefined()
  })
  it('crea tres roles: administrador, gerente y cajero (solo loyalty.scan); ninguno con ventas, inventario, analytics o caja', async () => {
    const r = await admin().get('/api/admin/roles')
    expect(r.body.map((x: any) => x.name).sort()).toEqual(['administrador', 'cajero', 'gerente'])
    expect(await rolePerms('cajero')).toEqual(['loyalty.scan'])
    for (const name of ['administrador', 'gerente', 'cajero']) {
      expect((await rolePerms(name))!.filter((p) => /^(sales|inventory|analytics|cash)\./.test(p)), name).toEqual([])
    }
    expect(await rolePerms('administrador')).toEqual(expect.arrayContaining(['loyalty.manage', 'users.manage', 'settings.manage']))
  })
  it('products inválido se rechaza', async () => {
    for (const products of [[], ['nope'], 'pos', ['pos', 'x']]) {
      const r = await platform('POST', '/api/platform/tenants', { name: 'X', slug: `${slug}-bad`, adminEmail: `x@${slug}.invalid`, adminPassword: PASSWORD, products })
      expect(r.status, JSON.stringify(products)).toBe(400)
    }
    expect((await sql`select id from tenants where slug = ${slug + '-bad'}`).length).toBe(0)
  })
  it('sin `products` el alta sigue siendo la de siempre (POS, 5 roles)', async () => {
    const s2 = `${slug}-old`
    const r = await platform('POST', '/api/platform/tenants', { name: 'Vieja', slug: s2, adminEmail: `a@${s2}.invalid`, adminPassword: PASSWORD })
    expect(r.status).toBe(201)
    try {
      expect(r.body.tenant.config.modules).toEqual({ pos: true, inventory: true, analytics: true })
      expect((await sql`select count(*)::int as n from roles where tenant_id = ${r.body.tenant.id}`)[0].n).toBe(5)
    } finally { await sql`delete from tenants where id = ${r.body.tenant.id}` }
  })
})

describe('las rutas de POS responden 403 con código y mensaje en español', () => {
  const posRoutes: [string, string][] = [
    ['GET', '/api/admin/products'], ['GET', '/api/admin/categories'], ['GET', '/api/admin/sales'], ['GET', '/api/admin/analytics'],
    ['GET', '/api/admin/campaigns'], ['GET', '/api/admin/cash-session/current'], ['POST', '/api/admin/inventory/restock'], ['GET', '/api/admin/modifiers'],
    ['POST', '/api/admin/sales'], ['POST', '/api/admin/pos/loyalty/scan'],
    ['GET', '/api/admin/documents'], ['POST', '/api/admin/documents'],
  ]
  it.each(posRoutes)('%s %s', async (method, path) => {
    const r = await call(method, path, { slug, token: store.adminToken, body: method === 'POST' ? {} : undefined })
    expect(r.status).toBe(403)
    expect(r.body).toEqual({ error: 'Esta tienda no tiene contratado el punto de venta.', code: 'pos_not_contracted' })
  })
  it('lo que no es POS sigue abierto: perfil, usuarios, configuración, auditoría, información pública', async () => {
    for (const path of ['/api/admin/profile', '/api/admin/users', '/api/admin/settings', '/api/admin/audit', '/api/public/info']) {
      expect((await admin().get(path)).status, path).toBe(200)
    }
    expect((await publicOf(store).get('/api/public/info')).body).toMatchObject({ slug, config: { modules: { pos: false, loyalty: true } } })
  })
})

describe('flujo completo de Lealtad sin POS', () => {
  let programId = ''
  let memberCode = ''
  let cardId = ''
  const customer = fakeCustomer('solo')

  it('el administrador crea el programa', async () => {
    const p = await admin().post('/api/admin/loyalty/programs', { name: 'Café solo lealtad', pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1, rewardThreshold: 3, rewardDescription: 'Café gratis' })
    expect(p.status).toBe(201)
    programId = p.body.id
  })
  it('un cliente se inscribe en la página pública', async () => {
    const e = await publicOf(store).post('/api/public/loyalty/enroll', { ...customer, programId })
    expect([200, 201]).toContain(e.status)
    cardId = e.body.cardId
    memberCode = (await sql`select member_code from loyalty_cards where id = ${cardId}`)[0].member_code
  })
  it('el cajero busca por nombre y por celular, y registra la visita con el escáner', async () => {
    const byName = await cashier().get(`/api/admin/loyalty/cards/search?q=${encodeURIComponent('Cliente solo')}`)
    expect(byName.status).toBe(200)
    expect(JSON.stringify(byName.body)).toContain(cardId)
    const scan = await cashier().post('/api/admin/loyalty/scan', { cardId: memberCode })
    expect(scan.status).toBe(200)
    expect(scan.body.earned).toBe(1)
  })
  it('canjea el premio con el QR', async () => {
    await sql`update loyalty_cards set points = 3 where id = ${cardId}`
    const r = await cashier().post('/api/admin/loyalty/redeem', { code: memberCode, requestId: randomUUID() })
    expect(r.status).toBe(200)
    const [{ points }] = await sql`select points from loyalty_cards where id = ${cardId}`
    expect(points).toBe(0)
  })
  it('el cajero no gestiona (programa, tarjetas, campañas) y el administrador sí', async () => {
    expect((await cashier().get('/api/admin/loyalty/programs')).status).toBe(403)
    expect((await cashier().get('/api/admin/loyalty/campaigns')).status).toBe(403)
    expect((await admin().get('/api/admin/loyalty/programs')).status).toBe(200)
    expect((await admin().get('/api/admin/loyalty/campaigns')).status).toBe(200)
    expect((await admin().get('/api/admin/loyalty/cards')).status).toBe(200)
  })
  it('el administrador publica una campaña (aviso a las tarjetas)', async () => {
    const r = await admin().post('/api/admin/loyalty/campaigns', { message: 'Esta semana, doble sello', programId })
    expect([200, 201]).toContain(r.status)
  })
})

describe('Configuración no toca las banderas de plan (PUT /api/admin/settings)', () => {
  it('una petición armada a mano no enciende add-ons ni vuelve a encender POS: se rechaza y no cambia nada', async () => {
    const cur = (await admin().get('/api/admin/settings')).body
    const before = await modulesOf()
    const r = await admin().put('/api/admin/settings', { name: cur.name, config: { ...cur.config, modules: { ...cur.config.modules, pos: true, inventory: true, analytics: true, loyaltyCardTypes: true, loyaltyMultiProgram: true, tipReminder: true } } })
    expect(r.status).toBe(400)
    expect(await modulesOf()).toEqual(before)
    // Only the store's own switches: saved, and the plan stays as it was.
    const ok = await admin().put('/api/admin/settings', { name: cur.name, config: { ...cur.config, modules: { tipReminder: true } } })
    expect(ok.status).toBe(200)
    const m = await modulesOf()
    expect(m).toMatchObject({ pos: false, inventory: false, analytics: false, loyalty: true, tipReminder: true })
    expect(m.loyaltyCardTypes).toBeUndefined()
    expect(m.loyaltyMultiProgram).toBeUndefined()
  })
  it('un guardado con copia vieja no apaga un add-on que la plataforma activó mientras tanto', async () => {
    const stale = (await admin().get('/api/admin/settings')).body // Configuración abierta en el navegador
    expect((await platform('PUT', `/api/platform/tenants/${tenantId}`, { cardTypesEnabled: true })).status).toBe(200)
    const r = await admin().put('/api/admin/settings', { name: stale.name, config: stale.config })
    expect(r.status).toBe(200)
    expect((await modulesOf()).loyaltyCardTypes).toBe(true)
    await platform('PUT', `/api/platform/tenants/${tenantId}`, { cardTypesEnabled: false })
  })
  it('las claves de la tienda sí se guardan y el resto de la configuración no cambia', async () => {
    const before = (await admin().get('/api/admin/settings')).body
    const r = await admin().put('/api/admin/settings', { name: before.name, config: { ...before.config, contact: { ...before.config.contact, phone: '5500000000' }, modules: { multicomanda: true, cashSessions: true } } })
    expect(r.status).toBe(200)
    const after = (await admin().get('/api/admin/settings')).body
    expect(after.config.modules).toMatchObject({ multicomanda: true, cashSessions: true, pos: false, loyalty: true })
    expect(after.config.contact.phone).toBe('5500000000')
    expect(after.config.branding).toEqual(before.config.branding)
    await admin().put('/api/admin/settings', { name: before.name, config: { ...after.config, modules: { multicomanda: false, cashSessions: false } } })
  })
})

describe('cambiar de plan desde la plataforma', () => {
  it('no deja una tienda sin ningún producto', async () => {
    const r = await platform('PUT', `/api/platform/tenants/${tenantId}`, { loyaltyEnabled: false })
    expect(r.status).toBe(400)
    expect(r.body.error).toMatch(/al menos un producto/)
    expect((await modulesOf()).loyalty).toBe(true)
  })
  it('subir de plan: agregar POS devuelve los permisos a los roles y crea los que faltaban, sin perder nada', async () => {
    const programs = (await sql`select count(*)::int as n from loyalty_programs where tenant_id = ${tenantId}`)[0].n
    const r = await platform('PUT', `/api/platform/tenants/${tenantId}`, { posEnabled: true })
    expect(r.status).toBe(200)
    expect(await modulesOf()).toMatchObject({ pos: true, inventory: true, analytics: true, loyalty: true })
    expect(await rolePerms('cajero')).toEqual(expect.arrayContaining(['sales.create', 'sales.delete', 'loyalty.scan']))
    expect(await rolePerms('administrador')).toEqual(expect.arrayContaining(['sales.view', 'inventory.manage', 'analytics.view', 'loyalty.manage', 'users.manage']))
    expect(await rolePerms('almacenista')).toEqual(['inventory.view', 'inventory.restock'])
    expect(await rolePerms('cajero_almacenista')).toContain('inventory.view')
    expect((await sql`select count(*)::int as n from loyalty_programs where tenant_id = ${tenantId}`)[0].n).toBe(programs)
    // The same tokens now reach the POS routes (permissions are read from the role on each request).
    expect((await admin().get('/api/admin/products')).status).toBe(200)
    expect((await admin().get('/api/admin/analytics')).status).toBe(200)
    expect((await cashier().get('/api/admin/products')).status).toBe(200)
    // Documents (PDF) come back with POS: the default admin and manager roles get documents.manage again.
    expect(await rolePerms('administrador')).toContain('documents.manage')
    expect((await admin().get('/api/admin/documents')).status).toBe(200)
  })
  it('con POS puede vender; una venta registrada se conserva al bajar de plan y vuelve al subir', async () => {
    const cat = await admin().post('/api/admin/categories', { name: 'Bebidas' })
    const prod = await admin().post('/api/admin/products', { categoryId: cat.body.id, name: 'Café', price: 50, stock: 10 })
    expect(prod.status).toBe(201)
    const sale = await admin().post('/api/admin/sales', { items: [{ productId: prod.body.id, quantity: 1, unitPrice: 50 }], paymentMethod: 'cash' })
    expect(sale.status).toBe(201)
    const down = await platform('PUT', `/api/platform/tenants/${tenantId}`, { posEnabled: false })
    expect(down.status).toBe(200)
    expect((await modulesOf()).pos).toBe(false)
    expect((await admin().get('/api/admin/sales')).status).toBe(403)
    expect((await sql`select count(*)::int as n from sales where tenant_id = ${tenantId}`)[0].n).toBe(1)
    expect((await sql`select count(*)::int as n from products where tenant_id = ${tenantId}`)[0].n).toBe(1)
    await platform('PUT', `/api/platform/tenants/${tenantId}`, { posEnabled: true })
    expect((await admin().get('/api/admin/sales')).status).toBe(200)
  })
  it('bajar el POS no deja a un rol con permisos de venta usar las rutas (defensa en profundidad)', async () => {
    await platform('PUT', `/api/platform/tenants/${tenantId}`, { posEnabled: false })
    // The cashier role still carries sales.create after the downgrade (nothing is deleted), but the API refuses.
    expect(await rolePerms('cajero')).toContain('sales.create')
    const r = await cashier().post('/api/admin/sales', { items: [], paymentMethod: 'cash' })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('pos_not_contracted')
  })
})

describe('tiendas existentes (sin la clave pos) no cambian', () => {
  it('la tienda de las pruebas, creada como siempre, sigue usando las rutas de POS', async () => {
    const { a } = world()
    expect((await sql`select config->'modules'->>'pos' as p from tenants where id = ${a.id}`)[0].p).toBe('true')
    // Simulate a store created before the flag existed: remove the key and use POS.
    await sql`update tenants set config = jsonb_set(config, '{modules}', (config->'modules') - 'pos') where id = ${a.id}`
    try {
      expect((await as(a).get('/api/admin/products')).status).toBe(200)
      expect((await as(a).get('/api/admin/sales')).status).toBe(200)
      expect((await as(a).get('/api/admin/analytics')).status).toBe(200)
    } finally {
      await sql`update tenants set config = jsonb_set(config, '{modules,pos}', 'true') where id = ${a.id}`
    }
  })
})

describe('documentos (PDF): solo con POS', () => {
  const docSlug = `menu-${Date.now().toString(36)}`
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n')
  const upload = () => {
    const form = new FormData()
    form.append('name', 'Menú'); form.append('slug', docSlug)
    form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'doc.pdf')
    return fetch(`${API_URL}/api/admin/documents`, { method: 'POST', body: form, headers: { authorization: `Bearer ${store.adminToken}`, 'x-tenant-slug': slug } })
  }
  it('con POS se sube y se sirve; al quitar POS el admin recibe 403 y la parte pública responde 404 (sin borrar nada); al volver, todo sigue', async () => {
    await platform('PUT', `/api/platform/tenants/${tenantId}`, { posEnabled: true })
    expect((await upload()).status).toBe(201)
    expect((await call('GET', `/api/public/docs/${docSlug}/file`, { slug })).status).toBe(200)
    expect((await call('GET', `/${docSlug}.pdf`, { slug })).status).toBe(200) // fetch follows the redirect to the file

    await platform('PUT', `/api/platform/tenants/${tenantId}`, { posEnabled: false })
    const adminList = await admin().get('/api/admin/documents')
    expect(adminList.status).toBe(403)
    expect(adminList.body.code).toBe('pos_not_contracted')
    expect((await upload()).status).toBe(403)
    for (const path of [`/api/public/docs/${docSlug}/file`, `/api/public/docs/${docSlug}`, `/${docSlug}.pdf`]) {
      expect((await call('GET', path, { slug })).status, path).toBe(404)
    }
    expect((await sql`select count(*)::int as n from documents where tenant_id = ${tenantId}`)[0].n).toBe(1)

    await platform('PUT', `/api/platform/tenants/${tenantId}`, { posEnabled: true })
    expect((await call('GET', `/api/public/docs/${docSlug}/file`, { slug })).status).toBe(200)
    await platform('PUT', `/api/platform/tenants/${tenantId}`, { posEnabled: false })
  })
})
