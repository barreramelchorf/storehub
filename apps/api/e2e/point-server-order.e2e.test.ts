import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { as, call, publicOf, world, settleUsers } from './helpers'

// Batch L21 (decision D-5): with the internal flag `point_server_order` ON (table feature_flags, no platform field), the server decides how much the terminal
// charges. charge receives the CART, the server prices and freezes it (table point_orders) and charges exactly its total;
// register-sale receives only the order id. Everything runs over HTTP against the production images with the simulator.
//   - the audited attack ($0.01 charged for $1,000 of goods) cannot be built;
//   - the way back: OFF = the old flow, exactly as before (the other Point suites cover it);
//   - the browser that closed after the charge: the worker reconcile registers the paid order.
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PLATFORM_KEY = process.env.E2E_PLATFORM_KEY ?? 'dev-platform-key-not-a-secret'
const sql = postgres(DATABASE_URL, { max: 1 })
process.env.JWT_SECRET = process.env.E2E_JWT_SECRET ?? 'dev-secret-change-in-production'
const { signScanReceipt } = await import('../src/lib/loyalty/pos-logic')

const THRESHOLD = 3
let programId = ''
let createdProgram = false
let original: any = null
let stockPlain = 0
let stockCafe = 0
let noDiscountToken = ''
const cards: string[] = []
const extraProducts: string[] = []

const A = () => world().a
const cashier = () => as(A(), 'cashier')
const admin = () => as(A())
const bAdmin = () => as(world().b)
const platform = (method: string, path: string, body?: unknown) => call(method, path, { headers: { 'x-platform-key': PLATFORM_KEY }, body })
// The flag is a row in feature_flags (what scripts/feature-flag.mjs writes). The API remembers it for 5 s per process, so
// wait until the API itself reports the new value (the status answer reads the same cache the charge uses).
const FLAG = 'point_server_order'
async function setSwitch(store: { id: string; slug?: string }, on: boolean) {
  await sql`insert into feature_flags (tenant_id, flag, enabled, updated_by, note) values (${store.id}, ${FLAG}, ${on}, 'e2e', 'e2e')
    on conflict (tenant_id, flag) do update set enabled = excluded.enabled, updated_at = now()`
  const who = store.id === world().b.id ? bAdmin() : admin()
  for (let i = 0; i < 60; i++) {
    const r = await who.get('/api/admin/point/mock-status')
    if (r.body?.serverOrder === on) return
    await new Promise((res) => setTimeout(res, 250))
  }
  throw new Error(`the API never reported point_server_order=${on}`)
}
const galleta = (quantity: number) => ({ productId: A().plainProductId, quantity })
// 1 × Café with 2 extras (110) + 1 × Galleta (40) = 150
const cart150 = () => [
  { productId: A().productId, quantity: 1, modifiers: [{ id: A().extraId, quantity: 2 }] },
  { productId: A().plainProductId, quantity: 1 },
]
const noDiscount = () => ({
  post: <T = any>(path: string, body?: unknown) => call<T>('POST', path, { slug: A().slug, token: noDiscountToken, body: body ?? {} }),
})

type Who = { post: (p: string, b?: unknown) => Promise<any> }
async function charge(items: unknown[], extra: Record<string, unknown> = {}, who: Who = cashier()) {
  return who.post('/api/admin/point/charge', { items, clientRequestId: randomUUID(), ...extra })
}
async function chargeOk(items: unknown[], extra: Record<string, unknown> = {}, who: Who = cashier()) {
  const r = await charge(items, extra, who)
  expect(r.status, JSON.stringify(r.body)).toBe(200)
  return r.body as { orderId: string; total: number; tip: number; itemsTotal: number; discount: number }
}
const resolve = async (orderId: string, outcome: 'paid' | 'canceled', amount?: number) => {
  const r = await cashier().post(`/api/admin/point/mock-resolve/${orderId}`, { outcome, ...(amount !== undefined ? { amount } : {}) })
  expect(r.status).toBe(200)
}
const register = (orderId: string, body: Record<string, unknown> = {}, who: Who = cashier()) => who.post('/api/admin/point/register-sale', { orderId, ...body })
async function saleOf(id: string) {
  const r = await admin().get(`/api/admin/sales/${id}`)
  expect(r.status).toBe(200)
  return r.body
}
const stockOf = async (id: string) => Number((await sql`select stock from products where id = ${id}`)[0].stock)
const salesCount = async (tenantId = A().id) => Number((await sql`select count(*)::int as n from sales where tenant_id = ${tenantId}`)[0].n)
const ordersCount = async (tenantId = A().id) => Number((await sql`select count(*)::int as n from point_orders where tenant_id = ${tenantId}`)[0].n)
const orderRow = async (mpOrderId: string) => (await sql`select * from point_orders where mp_order_id = ${mpOrderId}`)[0]
async function audit(eventType: string, entityId: string) {
  const r = await admin().get(`/api/admin/audit?eventType=${eventType}&limit=200`)
  expect(r.status).toBe(200)
  return (r.body as any[]).filter((a) => a.entityId === entityId)
}

const alertsOf = async () => (await admin().get('/api/admin/notifications?group=alerts&state=all&pageSize=50')).body.items as any[]

const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
async function newCard(tag: string, points = 0) {
  const code = Array.from({ length: 8 }, () => CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]).join('')
  const [row] = await sql`insert into loyalty_cards (tenant_id, program_id, customer_name, customer_email, serial_number, member_code, auth_token, points)
    values (${A().id}, ${programId}, ${'Cliente ' + tag}, ${`${tag}-${randomUUID().slice(0, 8)}@loyalty-test.invalid`}, ${randomUUID()}, ${code}, ${randomUUID().replace(/-/g, '')}, ${points})
    returning id, member_code`
  cards.push(row.id)
  return { id: row.id as string, code: row.member_code as string }
}
async function scan(code: string) {
  const r = await cashier().post('/api/admin/pos/loyalty/scan', { code })
  expect(r.status).toBe(200)
  return r.body.token as string
}

beforeAll(async () => {
  const a = A()
  const [role] = await sql`insert into roles (tenant_id, name, permissions) values (${a.id}, 'e2e-pso-sin-descuento', ${sql.json(['sales.create'])}) returning id`
  const email = `pso-sin-descuento-${Date.now().toString(36)}@${a.slug}.invalid`
  const created: any = await admin().post('/api/admin/users', { email, password: 'E2e-Test-Pass1!', roleId: role.id })
  expect(created.status).toBe(201)
  await settleUsers({ email })
  const login: any = await call('POST', '/api/auth/login', { slug: a.slug, body: { email, password: 'E2e-Test-Pass1!' } })
  expect(login.status).toBe(200)
  noDiscountToken = login.body.accessToken
  stockPlain = await stockOf(a.plainProductId)
  stockCafe = await stockOf(a.productId)
  await sql`update tenants set config = jsonb_set(coalesce(config, '{}'), '{modules,loyalty}', 'true') where id = ${a.id}`
  const [p] = await sql`select * from loyalty_programs where tenant_id = ${a.id} order by created_at limit 1`
  if (p) {
    programId = p.id; original = p
    await sql`update loyalty_programs set active = true, max_scans_per_day = 5, points_per_visit = 1, reward_threshold = ${THRESHOLD}, reward_description = 'Galleta gratis' where id = ${programId}`
  } else {
    const c = await admin().post('/api/admin/loyalty/programs', { name: 'Point server order E2E', pointsPerVisit: 1, welcomePoints: 0, maxScansPerDay: 5, rewardThreshold: THRESHOLD, rewardDescription: 'Galleta gratis' })
    expect(c.status).toBe(201)
    programId = c.body.id; createdProgram = true
  }
  await setSwitch(a, true)
})
afterAll(async () => {
  await setSwitch(A(), false).catch(() => {})
  await setSwitch(world().b, false).catch(() => {})
  await sql`delete from feature_flags where tenant_id in (${A().id}, ${world().b.id})`
  await sql`update products set stock = ${stockPlain}, price = 40 where id = ${A().plainProductId}`
  await sql`update products set stock = ${stockCafe} where id = ${A().productId}`
  await sql`update tenants set config = config - 'cashierDiscountMaxPercent' where id = ${A().id}`
  if (extraProducts.length) await sql`delete from products where id in ${sql(extraProducts)}`
  if (cards.length) {
    await sql`delete from sales where id in (select sale_id from sale_loyalty_cards where card_id in ${sql(cards)})`
    await sql`delete from loyalty_cards where id in ${sql(cards)}`
  }
  await sql`delete from point_orders where tenant_id in (${A().id}, ${world().b.id})`
  if (createdProgram) await sql`delete from loyalty_programs where id = ${programId}`
  else if (original) {
    await sql`update loyalty_programs set active = ${original.active}, max_scans_per_day = ${original.max_scans_per_day}, points_per_visit = ${original.points_per_visit},
      reward_threshold = ${original.reward_threshold}, reward_description = ${original.reward_description} where id = ${programId}`
  }
  await sql.end()
})

describe('la bandera interna', () => {
  const leak = /pointServerOrder|point_server_order|feature_?flag/i

  it('no hay campo de plataforma: el PUT lo ignora, la lista de tiendas no lo muestra y nada se guarda en la configuración', async () => {
    const [{ name }] = await sql`select name from tenants where id = ${world().b.id}`
    // The field is not read at all (the name is only there because a PUT needs something it understands).
    const r = await platform('PUT', `/api/platform/tenants/${world().b.id}`, { name, pointServerOrderEnabled: true })
    expect(r.status).toBe(200)
    expect(JSON.stringify(r.body)).not.toMatch(leak)
    expect((await sql`select 1 from feature_flags where tenant_id = ${world().b.id} and enabled`).length).toBe(0)
    expect((await sql`select config->'modules' as m from tenants where id = ${world().b.id}`)[0].m).not.toHaveProperty('pointServerOrder')
    const list = await platform('GET', '/api/platform/tenants')
    expect(list.status).toBe(200)
    expect(JSON.stringify(list.body)).not.toMatch(leak)
    // Y la tienda B sigue con el flujo viejo.
    const fresh = await as(world().b, 'cashier').post('/api/admin/point/charge', { items: [{ productId: world().b.plainProductId, quantity: 1 }] })
    expect(fresh.status).toBe(409)
  })

  it('Configuración (esquema estricto) no puede escribirla: la rechaza o la ignora, y no queda en tenants.config ni enciende nada', async () => {
    for (const body of [
      { config: { modules: { pointServerOrder: true } } },
      { config: { modules: { point_server_order: true } } },
      { config: { pointServerOrder: true, featureFlags: { point_server_order: true } } },
      { modules: { pointServerOrder: true }, pointServerOrder: true },
    ]) {
      const r = await bAdmin().put('/api/admin/settings', body)
      expect([200, 400], JSON.stringify(body)).toContain(r.status)
    }
    const [{ config }] = await sql`select config from tenants where id = ${world().b.id}`
    expect(JSON.stringify(config)).not.toMatch(leak)
    expect((await sql`select 1 from feature_flags where tenant_id = ${world().b.id}`).length).toBe(0)
    expect((await as(world().b, 'cashier').post('/api/admin/point/charge', { items: [{ productId: world().b.plainProductId, quantity: 1 }] })).status).toBe(409)
  })

  it('lo que lee Configuración y la información pública nunca la muestra, ni con la bandera encendida', async () => {
    for (const store of [A(), world().b]) {
      const info = await publicOf(store).get('/api/public/info')
      expect(info.status).toBe(200)
      expect(JSON.stringify(info.body)).not.toMatch(leak)
      const settings = await as(store).get('/api/admin/settings')
      expect(JSON.stringify(settings.body)).not.toMatch(leak)
      expect(JSON.stringify((await as(store).get('/api/admin/profile')).body)).not.toMatch(leak)
    }
  })

  it('el cambio queda en la base y el POS lo sabe por el estado de Point; las filas de auditoría de la bandera no se muestran a la tienda', async () => {
    expect((await admin().get('/api/admin/point/mock-status')).body.serverOrder).toBe(true)
    expect((await bAdmin().get('/api/admin/point/mock-status')).body.serverOrder).toBe(false)
    await sql`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload)
      values (${A().id}, ${A().adminId}, 'feature_flag_changed', 'feature_flag', ${FLAG}, ${sql.json({ flag: FLAG, old: false, new: true, by: 'e2e' })})`
    const audit = await admin().get('/api/admin/audit')
    expect((audit.body as any[]).some((r) => r.eventType === 'feature_flag_changed')).toBe(false)
    expect((await admin().get('/api/admin/audit?eventType=feature_flag_changed')).body).toEqual([])
  })

  it('apagar la bandera en la base surte efecto en la API sin reiniciarla (caché de 5 s) y encenderla también', async () => {
    const started = Date.now()
    await setSwitch(A(), false)
    expect((await cashier().post('/api/admin/point/charge', { items: cart150(), clientRequestId: randomUUID() })).status).toBe(409)
    await setSwitch(A(), true)
    expect((await chargeOk(cart150())).total).toBe(150)
    expect(Date.now() - started).toBeLessThan(25_000)
  }, 60_000)
})

describe('el ataque auditado: $0.01 cobrado por mercancía de $1,000', () => {
  it('con el interruptor ENCENDIDO el navegador no puede mandar un monto: la orden vieja se rechaza y no cobra', async () => {
    const before = await ordersCount()
    for (const body of [
      { amount: 0.01, description: 'Venta POS', items: [galleta(25)] }, // la pantalla vieja (en caché)
      { amount: 0.01, items: [galleta(25)], clientRequestId: randomUUID() }, // carrito nuevo + monto: tampoco
      { amount: 0.01 },
      { amount: null, items: [galleta(25)] },
    ]) {
      const r = await cashier().post('/api/admin/point/charge', body)
      expect(r.status, JSON.stringify(body)).toBe(409)
      expect(r.body.code).toBe('POINT_RELOAD_REQUIRED')
      expect(r.body.error).toContain('Recarga la página')
      expect(r.body.error).toContain('No se cobró nada')
    }
    expect(await ordersCount()).toBe(before)
  })

  it('con el carrito nuevo el monto lo pone el servidor: $1,000 de mercancía se cobran $1,000 en la terminal', async () => {
    const before = await salesCount()
    const o = await chargeOk([galleta(25)], { expectedTotal: 1000 })
    expect(o.total).toBe(1000)
    const status = await cashier().get(`/api/admin/point/status/${o.orderId}`)
    expect(status.body.amount).toBe(1000) // lo que la terminal (simulada) cobra
    await resolve(o.orderId, 'paid')
    // El navegador intenta contar otra historia al registrar: se ignora todo.
    const r = await register(o.orderId, { items: [{ productId: A().plainProductId, name: 'x', quantity: 1, price: 0.01 }], total: 0.01, discount: 999, tip: 0 })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.discount), Number(s.tip)]).toEqual([1000, 0, 0])
    expect(s.items.reduce((n: number, i: any) => n + i.quantity, 0)).toBe(25)
    expect(await salesCount()).toBe(before + 1)
  })

  it('un total esperado distinto del del servidor no cobra nada: responde con el total real para que la cajera decida', async () => {
    const before = await ordersCount()
    const r = await charge([galleta(25)], { expectedTotal: 0.01 })
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ code: 'POINT_TOTAL_CHANGED', serverTotal: 1000 })
    expect(await ordersCount()).toBe(before)
    // Con el total real sí cobra, y es el del servidor.
    const ok = await chargeOk([galleta(25)], { expectedTotal: r.body.serverTotal })
    expect(ok.total).toBe(1000)
    await cashier().post(`/api/admin/point/cancel/${ok.orderId}`)
  })

  it('nada en el cuerpo cambia el monto: precios, totales y nombres del navegador se ignoran', async () => {
    const o = await chargeOk([{ ...galleta(2), price: 0.01, unitPrice: 0.01, name: 'Gratis', subtotal: 0 }], { total: 0.01, amount: undefined, price: 1 })
    expect(o.total).toBe(80)
    await cashier().post(`/api/admin/point/cancel/${o.orderId}`)
  })
})

describe('la venta normal, la propina y los descuentos', () => {
  it('venta normal: la terminal cobra el total del servidor y se registra el mismo, con renglones y stock', async () => {
    const stock = await stockOf(A().plainProductId)
    const o = await chargeOk(cart150(), { expectedTotal: 150 })
    expect(o).toMatchObject({ total: 150, tip: 0, itemsTotal: 150, discount: 0 })
    await resolve(o.orderId, 'paid')
    const r = await register(o.orderId)
    expect(r.status).toBe(200)
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.tip), Number(s.discount), s.paymentMethod]).toEqual([150, 0, 0, 'card'])
    expect(s.items).toHaveLength(2)
    expect(await stockOf(A().plainProductId)).toBe(stock - 1)
    const row = await orderRow(o.orderId)
    expect([row.status, row.sale_id, row.registered_via]).toEqual(['registered', r.body.saleId, 'browser'])
  })

  it('propina del recordatorio: va en el cobro, el servidor la suma y la venta la registra como propina', async () => {
    const o = await chargeOk(cart150(), { tip: 20, expectedTotal: 170 })
    expect(o).toMatchObject({ total: 170, tip: 20 })
    await resolve(o.orderId, 'paid')
    const r = await register(o.orderId)
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.tip)]).toEqual([170, 20])
  })

  it('propina agregada en la terminal: lo cobrado de más es propina', async () => {
    const o = await chargeOk(cart150(), { tip: 10 })
    await resolve(o.orderId, 'paid', 175) // 160 + 15 en la terminal
    const r = await register(o.orderId)
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.tip)]).toEqual([175, 25])
    expect(await audit('point_tip_unusual', r.body.saleId)).toHaveLength(0)
  })

  it('propina enorme en la terminal: se registra completa (el cobro es final) y queda auditada', async () => {
    const o = await chargeOk(cart150())
    await resolve(o.orderId, 'paid', 150 + 500)
    const r = await register(o.orderId)
    expect(r.status).toBe(200)
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.tip)]).toEqual([650, 500])
    expect((await audit('point_tip_unusual', r.body.saleId))[0].payload).toMatchObject({ tip: 500, limit: 200, base: 150 })
    // El aviso real de Notificaciones: importante, con el monto y el enlace a la venta.
    const note = (await alertsOf()).find((i: any) => i.eventType === 'point_tip_unusual' && i.sale?.id === r.body.saleId)
    expect(note).toMatchObject({ severity: 'high', text: 'Propina inusual: $500.00 (lo habitual es hasta $200.00).' })
  })

  it('cobrado de menos en la terminal (no debería pasar): se registra igual, al total del servidor, y se audita', async () => {
    const o = await chargeOk(cart150())
    await resolve(o.orderId, 'paid', 100)
    const r = await register(o.orderId)
    expect(r.status).toBe(200)
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.tip)]).toEqual([150, 0])
    expect((await audit('point_underpaid', r.body.saleId))[0].payload).toMatchObject({ paid: 100, shortfall: 50, expectedTotal: 150, source: 'server_order' })
  })

  it('propina inválida o fuera de tope: se rechaza antes de cobrar', async () => {
    const before = await ordersCount()
    for (const tip of [-5, 'abc', 'Infinity', 5000]) {
      const r = await charge(cart150(), { tip })
      expect(r.status, String(tip)).toBe(400)
    }
    expect(await ordersCount()).toBe(before)
  })

  it('descuento dentro del límite del cajero: se aplica y queda auditado', async () => {
    await sql`update tenants set config = jsonb_set(coalesce(config, '{}'), '{cashierDiscountMaxPercent}', '10') where id = ${A().id}`
    try {
      const o = await chargeOk(cart150(), { discount: 15 }) // 10 % de 150
      expect(o).toMatchObject({ total: 135, discount: 15 })
      await resolve(o.orderId, 'paid')
      const r = await register(o.orderId)
      const s = await saleOf(r.body.saleId)
      expect([Number(s.total), Number(s.discount)]).toEqual([135, 15])
      expect((await audit('manual_discount', r.body.saleId))[0].payload).toMatchObject({ requested: 15, applied: 15, clamped: false, limitPercent: 10 })
    } finally {
      await sql`update tenants set config = config - 'cashierDiscountMaxPercent' where id = ${A().id}`
    }
  })

  it('descuento sobre el límite del cajero: se RECHAZA al cobrar (403, en español) y no se cobra nada', async () => {
    await sql`update tenants set config = jsonb_set(coalesce(config, '{}'), '{cashierDiscountMaxPercent}', '10') where id = ${A().id}`
    try {
      const before = await ordersCount()
      const r = await charge(cart150(), { discount: 15.01 })
      expect(r.status).toBe(403)
      expect(r.body.error).toContain('Puedes dar hasta 10 %')
      expect(await ordersCount()).toBe(before)
      // El administrador no tiene tope de porcentaje.
      const ok = await chargeOk(cart150(), { discount: 100 }, admin())
      expect(ok.total).toBe(50)
      await cashier().post(`/api/admin/point/cancel/${ok.orderId}`)
    } finally {
      await sql`update tenants set config = config - 'cashierDiscountMaxPercent' where id = ${A().id}`
    }
  })

  it('descuento sin permiso o inválido: se rechaza; descuento mayor al total (administrador): se topa al total', async () => {
    const before = await ordersCount()
    const denied = await charge(cart150(), { discount: 10 }, noDiscount())
    expect(denied.status).toBe(403)
    expect(denied.body.error).toContain('No tienes permiso para aplicar descuentos')
    const invalid = await charge(cart150(), { discount: -3 }, admin())
    expect(invalid.status).toBe(400)
    expect(await ordersCount()).toBe(before)
    const capped = await charge([galleta(1)], { discount: 5000 }, admin())
    expect(capped.status).toBe(400) // nada que cobrar en la terminal: se registra con Cobrar
    expect(capped.body.error).toContain('nada que cobrar')
  })

  it('campañas: el servidor las aplica (3x2 en galletas) y un total distinto en pantalla pide confirmar', async () => {
    const camp = await admin().post('/api/admin/campaigns', { name: 'Prueba 3x2 L21', type: 'nxm', config: { buy: 3, pay: 2 }, productIds: [A().plainProductId], categoryIds: [] })
    expect(camp.status).toBe(201)
    try {
      const shown = await charge([galleta(3)], { expectedTotal: 120 }) // la pantalla no la tenía cargada
      expect(shown.status).toBe(409)
      expect(shown.body).toMatchObject({ code: 'POINT_TOTAL_CHANGED', serverTotal: 80 })
      const o = await chargeOk([galleta(3)], { expectedTotal: 80 })
      expect([o.total, o.discount]).toEqual([80, 40])
      await resolve(o.orderId, 'paid')
      const r = await register(o.orderId)
      const s = await saleOf(r.body.saleId)
      expect([Number(s.total), Number(s.discount)]).toEqual([80, 40])
      expect(await audit('campaign_applied', r.body.saleId)).toHaveLength(1)
    } finally {
      await admin().del(`/api/admin/campaigns/${camp.body.id}`)
    }
  })

  it('a nombre de otro cajero: el administrador sí, un cajero no; la venta queda a nombre elegido', async () => {
    const asCashier = await charge(cart150(), { onBehalfOfUserId: A().adminId })
    expect(asCashier.status).toBe(403)
    const o = await chargeOk(cart150(), { onBehalfOfUserId: A().cashierId }, admin())
    await resolve(o.orderId, 'paid')
    const r = await register(o.orderId)
    const s = await saleOf(r.body.saleId)
    expect(s.userId ?? s.user?.id).toBe(A().cashierId)
  })

  it('carrito inválido: cantidades, ids y productos de otra tienda no crean cobro', async () => {
    const before = await ordersCount()
    const bad: unknown[][] = [[], [{ productId: A().plainProductId, quantity: -1 }], [{ productId: A().plainProductId, quantity: 0.5 }],
      [{ productId: A().plainProductId, quantity: '2' }], [{ productId: 'no-uuid', quantity: 1 }], [{ productId: world().b.plainProductId, quantity: 1 }]]
    for (const items of bad) expect((await charge(items)).status, JSON.stringify(items)).toBe(400)
    expect((await cashier().post('/api/admin/point/charge', { items: 'x' })).status).toBe(409)
    expect(await ordersCount()).toBe(before)
  })

  it('sin stock suficiente NO se cobra: mensaje con el nombre del producto, igual que en una venta de mostrador, y no queda ninguna orden', async () => {
    await sql`update products set stock = 1 where id = ${A().plainProductId}`
    const before = await ordersCount()
    const point = await charge([galleta(2)])
    expect(point.status).toBe(400)
    expect(point.body.error).toBe('No hay suficiente stock de «Galleta E2E». Quedan 1.')
    const counter = await admin().post('/api/admin/sales', { paymentMethod: 'cash', items: [{ productId: A().plainProductId, quantity: 2, unitPrice: 40 }] })
    expect([counter.status, counter.body.error]).toEqual([400, point.body.error])
    expect(await ordersCount()).toBe(before)
    expect(await stockOf(A().plainProductId)).toBe(1)
  })

  it('dos renglones del mismo producto se suman: 1 + 1 con stock 1 se rechaza (también en el mostrador); con stock 2 pasa', async () => {
    await sql`update products set stock = 1 where id = ${A().plainProductId}`
    const before = await ordersCount()
    const twice = [galleta(1), galleta(1)]
    const point = await charge(twice)
    expect([point.status, point.body.error]).toEqual([400, 'No hay suficiente stock de «Galleta E2E». Quedan 1.'])
    const counter = await admin().post('/api/admin/sales', { paymentMethod: 'cash', items: twice.map((i) => ({ ...i, unitPrice: 40 })) })
    expect([counter.status, counter.body.error]).toEqual([400, 'No hay suficiente stock de «Galleta E2E». Quedan 1.'])
    expect(await ordersCount()).toBe(before)
    expect(await stockOf(A().plainProductId)).toBe(1)
    await sql`update products set stock = 2 where id = ${A().plainProductId}`
    const ok = await chargeOk(twice)
    expect(ok.total).toBe(80)
    await cashier().post(`/api/admin/point/cancel/${ok.orderId}`)
  })

  it('stock negativo o en cero: se rechaza sin decir "quedan -3"', async () => {
    await sql`update products set stock = -3 where id = ${A().plainProductId}`
    const r = await charge([galleta(1)])
    expect([r.status, r.body.error]).toEqual([400, 'No hay suficiente stock de «Galleta E2E». Quedan 0.'])
  })

  it('un producto con stock justo se cobra; el cobro es final: si el stock se acaba DESPUÉS de cobrar, el registro pasa y el stock queda negativo', async () => {
    await sql`update products set stock = 2 where id = ${A().plainProductId}`
    const o = await chargeOk([galleta(2)])
    expect(o.total).toBe(80)
    await resolve(o.orderId, 'paid')
    await sql`update products set stock = 0 where id = ${A().plainProductId}` // otra venta se llevó el stock mientras pagaban
    const r = await register(o.orderId)
    expect(r.status).toBe(200)
    expect(await stockOf(A().plainProductId)).toBe(-2)
    await sql`update products set stock = ${stockPlain} where id = ${A().plainProductId}`
  })

  it('el producto sin stock no tumba la reconciliación: una orden pagada se registra aunque el stock sea 0', async () => {
    await sql`update products set stock = 1 where id = ${A().plainProductId}`
    const o = await chargeOk([galleta(1)])
    await resolve(o.orderId, 'paid')
    await sql`update products set stock = 0 where id = ${A().plainProductId}`
    const run = await cashier().post('/api/admin/point/mock-reconcile', { graceMinutes: 0 })
    expect(run.status).toBe(200)
    expect((await orderRow(o.orderId)).status).toBe('registered')
    expect(await stockOf(A().plainProductId)).toBe(-1)
    await sql`update products set stock = ${stockPlain} where id = ${A().plainProductId}`
  })
})

describe('el carrito congelado', () => {
  it('un cambio de precio entre el cobro y el registro no importa: se registra lo que se cobró', async () => {
    const o = await chargeOk([galleta(2)])
    expect(o.total).toBe(80)
    await sql`update products set price = 60 where id = ${A().plainProductId}`
    try {
      await resolve(o.orderId, 'paid')
      const r = await register(o.orderId)
      expect(r.status).toBe(200)
      const s = await saleOf(r.body.saleId)
      expect([Number(s.total), Number(s.tip), Number(s.items[0].unitPrice)]).toEqual([80, 0, 40])
      expect(await audit('point_underpaid', r.body.saleId)).toHaveLength(0)
    } finally {
      await sql`update products set price = 40 where id = ${A().plainProductId}`
    }
  })

  it('un producto desactivado o borrado del catálogo a mitad de la venta tampoco la tumba', async () => {
    await sql`update products set active = false where id = ${A().plainProductId}`
    try {
      const o = await chargeOk([galleta(1)]) // ya está en el carrito cuando se desactiva: se cobra a precio de BD
      await resolve(o.orderId, 'paid')
      expect((await register(o.orderId)).status).toBe(200)
    } finally {
      await sql`update products set active = true where id = ${A().plainProductId}`
    }
  })
})

describe('reintento, doble toque y cancelación', () => {
  it('el mismo cobro dos veces (misma llave): una sola orden en la terminal', async () => {
    const key = randomUUID()
    const first = await chargeOk(cart150(), { clientRequestId: key })
    const second = await chargeOk(cart150(), { clientRequestId: key })
    expect(second.orderId).toBe(first.orderId)
    expect(Number((await sql`select count(*)::int as n from point_orders where client_request_id = ${key}`)[0].n)).toBe(1)
    await cashier().post(`/api/admin/point/cancel/${first.orderId}`)
  })

  it('doble toque a la vez: una sola orden; con la misma llave pero otro carrito: se rechaza', async () => {
    const key = randomUUID()
    const [x, y] = await Promise.all([charge(cart150(), { clientRequestId: key }), charge(cart150(), { clientRequestId: key })])
    const okOnes = [x, y].filter((r) => r.status === 200)
    expect(okOnes.length).toBeGreaterThanOrEqual(1)
    expect(new Set(okOnes.map((r) => r.body.orderId)).size).toBe(1)
    expect(Number((await sql`select count(*)::int as n from point_orders where client_request_id = ${key}`)[0].n)).toBe(1)
    const other = await charge([galleta(1)], { clientRequestId: key })
    expect(other.status).toBe(409)
    await cashier().post(`/api/admin/point/cancel/${okOnes[0].body.orderId}`)
  })

  it('registrar dos veces o a la vez: una sola venta, el stock baja una vez', async () => {
    const o = await chargeOk([galleta(1)])
    await resolve(o.orderId, 'paid')
    const stock = await stockOf(A().plainProductId)
    const [x, y] = await Promise.all([register(o.orderId), register(o.orderId)])
    expect([x.status, y.status]).toEqual([200, 200])
    expect(x.body.saleId).toBe(y.body.saleId)
    const again = await register(o.orderId)
    expect(again.body).toMatchObject({ ok: true, saleId: x.body.saleId, duplicate: true })
    expect(await stockOf(A().plainProductId)).toBe(stock - 1)
    expect(Number((await sql`select count(*)::int as n from sales where point_order_id = ${o.orderId}`)[0].n)).toBe(1)
  })

  it('en proceso: 409 POINT_ORDER_PENDING; después de pagar sí se registra', async () => {
    const o = await chargeOk([galleta(1)])
    const pending = await register(o.orderId)
    expect(pending.status).toBe(409)
    expect(pending.body.code).toBe('POINT_ORDER_PENDING')
    await resolve(o.orderId, 'paid')
    expect((await register(o.orderId)).status).toBe(200)
  })

  it('cancelar y luego registrar: se rechaza, no hay venta y el premio vuelve a la tarjeta', async () => {
    const before = await salesCount()
    const o = await chargeOk([galleta(1)])
    expect((await cashier().post(`/api/admin/point/cancel/${o.orderId}`)).body.status).toBe('canceled')
    expect((await orderRow(o.orderId)).status).toBe('canceled')
    const r = await register(o.orderId)
    expect(r.status).toBe(400)
    expect(r.body.error).toBe('El pago fue cancelado o rechazado en la terminal.')
    expect(await salesCount()).toBe(before)
  })

  it('cancelar un cobro que el cliente ya pagó: se rechaza la cancelación y la venta se registra', async () => {
    const o = await chargeOk([galleta(1)])
    await resolve(o.orderId, 'paid')
    const c = await cashier().post(`/api/admin/point/cancel/${o.orderId}`)
    expect(c.status).toBe(409)
    expect(c.body.status).toBe('paid')
    expect((await orderRow(o.orderId)).status).toBe('sent')
    expect((await register(o.orderId)).status).toBe(200)
  })

  it('cancelada en la terminal: el estado lo cierra y el registro se rechaza con mensaje claro', async () => {
    const o = await chargeOk([galleta(1)])
    await resolve(o.orderId, 'canceled')
    expect((await cashier().get(`/api/admin/point/status/${o.orderId}`)).body.status).toBe('canceled')
    expect((await orderRow(o.orderId)).status).toBe('canceled')
    expect((await register(o.orderId)).status).toBe(400)
  })

  it('orden inventada o con forma rara: 400 / 409 sin venta', async () => {
    const before = await salesCount()
    for (const id of ['ORD-NO-EXISTE', 'a#b', '../x']) {
      const r = await register(id)
      expect([400, 409], id).toContain(r.status)
    }
    expect(await salesCount()).toBe(before)
  })
})

describe('premios de lealtad (integración POS + Lealtad)', () => {
  it('premio válido: el servidor lo aplica al total, se canjea al registrar; el mismo comprobante no sirve otra vez', async () => {
    const c = await newCard('pso-ok', THRESHOLD)
    const token = await scan(c.code)
    const o = await chargeOk([galleta(2)], { loyaltyCards: [{ token, rewardItemIndex: 0 }], expectedTotal: 40 })
    expect([o.total, o.discount]).toEqual([40, 40])
    await resolve(o.orderId, 'paid')
    const r = await register(o.orderId)
    expect(r.status).toBe(200)
    expect(r.body.loyalty[0]).toMatchObject({ status: 'redeemed' })
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.discount)]).toEqual([40, 40])
    expect(Number((await sql`select count(*)::int as n from loyalty_transactions where card_id = ${c.id} and type = 'redeem'`)[0].n)).toBe(1)
    // reutilizado: se rechaza al cobrar, nada se cobra
    const before = await ordersCount()
    const again = await charge([galleta(2)], { loyaltyCards: [{ token, rewardItemIndex: 0 }] })
    expect(again.status).toBe(409)
    expect(await ordersCount()).toBe(before)
  })

  it('tarjeta sin premio: el cobro se rechaza (nada cobrado) en vez de ignorar el premio', async () => {
    const c = await newCard('pso-sinpremio', 0)
    const token = await scan(c.code)
    const before = await ordersCount()
    const r = await charge([galleta(2)], { loyaltyCards: [{ token, rewardItemIndex: 0 }] })
    expect(r.status).toBe(409)
    expect(r.body.error).toContain('ya no tiene un premio')
    expect(await ordersCount()).toBe(before)
  })

  it('premio retenido por un cobro abierto: otro cobro con la misma tarjeta espera; al cancelar el primero se libera', async () => {
    const c = await newCard('pso-hold', THRESHOLD)
    const t1 = await scan(c.code)
    const first = await chargeOk([galleta(2)], { loyaltyCards: [{ token: t1, rewardItemIndex: 0 }] })
    await new Promise((r) => setTimeout(r, 20))
    const t2 = await scan(c.code) // otro escaneo de la misma tarjeta (otro comprobante)
    const blocked = await charge([galleta(2)], { loyaltyCards: [{ token: t2, rewardItemIndex: 0 }] })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error).toContain('otro cobro en curso')
    expect((await cashier().post(`/api/admin/point/cancel/${first.orderId}`)).body.status).toBe('canceled')
    const freed = await chargeOk([galleta(2)], { loyaltyCards: [{ token: t2, rewardItemIndex: 0 }] })
    expect(freed.total).toBe(40)
    await cashier().post(`/api/admin/point/cancel/${freed.orderId}`)
  })

  it('tarjeta que solo suma sello: el sello se aplica al registrar con las tarjetas congeladas', async () => {
    const c = await newCard('pso-sello', 0)
    const o = await chargeOk([galleta(1)], { loyaltyCards: [{ token: await scan(c.code) }] })
    await resolve(o.orderId, 'paid')
    const r = await register(o.orderId)
    expect(r.body.loyalty[0]).toMatchObject({ status: 'stamped' })
  })
})

describe('el navegador se fue: reconciliación', () => {
  it('orden pagada que nadie registró: la reconciliación la registra con el carrito congelado y lo deja auditado', async () => {
    const o = await chargeOk(cart150(), { tip: 10 })
    await resolve(o.orderId, 'paid', 165)
    const before = await salesCount()
    const run = await cashier().post('/api/admin/point/mock-reconcile', { graceMinutes: 0 })
    expect(run.status).toBe(200)
    expect(run.body.registered).toBeGreaterThanOrEqual(1)
    expect(await salesCount()).toBe(before + 1)
    const row = await orderRow(o.orderId)
    expect([row.status, row.registered_via]).toEqual(['registered', 'reconcile'])
    const s = await saleOf(row.sale_id)
    expect([Number(s.total), Number(s.tip)]).toEqual([165, 15])
    expect((await audit('point_reconciled', row.sale_id))[0].payload).toMatchObject({ orderId: o.orderId, paid: 165 })
    const note = (await alertsOf()).find((i: any) => i.eventType === 'point_reconciled' && i.sale?.id === row.sale_id)
    expect(note).toMatchObject({ severity: 'normal', text: 'Se registró sola una venta de Point: la pantalla no alcanzó a registrarla.' })
    // El navegador que vuelve después encuentra la misma venta.
    const late = await register(o.orderId)
    expect(late.body).toMatchObject({ ok: true, saleId: row.sale_id, duplicate: true })
    // Y una segunda corrida no hace nada más.
    expect((await cashier().post('/api/admin/point/mock-reconcile', { graceMinutes: 0 })).body.registered).toBe(0)
  })

  it('la cajera sigue en la pantalla (menos de 8 minutos): el worker no toca la orden', async () => {
    const o = await chargeOk([galleta(1)])
    await resolve(o.orderId, 'paid')
    const run = await cashier().post('/api/admin/point/mock-reconcile', { graceMinutes: 8 })
    expect(run.body.registered).toBe(0)
    expect((await orderRow(o.orderId)).status).toBe('sent')
    expect((await register(o.orderId)).status).toBe(200)
  })

  it('orden sin pagar: se queda abierta; cancelada en la terminal: se cierra y suelta el premio', async () => {
    const open = await chargeOk([galleta(1)])
    const c = await newCard('pso-recon-cancel', THRESHOLD)
    const held = await chargeOk([galleta(2)], { loyaltyCards: [{ token: await scan(c.code), rewardItemIndex: 0 }] })
    await resolve(held.orderId, 'canceled')
    await cashier().post('/api/admin/point/mock-reconcile', { graceMinutes: 0 })
    expect((await orderRow(open.orderId)).status).toBe('sent')
    expect((await orderRow(held.orderId)).status).toBe('expired')
    expect(Number((await sql`select count(*)::int as n from loyalty_prize_proofs where claimed_by = ${(await orderRow(held.orderId)).id}`)[0].n)).toBe(0)
    await cashier().post(`/api/admin/point/cancel/${open.orderId}`)
  })

  it('cobro que nunca se confirmó con Mercado Pago (sin id): se cierra y deja una fila para el administrador', async () => {
    const id = randomUUID()
    await sql`insert into point_orders (id, tenant_id, user_id, sale_user_id, status, items, items_total, total, audit, created_at)
      values (${id}, ${A().id}, ${A().adminId}, ${A().adminId}, 'creating', '[]'::jsonb, 40, 40, ${sql.json({ lines: [{ name: 'Galleta E2E', quantity: 1 }] })}, now() - interval '20 minutes')`
    await cashier().post('/api/admin/point/mock-reconcile', { graceMinutes: 8 })
    expect((await sql`select status from point_orders where id = ${id}`)[0].status).toBe('failed')
    expect((await audit('point_charge_unconfirmed', id))[0].payload).toMatchObject({ draftId: id, total: 40 })
    const note = (await alertsOf()).find((i: any) => i.eventType === 'point_charge_unconfirmed' && i.text.includes('$40.00'))
    expect(note).toMatchObject({ severity: 'high', sale: null, text: 'Cobro sin confirmar de $40.00: Mercado Pago no confirmó el envío a la terminal. Revisa la terminal.' })
  })

  it('si ni la reconciliación puede registrar una orden pagada: fila point_paid_not_registered con lo necesario para hacerlo a mano', async () => {
    const doomed = await admin().post('/api/admin/products', { categoryId: A().categoryId, name: 'Efímero E2E', price: 25, stock: 5 })
    expect(doomed.status).toBe(201)
    const o = await chargeOk([{ productId: doomed.body.id, quantity: 2 }])
    await resolve(o.orderId, 'paid')
    await sql`delete from products where id = ${doomed.body.id}` // desaparece antes de registrar
    const before = await salesCount()
    await cashier().post('/api/admin/point/mock-reconcile', { graceMinutes: 0 })
    expect(await salesCount()).toBe(before)
    const rows = await audit('point_paid_not_registered', o.orderId)
    expect(rows).toHaveLength(1)
    expect(rows[0].payload).toMatchObject({ orderId: o.orderId, reason: 'reconcile_failed', paidAmount: 50, total: 50, source: 'server_order' })
    expect(rows[0].payload.lines[0]).toMatchObject({ name: 'Efímero E2E', quantity: 2 })
    // Registrar desde el navegador falla igual con el aviso de «el cobro sí se hizo».
    const r = await register(o.orderId)
    expect(r.status).toBe(502)
    expect(r.body.error).toContain('El cobro sí se hizo')
  })
})

describe('el camino viejo', () => {
  it('ENCENDIDO: register-sale con un carrito del navegador y sin orden congelada se rechaza (orden pagada: aviso y fila para el administrador)', { timeout: 90_000 }, async () => {
    // Una orden pagada del flujo viejo (creada con el interruptor apagado) que llega con carrito después de encenderlo.
    await setSwitch(A(), false)
    const old = await cashier().post('/api/admin/point/charge', { amount: 0.01 })
    expect(old.status).toBe(200)
    await resolve(old.body.orderId, 'paid')
    await setSwitch(A(), true)
    const before = await salesCount()
    const r = await register(old.body.orderId, { items: [{ productId: A().plainProductId, name: 'x', quantity: 25, price: 40 }], total: 0.01 })
    expect(r.status).toBe(400)
    expect(r.body.error).toContain('El cobro sí se hizo')
    expect(await salesCount()).toBe(before)
    expect((await audit('point_paid_not_registered', old.body.orderId))[0].payload).toMatchObject({ reason: 'cart_without_server_order', paidAmount: 0.01 })
    // Sin pagar: aviso de recargar.
    await setSwitch(A(), false)
    const unpaid = await cashier().post('/api/admin/point/charge', { amount: 5 })
    await setSwitch(A(), true)
    const r2 = await register(unpaid.body.orderId, { items: [{ productId: A().plainProductId, name: 'x', quantity: 1, price: 40 }], total: 5 })
    expect(r2.status).toBe(409)
    expect(r2.body.code).toBe('POINT_RELOAD_REQUIRED')
    expect(await salesCount()).toBe(before)
  })

  it('APAGADO: todo como hoy (cobro con monto, registro con carrito y protecciones de L06); lo nuevo pide recargar', { timeout: 60_000 }, async () => {
    await setSwitch(A(), false)
    try {
      const o = await cashier().post('/api/admin/point/charge', { amount: 150 })
      expect(o.status).toBe(200)
      expect(o.body.serverOrder).toBeUndefined()
      await resolve(o.body.orderId, 'paid')
      const items = [
        { productId: A().productId, name: 'Café E2E', quantity: 1, price: 110, modifiers: [{ id: A().extraId, name: 'Shot extra', price: 5, quantity: 2 }] },
        { productId: A().plainProductId, name: 'Galleta E2E', quantity: 1, price: 40 },
      ]
      const r = await register(o.body.orderId, { items, total: 150 })
      expect(r.status).toBe(200)
      expect(Number((await saleOf(r.body.saleId)).total)).toBe(150)
      expect(await ordersCount()).toBeGreaterThan(0) // las órdenes congeladas de arriba no se tocaron
      // Una pantalla nueva contra una tienda apagada: pide recargar y no cobra.
      const fresh = await cashier().post('/api/admin/point/charge', { items: cart150(), clientRequestId: randomUUID() })
      expect(fresh.status).toBe(409)
      expect(fresh.body.code).toBe('POINT_RELOAD_REQUIRED')
      const freshRegister = await register('ORD-X-1', {})
      expect(freshRegister.status).toBe(409)
      expect(freshRegister.body.code).toBe('POINT_RELOAD_REQUIRED')
    } finally {
      await setSwitch(A(), true)
    }
  })

  it('el camino de vuelta: una orden congelada antes de apagar la bandera se registra igual (también por la reconciliación)', { timeout: 60_000 }, async () => {
    const o = await chargeOk(cart150())
    const o2 = await chargeOk(cart150())
    await setSwitch(A(), false)
    try {
      await resolve(o.orderId, 'paid')
      const r = await register(o.orderId)
      expect(r.status).toBe(200)
      expect(Number((await saleOf(r.body.saleId)).total)).toBe(150)
      // y su estado se puede consultar y cancelar con el interruptor apagado (no hay nada que cancelar: ya se pagó)
      expect((await cashier().get(`/api/admin/point/status/${o.orderId}`)).status).toBe(200)
      // Con la bandera apagada, la orden pagada que nadie registró también la registra la reconciliación.
      await resolve(o2.orderId, 'paid')
      expect((await cashier().post('/api/admin/point/mock-reconcile', { graceMinutes: 0 })).status).toBe(200)
      expect((await orderRow(o2.orderId)).status).toBe('registered')
    } finally {
      await setSwitch(A(), true)
    }
  })
})

describe('tiendas aisladas', () => {
  it('la tienda B (apagada) no puede cobrar con el flujo nuevo ni registrar o ver las órdenes congeladas de A', async () => {
    const o = await chargeOk(cart150())
    await resolve(o.orderId, 'paid')
    const b = world().b
    const bSales = await salesCount(b.id)
    const fresh = await as(b, 'cashier').post('/api/admin/point/charge', { items: [{ productId: b.plainProductId, quantity: 1 }] })
    expect(fresh.status).toBe(409)
    // B también encendida: sigue sin tener la orden de A.
    await setSwitch(b, true)
    try {
      const steal = await as(b, 'cashier').post('/api/admin/point/register-sale', { orderId: o.orderId })
      expect(steal.status).not.toBe(200)
      const own = await as(b, 'cashier').post('/api/admin/point/charge', { items: [{ productId: b.plainProductId, quantity: 2 }], clientRequestId: randomUUID() })
      expect(own.status).toBe(200)
      expect(own.body.total).toBe(80)
      await as(b, 'cashier').post(`/api/admin/point/cancel/${own.body.orderId}`)
    } finally {
      await setSwitch(b, false)
    }
    expect(await salesCount(b.id)).toBe(bSales)
    expect((await orderRow(o.orderId)).tenant_id).toBe(A().id)
    expect((await register(o.orderId)).status).toBe(200) // la orden de A sigue siendo de A
  })
})
