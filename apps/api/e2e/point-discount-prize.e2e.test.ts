import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { as, call, publicOf, world, settleUsers } from './helpers'

// Batch L06 (DC-2, DC-9, owner decision D-4): a PAID Point order is always registered. What the browser asks for
// (manual discount, loyalty prize, tip, total) only changes HOW it is recorded: an unauthorized discount or an
// invalid/reused prize is ignored and audited, a shortfall against the server total is audited, an overpayment is tip.
// Matrix: for every path, "what the terminal charged" == "what the sale registers" (or the shortfall is audited).
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const sql = postgres(DATABASE_URL, { max: 1 })
// Same secret as the Compose API (docker-compose.yml): lets the test sign receipts.
process.env.JWT_SECRET = process.env.E2E_JWT_SECRET ?? 'dev-secret-change-in-production'
const { signScanReceipt } = await import('../src/lib/loyalty/pos-logic')

const THRESHOLD = 3
let programId = ''
let createdProgram = false
let original: any = null
let galletaPrice = 40
let stockBefore = 0 // Point sales take stock down even below zero (the charge is final): put it back for the next files
const cards: string[] = []

const cashier = () => as(world().a, 'cashier') // role "cajero": has sales.discount (limit 100 % unless the store sets one)
let noDiscountToken = '' // a seller whose role has no sales.discount (a custom role)
const noDiscount = () => ({
  post: <T = any>(path: string, body?: unknown) => call<T>('POST', path, { slug: world().a.slug, token: noDiscountToken, body: body ?? {} }),
})
const admin = () => as(world().a) // has sales.discount
const galleta = (quantity: number) => ({ productId: world().a.plainProductId, name: 'Galleta E2E', price: 40, quantity })
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

async function newCard(tag: string, points = 0) {
  const code = Array.from({ length: 8 }, () => CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]).join('')
  const [row] = await sql`insert into loyalty_cards (tenant_id, program_id, customer_name, customer_email, serial_number, member_code, auth_token, points)
    values (${world().a.id}, ${programId}, ${'Cliente ' + tag}, ${`${tag}-${randomUUID().slice(0, 8)}@loyalty-test.invalid`}, ${randomUUID()}, ${code}, ${randomUUID().replace(/-/g, '')}, ${points})
    returning id, member_code`
  cards.push(row.id)
  return { id: row.id as string, code: row.member_code as string }
}
async function scan(code: string) {
  const r = await cashier().post('/api/admin/pos/loyalty/scan', { code })
  expect(r.status).toBe(200)
  return r.body.token as string
}
async function charge(amount: number) {
  const r = await cashier().post('/api/admin/point/charge', { amount })
  expect(r.status).toBe(200)
  const orderId = r.body.orderId as string
  const p = await cashier().post(`/api/admin/point/mock-resolve/${orderId}`, { outcome: 'paid' })
  expect(p.status).toBe(200)
  return orderId
}
/** The terminal charges `paid`; the browser then registers `items` with whatever it claims. */
async function pay(paid: number, items: unknown[], body: Record<string, unknown> = {}, who: Pick<ReturnType<typeof cashier>, 'post'> = cashier()) {
  const orderId = await charge(paid)
  const r = await who.post('/api/admin/point/register-sale', { orderId, items, total: paid, ...body })
  return { orderId, r }
}
async function saleOf(id: string) {
  const r = await admin().get(`/api/admin/sales/${id}`)
  expect(r.status).toBe(200)
  return r.body
}
async function audit(eventType: string, saleId: string) {
  const r = await admin().get(`/api/admin/audit?eventType=${eventType}&limit=200`)
  expect(r.status).toBe(200)
  return (r.body as any[]).filter((a) => a.entityId === saleId)
}
const redemptions = async (id: string) => Number((await sql`select count(*)::int as n from loyalty_transactions where card_id = ${id} and type = 'redeem'`)[0].n)

beforeAll(async () => {
  const a = world().a
  const [role] = await sql`insert into roles (tenant_id, name, permissions) values (${a.id}, 'e2e-point-sin-descuento', ${sql.json(['sales.create'])}) returning id`
  const email = `point-sin-descuento-${Date.now().toString(36)}@${a.slug}.invalid`
  const created: any = await admin().post('/api/admin/users', { email, password: 'E2e-Test-Pass1!', roleId: role.id })
  expect(created.status).toBe(201)
  await settleUsers({ email })
  const login: any = await call('POST', '/api/auth/login', { slug: a.slug, body: { email, password: 'E2e-Test-Pass1!' } })
  expect(login.status).toBe(200)
  noDiscountToken = login.body.accessToken
  stockBefore = Number((await sql`select stock from products where id = ${world().a.plainProductId}`)[0].stock)
  await sql`update tenants set config = jsonb_set(coalesce(config, '{}'), '{modules,loyalty}', 'true') where id = ${world().a.id}`
  const [p] = await sql`select * from loyalty_programs where tenant_id = ${world().a.id} order by created_at limit 1`
  if (p) {
    programId = p.id; original = p
    await sql`update loyalty_programs set active = true, max_scans_per_day = 1, points_per_visit = 1, reward_threshold = ${THRESHOLD}, reward_description = 'Galleta gratis' where id = ${programId}`
  } else {
    const c = await admin().post('/api/admin/loyalty/programs', { name: 'Point E2E', pointsPerVisit: 1, welcomePoints: 0, maxScansPerDay: 1, rewardThreshold: THRESHOLD, rewardDescription: 'Galleta gratis' })
    expect(c.status).toBe(201)
    programId = c.body.id; createdProgram = true
  }
})
afterAll(async () => {
  await sql`update products set stock = ${stockBefore} where id = ${world().a.plainProductId}`
  if (galletaPrice !== 40) await sql`update products set price = 40 where id = ${world().a.plainProductId}`
  if (cards.length) {
    await sql`delete from sales where id in (select sale_id from sale_loyalty_cards where card_id in ${sql(cards)})`
    await sql`delete from loyalty_cards where id in ${sql(cards)}`
  }
  if (createdProgram) await sql`delete from loyalty_programs where id = ${programId}`
  else if (original) {
    await sql`update loyalty_programs set active = ${original.active}, max_scans_per_day = ${original.max_scans_per_day}, points_per_visit = ${original.points_per_visit},
      reward_threshold = ${original.reward_threshold}, reward_description = ${original.reward_description} where id = ${programId}`
  }
  await sql.end()
})

describe('Point: descuento manual (DC-2, D-4)', () => {
  it('sin descuento: lo cobrado es el total registrado', async () => {
    const { r } = await pay(80, [galleta(2)])
    expect(r.status).toBe(200)
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.discount), Number(s.tip)]).toEqual([80, 0, 0])
    expect(await audit('point_underpaid', r.body.saleId)).toHaveLength(0)
  })

  it('descuento con permiso (administrador): se respeta, lo cobrado es el total registrado y queda auditado', async () => {
    const { r } = await pay(50, [galleta(2)], { discount: 30 }, admin())
    expect(r.status).toBe(200)
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.discount), Number(s.tip)]).toEqual([50, 30, 0])
    expect((await audit('manual_discount', r.body.saleId))[0].payload).toMatchObject({ requested: 30, applied: 30, clamped: false })
    expect(await audit('point_underpaid', r.body.saleId)).toHaveLength(0)
  })

  it('descuento SIN permiso (rol sin sales.discount): se registra igual, sin el descuento, la diferencia queda auditada', async () => {
    const { r } = await pay(50, [galleta(2)], { discount: 30 }, noDiscount())
    expect(r.status).toBe(200)
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.discount), Number(s.tip)]).toEqual([80, 0, 0])
    expect((await audit('point_discount_ignored', r.body.saleId))[0].payload).toMatchObject({ requested: 30, applied: 0, reason: 'user_without_sales_discount' })
    expect((await audit('point_underpaid', r.body.saleId))[0].payload).toMatchObject({ paid: 50, shortfall: 30, causes: ['discount_ignored'] })
    expect(await audit('manual_discount', r.body.saleId)).toHaveLength(0)
  })

  it('el ataque: $0.01 cobrado por la mercancía con un descuento de $5,000 se registra al total real', async () => {
    const { r } = await pay(0.01, [galleta(3)], { discount: 5000 }, noDiscount())
    expect(r.status).toBe(200)
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.discount)]).toEqual([120, 0])
    expect((await audit('point_underpaid', r.body.saleId))[0].payload).toMatchObject({ paid: 0.01, shortfall: 119.99 })
  })

  it('descuento mayor al total con permiso: se topa al total y lo cobrado de más es propina (nunca total negativo)', async () => {
    const { r } = await pay(5, [galleta(1)], { discount: 5000 }, admin())
    expect(r.status).toBe(200)
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.discount), Number(s.tip)]).toEqual([5, 40, 5])
    expect((await audit('manual_discount', r.body.saleId))[0].payload).toMatchObject({ requested: 5000, applied: 40, clamped: true })
  })

  it('descuento negativo, texto o nulo: no rompe el registro de una orden pagada', async () => {
    for (const bad of [-20, 'abc', null, { x: 1 }]) {
      const { r } = await pay(40, [galleta(1)], { discount: bad }, admin())
      expect(r.status, JSON.stringify(bad)).toBe(200)
      const s = await saleOf(r.body.saleId)
      expect([Number(s.total), Number(s.discount)]).toEqual([40, 0])
    }
  })
})

describe('Point: cobro final, propina y campañas (DC-9)', () => {
  it('cobro de más (propina del recordatorio + propina de la terminal): todo lo cobrado queda registrado', async () => {
    const { r } = await pay(95, [galleta(2)], { tip: 10 })
    expect(r.status).toBe(200)
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.tip)]).toEqual([95, 15])
  })

  it('con campaña 3x2: lo cobrado (80) es el total y el servidor aplica el mismo descuento', async () => {
    const camp = await admin().post('/api/admin/campaigns', {
      name: 'Prueba 3x2 L06', type: 'nxm', config: { buy: 3, pay: 2 }, productIds: [world().a.plainProductId], categoryIds: [],
    })
    expect(camp.status).toBe(201)
    try {
      const exact = await pay(80, [galleta(3)])
      const s = await saleOf(exact.r.body.saleId)
      expect([Number(s.total), Number(s.discount), Number(s.tip)]).toEqual([80, 40, 0])
      // el navegador no la aplicó (campañas sin cargar): cobró 120, el servidor la aplica y lo demás es propina
      const noCampaign = await pay(120, [galleta(3)])
      const s2 = await saleOf(noCampaign.r.body.saleId)
      expect([Number(s2.total), Number(s2.discount), Number(s2.tip)]).toEqual([120, 40, 40])
    } finally {
      await admin().del(`/api/admin/campaigns/${camp.body.id}`)
    }
  })

  it('el precio sube a mitad de la venta: el cobro ya hecho se registra al precio nuevo y queda auditado', async () => {
    galletaPrice = 60
    await sql`update products set price = 60 where id = ${world().a.plainProductId}`
    try {
      const { r } = await pay(40, [galleta(1)])
      expect(r.status).toBe(200)
      const s = await saleOf(r.body.saleId)
      expect([Number(s.total), Number(s.tip)]).toEqual([60, 0])
      expect((await audit('point_underpaid', r.body.saleId))[0].payload).toMatchObject({ paid: 40, shortfall: 20 })
    } finally {
      await sql`update products set price = 40 where id = ${world().a.plainProductId}`
      galletaPrice = 40
    }
  })

  it('producto de otra tienda sigue rechazado con el mensaje de «el cobro sí se hizo»', async () => {
    const { r } = await pay(40, [{ productId: world().b.plainProductId, name: 'x', price: 40, quantity: 1 }])
    expect(r.status).toBe(400)
    expect(r.body.error).toContain('El cobro sí se hizo')
  })

  it('/api/public/campaigns?withDay=1 trae el día del servidor; sin el parámetro sigue siendo un arreglo', async () => {
    const withDay = await publicOf(world().a).get('/api/public/campaigns?withDay=1')
    expect(withDay.status).toBe(200)
    expect(Array.isArray(withDay.body.campaigns)).toBe(true)
    const tz = process.env.E2E_BUSINESS_TIMEZONE ?? 'America/Mexico_City'
    const expected = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(new Date().toLocaleDateString('en-US', { timeZone: tz, weekday: 'short' }))
    // una corrida que cruza la medianoche podría diferir un día: se acepta el día siguiente
    expect([expected, (expected + 1) % 7]).toContain(withDay.body.dayOfWeek)
    const plain = await publicOf(world().a).get('/api/public/campaigns')
    expect(Array.isArray(plain.body)).toBe(true)
  })
})

describe('Point: premio de lealtad (DC-2, D-4)', () => {
  it('premio válido: se canjea, lo cobrado (40) es el total registrado y la tarjeta queda en cero', async () => {
    const c = await newCard('point-prize-ok', THRESHOLD)
    const { r } = await pay(40, [galleta(2)], { loyaltyCards: [{ token: await scan(c.code), rewardItemIndex: 0 }] })
    expect(r.status).toBe(200)
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.discount), Number(s.tip)]).toEqual([40, 40, 0])
    expect(r.body.loyalty[0]).toMatchObject({ status: 'redeemed' })
    expect(await redemptions(c.id)).toBe(1)
    expect(await audit('point_prize_ignored', r.body.saleId)).toHaveLength(0)
    expect(await audit('point_underpaid', r.body.saleId)).toHaveLength(0)
  })

  it('tarjeta con 0 puntos «canjeando»: el premio se ignora, se cobra el total real y queda auditado', async () => {
    const c = await newCard('point-prize-empty', 0)
    const { r } = await pay(40, [galleta(2)], { loyaltyCards: [{ token: await scan(c.code), rewardItemIndex: 0 }] })
    expect(r.status).toBe(200)
    const s = await saleOf(r.body.saleId)
    expect([Number(s.total), Number(s.discount)]).toEqual([80, 0])
    expect((await audit('point_prize_ignored', r.body.saleId))[0].payload).toMatchObject({ requested: 1, applied: 0, cards: [{ cardId: c.id, reason: 'no_prize' }] })
    expect((await audit('point_underpaid', r.body.saleId))[0].payload).toMatchObject({ shortfall: 40, causes: ['prize_ignored'] })
    expect(await redemptions(c.id)).toBe(0) // la tarjeta, sin premio, queda como una tarjeta normal (suma su sello)
  })

  it('el mismo comprobante QR dos veces: la segunda venta no recibe el premio', async () => {
    const c = await newCard('point-prize-reuse', THRESHOLD)
    const token = await scan(c.code)
    const first = await pay(40, [galleta(2)], { loyaltyCards: [{ token, rewardItemIndex: 0 }] })
    expect(Number((await saleOf(first.r.body.saleId)).discount)).toBe(40)
    await sql`update loyalty_cards set points = ${THRESHOLD} where id = ${c.id}` // la tarjeta vuelve a tener premio
    const second = await pay(40, [galleta(2)], { loyaltyCards: [{ token, rewardItemIndex: 0 }] })
    expect(second.r.status).toBe(200)
    const s = await saleOf(second.r.body.saleId)
    expect([Number(s.total), Number(s.discount)]).toEqual([80, 0])
    expect((await audit('point_prize_ignored', second.r.body.saleId))[0].payload.cards).toEqual([{ cardId: c.id, reason: 'proof_reused' }])
    expect(await redemptions(c.id)).toBe(1) // el premio no se gastó dos veces
  })

  it('reintento de la MISMA orden con el premio: es la misma venta, no se pierde ni se cuenta dos veces', async () => {
    const c = await newCard('point-prize-retry', THRESHOLD)
    const body = { loyaltyCards: [{ token: await scan(c.code), rewardItemIndex: 0 }] }
    const { orderId, r } = await pay(40, [galleta(2)], body)
    const again = await cashier().post('/api/admin/point/register-sale', { orderId, items: [galleta(2)], total: 40, ...body })
    expect(again.body).toMatchObject({ ok: true, saleId: r.body.saleId, duplicate: true })
  })

  it('comprobante de otra tienda o con firma falsa: se ignora el premio y se registra la venta', async () => {
    const c = await newCard('point-prize-foreign', THRESHOLD)
    const foreign = signScanReceipt({ t: world().b.id, c: c.id, v: 'qr', r: true, s: Date.now() })
    const forged = (await scan(c.code)).slice(0, -3) + 'abc'
    for (const token of [foreign, forged]) {
      const { r } = await pay(40, [galleta(2)], { loyaltyCards: [{ token, rewardItemIndex: 0 }] })
      expect(r.status).toBe(200)
      const s = await saleOf(r.body.saleId)
      expect([Number(s.total), Number(s.discount)]).toEqual([80, 0])
      expect((await audit('point_prize_ignored', r.body.saleId))[0].payload).toMatchObject({ requested: 1, applied: 0 })
    }
    expect(await redemptions(c.id)).toBe(0)
  })

  it('comprobante de celular (sin QR) o producto que no está en la venta: premio ignorado, venta registrada', async () => {
    const c = await newCard('point-prize-phone', THRESHOLD)
    const phone = await cashier().post('/api/admin/pos/loyalty/scan', { cardId: c.id, via: 'phone' })
    const a = await pay(40, [galleta(2)], { loyaltyCards: [{ token: phone.body.token, rewardItemIndex: 0 }] })
    expect(a.r.status).toBe(200)
    expect(Number((await saleOf(a.r.body.saleId)).discount)).toBe(0)
    const b = await pay(40, [galleta(2)], { loyaltyCards: [{ token: await scan(c.code), rewardItemIndex: 7 }] })
    expect(b.r.status).toBe(200)
    expect(Number((await saleOf(b.r.body.saleId)).discount)).toBe(0)
    expect(await redemptions(c.id)).toBe(0)
  })

  it('la lista de tarjetas con basura (null, texto) no tira el registro de una orden pagada', async () => {
    const { r } = await pay(80, [galleta(2)], { loyaltyCards: [null, 'x', 5, { token: 123 }, {}] })
    expect(r.status).toBe(200)
    const none = await pay(80, [galleta(2)], { loyaltyCards: 'abc' })
    expect(none.r.status).toBe(200)
  })

  it('el mismo comprobante en 5 ventas a la vez: solo una recibe el premio', async () => {
    const c = await newCard('point-prize-race', THRESHOLD)
    const body = { loyaltyCards: [{ token: await scan(c.code), rewardItemIndex: 0 }] }
    const orders = await Promise.all([1, 2, 3, 4, 5].map(() => charge(40)))
    const results = await Promise.all(orders.map((orderId) =>
      cashier().post('/api/admin/point/register-sale', { orderId, items: [galleta(2)], total: 40, ...body })))
    expect(results.map((x) => x.status)).toEqual([200, 200, 200, 200, 200])
    const sales = await Promise.all(results.map((x) => saleOf(x.body.saleId)))
    expect(sales.filter((s) => Number(s.discount) === 40)).toHaveLength(1)
    expect(sales.filter((s) => Number(s.discount) === 0 && Number(s.total) === 80)).toHaveLength(4)
    const [{ n }] = await sql`select count(*)::int as n from loyalty_prize_proofs where card_id = ${c.id}`
    expect(n).toBe(1)
    expect(await redemptions(c.id)).toBe(1)
  })
})
