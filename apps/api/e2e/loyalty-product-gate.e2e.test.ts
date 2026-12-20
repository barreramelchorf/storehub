import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { call, as, fakeCustomer, publicOf, settleUsers } from './helpers'
import type { Store } from './helpers'

// MO-1 / PV-1: the Loyalty panel needs the Loyalty product, checked by the real API (production image) on every
// /api/admin/loyalty/* route, with the exceptions of decision D-1 (read-only + spending existing balance). The list of
// routes is NOT typed here: it comes from the real route table (`buildApp()`), so a new route is covered automatically.
// Stores are created with the platform API, as the platform panel does, and moved between plans the same way.

const PLATFORM_KEY = process.env.E2E_PLATFORM_KEY ?? 'dev-platform-key-not-a-secret'
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PASSWORD = 'E2e-Test-Pass1!'
const sql = postgres(DATABASE_URL, { max: 1 })
const platform = (method: string, path: string, body?: unknown) => call(method, path, { headers: { 'x-platform-key': PLATFORM_KEY }, body })
const REFUSAL = { error: 'Esta tienda no tiene Lealtad contratada.', code: 'loyalty_not_contracted' }
const UUID = '00000000-0000-4000-8000-0000000000aa'

interface TestStore extends Store { cashierEmail: string }
const stamp = Date.now().toString(36)
const created: string[] = []
let loyaltyRoutes: { method: string; url: string }[] = []
let allowed: ReadonlySet<string>

async function makeStore(tag: string, products: string[]): Promise<TestStore> {
  const slug = `e2e-gate-${tag}-${stamp}`
  const adminEmail = `admin@${slug}.invalid`
  const r = await platform('POST', '/api/platform/tenants', { name: `E2E gate ${tag}`, slug, adminEmail, adminPassword: PASSWORD, products })
  expect(r.status, `create ${tag}`).toBe(201)
  created.push(r.body.tenant.id)
  await settleUsers({ tenantId: r.body.tenant.id })
  const login = async (email: string) => {
    const l = await call('POST', '/api/auth/login', { slug, body: { email, password: PASSWORD } })
    expect(l.status, `login ${email}`).toBe(200)
    return l.body.accessToken as string
  }
  const adminToken = await login(adminEmail)
  const roles = await call('GET', '/api/admin/roles', { slug, token: adminToken })
  const cashierEmail = `cashier@${slug}.invalid`
  const c = await call('POST', '/api/admin/users', { slug, token: adminToken, body: { email: cashierEmail, password: PASSWORD, roleId: roles.body.find((x: any) => x.name === 'cajero').id } })
  expect(c.status).toBe(201)
  await settleUsers({ email: cashierEmail })
  return { id: r.body.tenant.id, slug, adminToken, cashierToken: await login(cashierEmail), cashierEmail } as TestStore
}
const setModules = (id: string, modules: unknown) => sql`update tenants set config = jsonb_set(config, '{modules}', ${JSON.stringify(modules)}::jsonb) where id = ${id}`

beforeAll(async () => {
  process.env.DATABASE_URL ??= DATABASE_URL
  process.env.JWT_SECRET ??= 'unused-in-this-test'
  const { buildApp } = await import('../src/app')
  const { LOYALTY_OFF_ALLOWED } = await import('../src/lib/product-routes')
  allowed = LOYALTY_OFF_ALLOWED
  const seen = new Set<string>()
  const app = await buildApp({ logger: false, onRoute: (r) => {
    for (const method of ([] as string[]).concat(r.method as any)) {
      if (method === 'HEAD' || method === 'OPTIONS' || !r.url.startsWith('/api/admin/loyalty/')) continue
      if (!seen.has(`${method} ${r.url}`)) { seen.add(`${method} ${r.url}`); loyaltyRoutes.push({ method, url: r.url }) }
    }
  } })
  await app.close()
  expect(loyaltyRoutes.length).toBeGreaterThanOrEqual(39)
}, 60_000)

afterAll(async () => {
  for (const id of created) {
    await sql`delete from loyalty_transactions where tenant_id = ${id}`.catch(() => {})
    await sql`delete from loyalty_cards where tenant_id = ${id}`.catch(() => {})
    await sql`delete from loyalty_programs where tenant_id = ${id}`.catch(() => {})
    await sql`delete from tenants where id = ${id}`
  }
  await sql.end()
})

describe('tienda de solo POS (nunca contrató Lealtad): cada ruta real del panel, generada de la tabla de rutas', () => {
  let store: TestStore
  beforeAll(async () => { store = await makeStore('pos', ['pos']) })

  it('responde 403 loyalty_not_contracted en todas, salvo las de la lista D-1, que llegan a su propio código', async () => {
    const refused: string[] = []
    for (const r of loyaltyRoutes) {
      const url = r.url.replace(/:\w+/g, UUID)
      const res = await call(r.method, url, { slug: store.slug, token: store.adminToken, body: r.method === 'GET' || r.method === 'DELETE' ? undefined : {} })
      const key = `${r.method} ${r.url}`
      if (allowed.has(key)) {
        expect(res.body?.code, `${key} está permitida por D-1`).not.toBe('loyalty_not_contracted')
      } else {
        expect({ key, status: res.status, body: res.body }).toEqual({ key, status: 403, body: REFUSAL })
        refused.push(key)
      }
    }
    expect(refused.length, 'every non-allowed route was checked').toBe(loyaltyRoutes.length - allowed.size)
  }, 60_000)

  it('el ataque auditado: crear un programa y escanear ya no funcionan', async () => {
    const p = await as(store).post('/api/admin/loyalty/programs', { name: 'Gratis', pointsPerVisit: 1, welcomePoints: 1 })
    expect(p).toMatchObject({ status: 403, body: REFUSAL })
    expect((await as(store).post('/api/admin/loyalty/scan', { cardId: 'ABCDEFGH' }))).toMatchObject({ status: 403, body: REFUSAL })
    expect((await sql`select count(*)::int as n from loyalty_programs where tenant_id = ${store.id}`)[0].n).toBe(0)
  })

  it('el cajero (solo loyalty.scan) tampoco escanea; sin sesión da 401; sin Lealtad el POS sigue completo', async () => {
    expect(await as(store, 'cashier').post('/api/admin/loyalty/scan', { cardId: 'ABCDEFGH' })).toMatchObject({ status: 403, body: REFUSAL })
    expect((await call('POST', '/api/admin/loyalty/scan', { slug: store.slug, body: {} })).status).toBe(401)
    for (const path of ['/api/admin/products', '/api/admin/sales', '/api/admin/categories', '/api/admin/users', '/api/admin/settings']) {
      expect((await as(store).get(path)).status, path).toBe(200)
    }
  })

  it('la lectura permitida por D-1 responde (listas vacías, sin error de producto)', async () => {
    for (const path of ['/api/admin/loyalty/programs', '/api/admin/loyalty/cards', '/api/admin/loyalty/campaigns']) {
      expect((await as(store).get(path)).status, path).toBe(200)
    }
  })
})

describe('formas de la configuración que no es "Lealtad encendida"', () => {
  let store: TestStore
  beforeAll(async () => { store = await makeStore('shapes', ['pos', 'loyalty']) })
  const scan = () => as(store).post('/api/admin/loyalty/scan', { cardId: 'ABCDEFGH' })

  it.each([
    ['sin la clave modules (tienda antigua)', null],
    ['modules vacío', {}],
    ['loyalty en texto "true"', { pos: true, loyalty: 'true' }],
    ['loyalty en false', { pos: true, loyalty: false }],
  ])('%s: 403, y el POS sigue funcionando', async (_n, modules) => {
    if (modules === null) await sql`update tenants set config = config - 'modules' where id = ${store.id}`
    else await setModules(store.id, modules)
    expect(await scan()).toMatchObject({ status: 403, body: REFUSAL })
    expect((await as(store).get('/api/admin/sales')).status).toBe(200)
  })
})

describe('usar y apagar: una tienda con Lealtad y clientes reales, luego sin Lealtad, luego otra vez con ella', () => {
  let store: TestStore
  let programId = ''
  let cardId = ''
  let memberCode = ''
  let giftCardId = ''
  let giftCode = ''
  beforeAll(async () => { store = await makeStore('cycle', ['pos', 'loyalty']) })

  it('con Lealtad (la forma de Xalli: POS + Lealtad) todo funciona: programa, inscripción, escáner del panel y del POS', async () => {
    const p = await as(store).post('/api/admin/loyalty/programs', { name: 'Café', pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 5, rewardThreshold: 3, rewardDescription: 'Café gratis' })
    expect(p.status).toBe(201)
    programId = p.body.id
    const e = await publicOf(store).post('/api/public/loyalty/enroll', { ...fakeCustomer('ciclo'), programId })
    expect(e.status).toBe(201)
    cardId = e.body.cardId
    memberCode = (await sql`select member_code from loyalty_cards where id = ${cardId}`)[0].member_code
    expect((await as(store, 'cashier').post('/api/admin/loyalty/scan', { cardId: memberCode })).status).toBe(200)
    expect((await as(store, 'cashier').post('/api/admin/pos/loyalty/scan', { code: memberCode })).status).toBe(200)
    expect((await as(store).get('/api/admin/loyalty/cards')).status).toBe(200)
  })

  it('con Lealtad y el complemento de tipos se vende una tarjeta de regalo y una tarjeta de sellos llega al premio', async () => {
    expect((await platform('PUT', `/api/platform/tenants/${store.id}`, { multiProgramEnabled: true, cardTypesEnabled: true })).status).toBe(200)
    const g = await as(store).post('/api/admin/loyalty/programs', { name: 'Regalo', cardType: 'gift' })
    expect(g.status, JSON.stringify(g.body)).toBe(201)
    const sale = await as(store).post('/api/admin/loyalty/gift-cards', { programId: g.body.id, requestId: randomUUID(), amount: 50 })
    expect(sale.status, JSON.stringify(sale.body)).toBe(201)
    giftCardId = sale.body.card.id
    giftCode = (await sql`select member_code from loyalty_cards where id = ${giftCardId}`)[0].member_code
    await sql`update loyalty_cards set points = 5 where id = ${cardId}`
  })

  it('Lealtad apagada desde la plataforma: se cierra lo que suma valor y se puede leer y canjear lo que ya hay', async () => {
    expect((await platform('PUT', `/api/platform/tenants/${store.id}`, { loyaltyEnabled: false })).status).toBe(200)
    const points = async () => (await sql`select points from loyalty_cards where id = ${cardId}`)[0].points as number
    const before = await points()
    const refused: [string, string, unknown][] = [
      ['POST', '/api/admin/loyalty/scan', { cardId: memberCode }],
      ['POST', `/api/admin/loyalty/cards/${cardId}/adjust`, { points: 5, reason: 'prueba' }],
      ['POST', '/api/admin/loyalty/programs', { name: 'Otro' }],
      ['PUT', `/api/admin/loyalty/programs/${programId}`, { name: 'Cambiado' }],
      ['POST', '/api/admin/loyalty/campaigns', { name: 'C', message: 'hola' }],
      ['POST', `/api/admin/loyalty/cards/${cardId}/handoff`, {}],
      ['POST', `/api/admin/loyalty/cards/${cardId}/topup`, { amount: 10 }],
      ['POST', `/api/admin/loyalty/cards/${cardId}/balance-adjust`, { amount: '10', note: 'suma' }], // only a positive one is refused (L03)
      ['POST', `/api/admin/loyalty/cards/${cardId}/void`, {}],
      ['POST', '/api/admin/pos/loyalty/scan', { code: memberCode }],
    ]
    for (const [m, path, body] of refused) {
      expect(await call(m, path, { slug: store.slug, token: store.adminToken, body }), `${m} ${path}`).toMatchObject({ status: 403, body: REFUSAL })
    }
    expect(await call('POST', '/api/admin/loyalty/scan', { slug: store.slug, token: store.cashierToken, body: { cardId: memberCode } })).toMatchObject({ status: 403, body: REFUSAL })
    expect(await points(), 'ningún saldo cambió').toBe(before)

    // Read-only (D-1).
    expect((await as(store).get('/api/admin/loyalty/cards')).body.items.length).toBe(2)
    expect((await as(store).get(`/api/admin/loyalty/cards/${cardId}`)).status).toBe(200)
    expect((await as(store, 'cashier').get('/api/admin/loyalty/cards/search?q=ciclo')).status).toBe(200)
    // Spending what already exists (D-1): the gift balance and an earned reward still work, and move only what they spend.
    const cents = async () => (await sql`select balance_cents from loyalty_cards where id = ${giftCardId}`)[0].balance_cents as number
    expect(await cents()).toBe(5000)
    const spend = await as(store, 'cashier').post('/api/admin/loyalty/operate', { code: giftCode, requestId: randomUUID(), op: 'spend', amount: 10 })
    expect(spend.status, JSON.stringify(spend.body)).toBe(200)
    expect(await cents()).toBe(4000)
    const redeem = await as(store, 'cashier').post('/api/admin/loyalty/redeem', { code: memberCode, requestId: randomUUID() })
    expect(redeem.status, JSON.stringify(redeem.body)).toBe(200)
    // Selling a new gift card or topping up (adding value) stays refused.
    expect(await as(store).post('/api/admin/loyalty/gift-cards', { programId: randomUUID(), requestId: randomUUID(), amount: 50 })).toMatchObject({ status: 403, body: REFUSAL })
    expect(await as(store).post(`/api/admin/loyalty/cards/${giftCardId}/topup`, { requestId: randomUUID(), amount: 10 })).toMatchObject({ status: 403, body: REFUSAL })
    expect(await cents()).toBe(4000)
  })

  it('al volver a encender Lealtad, el escáner funciona otra vez y las tarjetas siguen ahí', async () => {
    expect((await platform('PUT', `/api/platform/tenants/${store.id}`, { loyaltyEnabled: true })).status).toBe(200)
    const s = await as(store, 'cashier').post('/api/admin/loyalty/scan', { cardId: memberCode })
    expect(s.status).toBe(200)
    expect((await sql`select count(*)::int as n from loyalty_cards where tenant_id = ${store.id}`)[0].n).toBe(2)
  })
})
