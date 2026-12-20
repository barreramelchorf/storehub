import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import {
  zonedWallClockToUtc, wallClockOf, CASHBACK_SPEND_ONLY, CARD_TYPES_ADDON_REMOVED, LOYALTY_NOT_CONTRACTED, LOYALTY_NOT_CONTRACTED_CODE,
} from '@storehub/schemas'
import { call, as, fakeCustomer, publicOf, settleUsers } from './helpers'
import type { Store } from './helpers'

// MO-2 / MO-3 (batch L03): what a store can still do with Loyalty OFF, and that nothing sends or adds value.
// Decision D-1: read-only plus spending what the customer already has. Block/unblock stay open (a stolen card must be
// blockable); void and revert are closed; a balance correction may only TAKE money off. The auditors' probes p3 (turn off, then
// try everything, the worker) and p6 (money operations after turning off) are converted here, with the full cycle
// "use, turn off, turn on" on ONE store, the real worker for the scheduled tick, and the real code of the jobs for the rest.

const PLATFORM_KEY = process.env.E2E_PLATFORM_KEY ?? 'dev-platform-key-not-a-secret'
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PASSWORD = 'E2e-Test-Pass1!'
const sql = postgres(DATABASE_URL, { max: 1 })
const platform = (method: string, path: string, body?: unknown) => call(method, path, { headers: { 'x-platform-key': PLATFORM_KEY }, body })
const REFUSAL = { error: LOYALTY_NOT_CONTRACTED, code: LOYALTY_NOT_CONTRACTED_CODE }
const YESTERDAY = new Date(Date.now() - 86_400_000).toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' })

interface TestStore extends Store { productPriceOfPlain: number }
const stamp = Date.now().toString(36)
let store: TestStore
let adminUserId = ''
let jobs: typeof import('../src/lib/loyalty/campaigns')
let notices: typeof import('../src/lib/loyalty/scheduled-notices')
const created: string[] = []
const TZ = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
// The notices tick scans every store of the database. It runs "at 00:30 today" so only programs whose send hour is 0 (the one of
// this file) are due, and what it logs for other stores is removed again: other files' notice tests must find their data untouched.
const tickAt = () => zonedWallClockToUtc(wallClockOf(new Date(), TZ).date, '00:30', TZ)!
async function tick() {
  const queued: string[] = []
  await notices.runNoticesTick({ now: tickAt(), enqueue: async (j) => { queued.push(j.logId) } })
  const mine: string[] = []
  const others: string[] = []
  for (const id of queued) ((await sql`select tenant_id from loyalty_notice_log where id = ${id}`)[0].tenant_id === store.id ? mine : others).push(id)
  if (others.length) await sql`delete from loyalty_notice_log where id in ${sql(others)}`
  return mine
}

const admin = () => as(store)
const cashier = () => as(store, 'cashier')
const setLoyalty = async (on: boolean, addons = on) => {
  const r = await platform('PUT', `/api/platform/tenants/${store.id}`, { loyaltyEnabled: on, multiProgramEnabled: addons, cardTypesEnabled: addons })
  expect(r.status).toBe(200)
}
const setCardTypes = async (on: boolean) => expect((await platform('PUT', `/api/platform/tenants/${store.id}`, { cardTypesEnabled: on })).status).toBe(200)

async function makeStore(tag: string): Promise<TestStore> {
  const slug = `e2e-off-${tag}-${stamp}`
  const adminEmail = `admin@${slug}.invalid`
  const r = await platform('POST', '/api/platform/tenants', { name: `E2E off ${tag}`, slug, adminEmail, adminPassword: PASSWORD, products: ['pos', 'loyalty'] })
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
  expect((await call('POST', '/api/admin/users', { slug, token: adminToken, body: { email: cashierEmail, password: PASSWORD, roleId: roles.body.find((x: any) => x.name === 'cajero').id } })).status).toBe(201)
  await settleUsers({ email: cashierEmail })
  const s = { id: r.body.tenant.id, slug, adminToken, cashierToken: await login(cashierEmail) } as TestStore
  const cat = await call('POST', '/api/admin/categories', { slug, token: adminToken, body: { name: 'Bebidas' } })
  const prod = await call('POST', '/api/admin/products', { slug, token: adminToken, body: { categoryId: cat.body.id, name: 'Café', price: 40, stock: 500 } })
  expect(prod.status).toBe(201)
  s.plainProductId = prod.body.id
  s.productPriceOfPlain = 40
  return s
}

// Programs and cards of the store (filled by the first describe, used by all).
const prog: Record<string, string> = {}
const card: Record<string, { id: string; code: string }> = {}
const cents = async (id: string) => Number((await sql`select balance_cents from loyalty_cards where id = ${id}`)[0].balance_cents)
const status = async (id: string) => (await sql`select status from loyalty_cards where id = ${id}`)[0].status as string
const codeOf = async (id: string) => (await sql`select member_code from loyalty_cards where id = ${id}`)[0].member_code as string
const movements = async () => Number((await sql`select count(*)::int as n from loyalty_transactions where tenant_id = ${store.id}`)[0].n)
async function installOnIphone(cardId: string) {
  await sql`insert into apple_pass_registrations (card_id, device_library_id, push_token) values (${cardId}, ${'dev-' + randomUUID()}, ${'tok-' + randomUUID()})`
}
async function insertCampaign(v: { message: string; status: string; programId: string; scheduledAt?: Date | null; claimedAt?: Date | null }) {
  const [r] = await sql`insert into loyalty_campaigns (tenant_id, program_id, message, status, scheduled_at, claimed_at, created_by)
    values (${store.id}, ${v.programId}, ${v.message}, ${v.status}, ${v.scheduledAt ?? null}, ${v.claimedAt ?? null}, ${adminUserId}) returning id`
  return r.id as string
}
const campaign = async (id: string) => (await sql`select status, sent_count, cancel_reason from loyalty_campaigns where id = ${id}`)[0]
const offersWritten = async (programId: string) => Number((await sql`select count(*)::int as n from loyalty_cards where program_id = ${programId} and current_offer is not null`)[0].n)
async function waitFor(fn: () => Promise<boolean>, seconds = 170) {
  for (let i = 0; i < seconds; i++) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 1000)) }
  return false
}
const operate = (who: 'admin' | 'cashier', body: Record<string, unknown>) => as(store, who).post('/api/admin/loyalty/operate', { requestId: randomUUID(), ...body })

beforeAll(async () => {
  process.env.DATABASE_URL ??= DATABASE_URL
  process.env.JWT_SECRET ??= 'dev-secret-change-in-production'
  jobs = await import('../src/lib/loyalty/campaigns')
  notices = await import('../src/lib/loyalty/scheduled-notices')
  store = await makeStore('cycle')
  adminUserId = (await sql`select id from users where tenant_id = ${store.id} order by created_at limit 1`)[0].id
  await setLoyalty(true)
}, 90_000)

afterAll(async () => {
  for (const id of created) {
    for (const q of [
      sql`delete from sale_loyalty_cards where tenant_id = ${id}`, sql`delete from sales where tenant_id = ${id}`,
      sql`delete from loyalty_notice_log where tenant_id = ${id}`, sql`delete from loyalty_campaigns where tenant_id = ${id}`,
      sql`delete from loyalty_transactions where tenant_id = ${id}`, sql`delete from loyalty_cards where tenant_id = ${id}`,
      sql`delete from loyalty_programs where tenant_id = ${id}`,
    ]) await q.catch(() => {})
    await sql`delete from tenants where id = ${id}`.catch(() => {})
  }
  await sql.end()
})

describe('1. con Lealtad encendida (la forma de Xalli): todo funciona y se arma lo que se usará después', () => {
  it('programas de sellos, regalo, cashback, cupón y descuento, y una tarjeta de cada uno', async () => {
    const mk = async (key: string, body: Record<string, unknown>) => {
      const r = await admin().post('/api/admin/loyalty/programs', body)
      expect(r.status, `${key}: ${JSON.stringify(r.body)}`).toBe(201)
      prog[key] = r.body.id
    }
    await mk('stamps', {
      name: 'Café', pointsPerVisit: 1, welcomePoints: 0, maxScansPerDay: 5, rewardThreshold: 3, rewardDescription: 'Café gratis',
      notifications: { sendHour: 0, birthday: { enabled: true, message: '¡Feliz cumpleaños, {nombre}!' } },
    })
    await setLoyalty(true, true)
    await mk('gift', { name: 'Regalo', cardType: 'gift', typeConfig: {} })
    await mk('cashback', { name: 'Cashback', cardType: 'cashback', typeConfig: { percentBp: 500 } })
    await mk('coupon', { name: 'Cupón', cardType: 'coupon', typeConfig: { description: '2x1' } })
    await mk('discount', { name: 'Descuento', cardType: 'discount', typeConfig: { percentBp: 1000, enrollment: 'staff' } })

    const enroll = async (key: string, programId: string) => {
      const e = await publicOf(store).post('/api/public/loyalty/enroll', { ...fakeCustomer(key), programId })
      expect(e.status, `${key}: ${JSON.stringify(e.body)}`).toBe(201)
      card[key] = { id: e.body.cardId, code: await codeOf(e.body.cardId) }
    }
    await enroll('stamps', prog.stamps)
    await enroll('cashback', prog.cashback)
    await enroll('coupon', prog.coupon)
    const sold = await admin().post('/api/admin/loyalty/gift-cards', { programId: prog.gift, requestId: randomUUID(), amount: 300, customerName: 'Regalo E2E' })
    expect(sold.status, JSON.stringify(sold.body)).toBe(201)
    card.gift = { id: sold.body.card.id, code: await codeOf(sold.body.card.id) }
    const disc = await admin().post('/api/admin/loyalty/discount-cards', { programId: prog.discount, requestId: randomUUID(), customerName: 'Descuento E2E' })
    expect(disc.status, JSON.stringify(disc.body)).toBe(201)
    card.discount = { id: disc.body.card.id, code: await codeOf(disc.body.card.id) }
    await sql`update loyalty_cards set points = 3 where id = ${card.stamps.id}`
    for (const k of Object.keys(card)) await installOnIphone(card[k].id)
  }, 60_000)

  it('un abono positivo al cashback y una compra de cashback suman saldo; el descuento se usa', async () => {
    expect((await admin().post(`/api/admin/loyalty/cards/${card.cashback.id}/balance-adjust`, { amount: '100', note: 'alta' })).status).toBe(200)
    expect(await cents(card.cashback.id)).toBe(10_000)
    const earn = await operate('cashier', { code: card.cashback.code, op: 'purchase', amount: '100' })
    expect(earn.status, JSON.stringify(earn.body)).toBe(200)
    expect(earn.body.operation.earnedCents).toBe(500)
    expect(await cents(card.cashback.id)).toBe(10_500)
    expect((await operate('cashier', { code: card.discount.code, op: 'discount' })).status).toBe(200)
  })

  it('el escáner suma una visita (sello) y la API dice que la tienda no está en modo de solo lectura', async () => {
    expect((await cashier().post('/api/admin/loyalty/scan', { cardId: card.coupon.code })).status).toBe(200)
    expect((await admin().get('/api/admin/loyalty/access')).body).toEqual({ loyaltyReadOnly: false })
  })
})

describe('2. Lealtad apagada desde la plataforma (como los sondeos p3 y p6 de la auditoría)', () => {
  let before = { gift: 0, cashback: 0, points: 0, movements: 0 }
  beforeAll(async () => {
    await setLoyalty(false)
    before = { gift: await cents(card.gift.id), cashback: await cents(card.cashback.id), points: Number((await sql`select points from loyalty_cards where id = ${card.stamps.id}`)[0].points), movements: await movements() }
  })

  it('el panel sabe que debe abrir en solo lectura (la tienda tiene programas) y el cajero también lo sabe', async () => {
    expect((await admin().get('/api/admin/loyalty/access')).body).toEqual({ loyaltyReadOnly: true })
    expect((await cashier().get('/api/admin/loyalty/access')).body).toEqual({ loyaltyReadOnly: true })
    expect((await call('GET', '/api/admin/loyalty/access', { slug: store.slug })).status).toBe(401)
  })

  it('se puede gastar lo que el cliente ya tiene: saldo de regalo, cupón y premio ganado', async () => {
    const spend = await operate('cashier', { code: card.gift.code, op: 'spend', amount: '20' })
    expect(spend.status, JSON.stringify(spend.body)).toBe(200)
    expect(await cents(card.gift.id)).toBe(before.gift - 2000)
    const coupon = await operate('cashier', { code: card.coupon.code, op: 'coupon' })
    expect(coupon.status, JSON.stringify(coupon.body)).toBe(200)
    const redeem = await cashier().post('/api/admin/loyalty/redeem', { code: card.stamps.code, requestId: randomUUID() })
    expect(redeem.status, JSON.stringify(redeem.body)).toBe(200)
    expect(Number((await sql`select points from loyalty_cards where id = ${card.stamps.id}`)[0].points)).toBe(before.points - 3)
  })

  it('cashback: gastar saldo en una compra sí; ganar cashback nuevo no (el saldo baja y no sube)', async () => {
    const paid = await operate('cashier', { code: card.cashback.code, op: 'purchase', amount: '100', useBalance: '30' })
    expect(paid.status, JSON.stringify(paid.body)).toBe(200)
    expect(paid.body.operation).toMatchObject({ usedCents: 3000, earnedCents: 0 })
    expect(await cents(card.cashback.id)).toBe(before.cashback - 3000)
    const noSpend = await operate('cashier', { code: card.cashback.code, op: 'purchase', amount: '100' })
    expect(noSpend).toMatchObject({ status: 409, body: { error: CASHBACK_SPEND_ONLY } })
    expect(await cents(card.cashback.id)).toBe(before.cashback - 3000)
  })

  it('el descuento no se usa (cada uso es un beneficio nuevo, no un saldo)', async () => {
    const used = (await sql`select count(*)::int as n from loyalty_transactions where card_id = ${card.discount.id} and type = 'discount_use'`)[0].n
    expect(await operate('cashier', { code: card.discount.code, op: 'discount' })).toMatchObject({ status: 403, body: REFUSAL })
    expect((await sql`select count(*)::int as n from loyalty_transactions where card_id = ${card.discount.id} and type = 'discount_use'`)[0].n).toBe(used)
  })

  it('bloquear y desbloquear una tarjeta sigue permitido (protege al cliente); lo pide loyalty.manage', async () => {
    expect((await admin().post(`/api/admin/loyalty/cards/${card.gift.id}/block`, {})).status).toBe(200)
    expect(await status(card.gift.id)).toBe('blocked')
    // A blocked card spends nothing.
    expect((await operate('cashier', { code: card.gift.code, op: 'spend', amount: '1' })).status).toBe(409)
    expect((await admin().post(`/api/admin/loyalty/cards/${card.gift.id}/unblock`, {})).status).toBe(200)
    expect(await status(card.gift.id)).toBe('active')
    expect((await cashier().post(`/api/admin/loyalty/cards/${card.gift.id}/block`, {})).status).toBe(403)
    expect(await status(card.gift.id)).toBe('active')
  })

  it('anular una tarjeta y revertir un movimiento siguen cerrados (cambian valor)', async () => {
    const [move] = await sql`select id from loyalty_transactions where card_id = ${card.gift.id} and type = 'spend' limit 1`
    const bal = await cents(card.gift.id)
    expect(await admin().post(`/api/admin/loyalty/cards/${card.gift.id}/void`, { balance: { reason: 'refunded' } })).toMatchObject({ status: 403, body: REFUSAL })
    expect(await admin().post(`/api/admin/loyalty/movements/${move.id}/reverse`, { note: 'prueba' })).toMatchObject({ status: 403, body: REFUSAL })
    expect(await status(card.gift.id)).toBe('active')
    expect(await cents(card.gift.id)).toBe(bal)
  })

  it('ajuste de saldo: el positivo se rechaza; el negativo (corrección que quita dinero) pasa y nunca deja saldo negativo', async () => {
    const bal = await cents(card.gift.id)
    expect(await admin().post(`/api/admin/loyalty/cards/${card.gift.id}/balance-adjust`, { amount: '5', note: 'suma' })).toMatchObject({ status: 403, body: REFUSAL })
    expect(await cents(card.gift.id)).toBe(bal)
    const minus = await admin().post(`/api/admin/loyalty/cards/${card.gift.id}/balance-adjust`, { amount: '-5', note: 'corrección' })
    expect(minus.status, JSON.stringify(minus.body)).toBe(200)
    expect(await cents(card.gift.id)).toBe(bal - 500)
    expect((await admin().post(`/api/admin/loyalty/cards/${card.gift.id}/balance-adjust`, { amount: '-100000', note: 'de más' })).status).toBe(409)
    expect(await cents(card.gift.id)).toBe(bal - 500)
  })

  it('lo que suma valor sigue cerrado: escáner, recarga, venta, ajuste de puntos, vencimiento, campañas y programas', async () => {
    const m0 = await movements()
    for (const [m, path, body] of [
      ['POST', '/api/admin/loyalty/scan', { cardId: card.coupon.code }],
      ['POST', `/api/admin/loyalty/cards/${card.gift.id}/topup`, { requestId: randomUUID(), amount: 10 }],
      ['POST', '/api/admin/loyalty/gift-cards', { programId: prog.gift, requestId: randomUUID(), amount: 50 }],
      ['POST', `/api/admin/loyalty/cards/${card.stamps.id}/adjust`, { points: 5, note: 'prueba' }],
      ['POST', `/api/admin/loyalty/programs/${prog.gift}/expiry`, { date: '2030-01-01' }],
      ['POST', '/api/admin/loyalty/campaigns', { programId: prog.stamps, message: 'Oferta con Lealtad apagada' }],
      ['POST', '/api/admin/loyalty/programs', { name: 'Otro' }],
      ['PUT', `/api/admin/loyalty/programs/${prog.stamps}`, { name: 'Cambiado' }],
      ['POST', '/api/admin/pos/loyalty/scan', { code: card.stamps.code }],
    ] as const) {
      expect(await call(m, path, { slug: store.slug, token: store.adminToken, body }), `${m} ${path}`).toMatchObject({ status: 403, body: REFUSAL })
    }
    expect((await sql`select count(*)::int as n from loyalty_campaigns where tenant_id = ${store.id}`)[0].n).toBe(0)
    expect(await movements() - m0).toBe(0)
  })

  it('el escáner de solo lectura muestra la tarjeta sin sumar nada y responde por tipo de tarjeta', async () => {
    const m0 = await movements()
    const pts = Number((await sql`select points from loyalty_cards where id = ${card.stamps.id}`)[0].points)
    const stamps = await cashier().post('/api/admin/loyalty/lookup', { cardId: card.stamps.code, via: 'qr' })
    expect(stamps.status, JSON.stringify(stamps.body)).toBe(200)
    expect(stamps.body).toMatchObject({ lookupOnly: true, earned: 0, card: { points: pts } })
    const gift = await cashier().post('/api/admin/loyalty/lookup', { cardId: card.gift.code, via: 'qr' })
    expect(gift.body).toMatchObject({ needsInput: true, cardType: 'gift', spendOnly: true, canSpend: true })
    const byPhone = await cashier().post('/api/admin/loyalty/lookup', { cardId: card.gift.id, via: 'phone' })
    expect(byPhone.body).toMatchObject({ canSpend: false })
    expect((await cashier().post('/api/admin/loyalty/lookup', { cardId: 'ZZZZZZZZ', via: 'qr' })).status).toBe(404)
    expect(await movements()).toBe(m0)
    expect(Number((await sql`select points from loyalty_cards where id = ${card.stamps.id}`)[0].points)).toBe(pts)
  })

  it('leer sigue funcionando: tarjetas, detalle, búsqueda y campañas', async () => {
    for (const path of ['/api/admin/loyalty/cards', `/api/admin/loyalty/cards/${card.gift.id}`, '/api/admin/loyalty/programs', '/api/admin/loyalty/campaigns']) {
      expect((await admin().get(path)).status, path).toBe(200)
    }
    expect((await cashier().get('/api/admin/loyalty/cards/search?q=Cliente')).status).toBe(200)
  })

  it('una campaña ya en cola no sale: se cierra con el motivo y no se escribe la oferta en ninguna tarjeta', async () => {
    const id = await insertCampaign({ message: 'En cola antes de apagar', status: 'pending', programId: prog.stamps })
    await expect(jobs.processCampaign(id)).resolves.toBe('done')
    expect(await campaign(id)).toMatchObject({ status: 'cancelled', sent_count: 0, cancel_reason: 'loyalty_off' })
    expect(await offersWritten(prog.stamps)).toBe(0)
  })

  it('el reenvío de tarjetas al editar un programa no toca los pases', async () => {
    const [{ pass_updated_at: first }] = await sql`select pass_updated_at from loyalty_cards where id = ${card.stamps.id}`
    await expect(jobs.refreshProgramCards(prog.stamps)).resolves.toBe('done')
    const [{ pass_updated_at: second }] = await sql`select pass_updated_at from loyalty_cards where id = ${card.stamps.id}`
    expect(second).toEqual(first)
  })

  it('un aviso que quedó en cola antes de apagar no se envía', async () => {
    const [row] = await sql`insert into loyalty_notice_log (tenant_id, program_id, card_id, kind, period, status)
      values (${store.id}, ${prog.stamps}, ${card.stamps.id}, 'inactive', ${'e2e-off-' + stamp}, 'pending') returning id`
    await expect(notices.deliverNotice({ logId: row.id }, { isLastAttempt: true })).resolves.toBe('failed')
    const [log] = await sql`select status, error from loyalty_notice_log where id = ${row.id}`
    expect(log.status).toBe('failed')
    expect(log.error).toMatch(/Lealtad se apagó/)
  })

  it('el aviso de cumpleaños de hoy no se programa para una tienda sin Lealtad', async () => {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' }).slice(5)
    await sql`update loyalty_cards set birth_date = ${'1990-' + today}, birth_year_unknown = true, created_at = (now() at time zone 'UTC') - interval '20 days' where id = ${card.stamps.id}`
    expect(await tick()).toEqual([])
    expect((await sql`select count(*)::int as n from loyalty_notice_log where card_id = ${card.stamps.id} and kind = 'birthday'`)[0].n).toBe(0)
  })

  it('el worker: una campaña programada que ya tocaba y otra en cola que quedó trabada se cancelan por Lealtad apagada, sin enviar nada', async () => {
    const ago = (m: number) => new Date(Date.now() - m * 60_000)
    const scheduled = await insertCampaign({ message: 'Programada antes de apagar', status: 'scheduled', programId: prog.stamps, scheduledAt: ago(1) })
    const stale = await insertCampaign({ message: 'Trabada en cola', status: 'pending', programId: prog.stamps, scheduledAt: ago(10), claimedAt: ago(10) })
    const done = await waitFor(async () => (await campaign(scheduled)).status === 'cancelled' && (await campaign(stale)).status === 'cancelled')
    expect(done, 'el worker no las cerró a tiempo').toBe(true)
    expect(await campaign(scheduled)).toMatchObject({ status: 'cancelled', sent_count: 0, cancel_reason: 'loyalty_off' })
    expect(await campaign(stale)).toMatchObject({ status: 'cancelled', sent_count: 0, cancel_reason: 'loyalty_off' })
    expect(await offersWritten(prog.stamps)).toBe(0)
  }, 240_000)

  it('aprobar una venta atrasada que esperaba aprobación no suma el sello (la tarjeta quedó ligada, sin sello)', async () => {
    // The sale is made while Loyalty is still on, then the platform turns it off, then an administrator approves it.
    await setLoyalty(true)
    const scan = await cashier().post('/api/admin/pos/loyalty/scan', { code: card.stamps.code })
    expect(scan.status, JSON.stringify(scan.body)).toBe(200)
    const sale = await cashier().post('/api/admin/sales', {
      items: [{ productId: store.plainProductId, quantity: 1, unitPrice: store.productPriceOfPlain }], paymentMethod: 'cash',
      saleDate: `${YESTERDAY}T00:00:00.000Z`, loyaltyCards: [{ token: scan.body.token }],
    })
    expect(sale.status, JSON.stringify(sale.body)).toBe(201)
    expect(sale.body.status).toBe('pending_approval')
    await setLoyalty(false)
    const visits = async () => Number((await sql`select count(*)::int as n from loyalty_transactions where card_id = ${card.stamps.id} and type = 'earn'`)[0].n)
    const v0 = await visits()
    expect((await admin().post(`/api/admin/sales/${sale.body.id}/approve`, { status: 'approved' })).status).toBe(200)
    expect(await visits()).toBe(v0)
    expect((await sql`select status from sale_loyalty_cards where sale_id = ${sale.body.id}`)[0].status).toBe('inactive')
  }, 60_000)
})

describe('3. se vuelve a encender Lealtad: todo regresa y lo cerrado deja de estarlo', () => {
  beforeAll(async () => { await setLoyalty(true, true) })

  it('el escáner suma otra vez, se puede ganar cashback, recargar, y el descuento se usa; el panel ya no está en solo lectura', async () => {
    expect((await admin().get('/api/admin/loyalty/access')).body).toEqual({ loyaltyReadOnly: false })
    expect((await cashier().post('/api/admin/loyalty/scan', { cardId: card.coupon.code })).status).toBe(200)
    const before = await cents(card.cashback.id)
    const earn = await operate('cashier', { code: card.cashback.code, op: 'purchase', amount: '100' })
    expect(earn.status, JSON.stringify(earn.body)).toBe(200)
    expect(await cents(card.cashback.id)).toBe(before + 500)
    expect((await admin().post(`/api/admin/loyalty/cards/${card.gift.id}/topup`, { requestId: randomUUID(), amount: 10 })).status).toBe(200)
    expect((await admin().post(`/api/admin/loyalty/cards/${card.gift.id}/balance-adjust`, { amount: '5', note: 'suma' })).status).toBe(200)
    expect((await operate('cashier', { code: card.discount.code, op: 'discount' })).status).toBe(200)
  })

  it('una campaña en cola sale y se escribe en las tarjetas; el reenvío de tarjetas toca los pases', async () => {
    const id = await insertCampaign({ message: 'Con Lealtad encendida', status: 'pending', programId: prog.stamps })
    await expect(jobs.processCampaign(id)).resolves.toBe('done')
    const c = await campaign(id)
    expect(c.status).toBe('sent')
    expect(Number(c.sent_count)).toBeGreaterThanOrEqual(1)
    expect(await offersWritten(prog.stamps)).toBeGreaterThanOrEqual(1)
    const [{ pass_updated_at: first }] = await sql`select pass_updated_at from loyalty_cards where id = ${card.stamps.id}`
    await new Promise((r) => setTimeout(r, 20))
    await jobs.refreshProgramCards(prog.stamps)
    const [{ pass_updated_at: second }] = await sql`select pass_updated_at from loyalty_cards where id = ${card.stamps.id}`
    expect(new Date(second).getTime()).toBeGreaterThan(new Date(first).getTime())
  })

  it('el aviso de cumpleaños de hoy sí se programa y se envía a la tarjeta instalada', async () => {
    const queued = await tick()
    expect(queued.length).toBeGreaterThanOrEqual(1)
    for (const logId of queued) await notices.deliverNotice({ logId }, { isLastAttempt: true })
    expect((await sql`select status from loyalty_notice_log where card_id = ${card.stamps.id} and kind = 'birthday'`).map((r) => r.status)).toEqual(['sent'])
  })

  it('el worker: una campaña programada que ya tocaba sale', async () => {
    await sql`update loyalty_campaigns set status = 'cancelled' where tenant_id = ${store.id} and status in ('scheduled', 'pending', 'sending')`
    const id = await insertCampaign({ message: 'Programada con Lealtad', status: 'scheduled', programId: prog.stamps, scheduledAt: new Date(Date.now() - 60_000) })
    expect(await waitFor(async () => (await campaign(id)).status === 'sent')).toBe(true)
    expect(Number((await campaign(id)).sent_count)).toBeGreaterThanOrEqual(1)
  }, 240_000)

  it('aprobar una venta atrasada ya suma el sello', async () => {
    const scan2 = await cashier().post('/api/admin/pos/loyalty/scan', { code: card.stamps.code })
    expect(scan2.status).toBe(200)
    const sale = await cashier().post('/api/admin/sales', {
      items: [{ productId: store.plainProductId, quantity: 1, unitPrice: store.productPriceOfPlain }], paymentMethod: 'cash',
      saleDate: `${YESTERDAY}T00:00:00.000Z`, loyaltyCards: [{ token: scan2.body.token }],
    })
    expect(sale.body.status).toBe('pending_approval')
    const before = Number((await sql`select points from loyalty_cards where id = ${card.stamps.id}`)[0].points)
    expect((await admin().post(`/api/admin/sales/${sale.body.id}/approve`, { status: 'approved' })).status).toBe(200)
    expect(Number((await sql`select points from loyalty_cards where id = ${card.stamps.id}`)[0].points)).toBe(before + 1)
  })
})

describe('4. Lealtad encendida pero sin el complemento de tipos de tarjeta (MO-2, parte a)', () => {
  beforeAll(async () => { await setCardTypes(false) })
  afterAll(async () => { await setCardTypes(true) })

  it('no se suma dinero a una tarjeta de regalo ni de cashback; quitarlo sí se puede', async () => {
    for (const key of ['gift', 'cashback']) {
      const bal = await cents(card[key].id)
      const plus = await admin().post(`/api/admin/loyalty/cards/${card[key].id}/balance-adjust`, { amount: '5', note: 'suma' })
      expect(plus, key).toMatchObject({ status: 409, body: { error: CARD_TYPES_ADDON_REMOVED } })
      expect(await cents(card[key].id)).toBe(bal)
      expect((await admin().post(`/api/admin/loyalty/cards/${card[key].id}/balance-adjust`, { amount: '-1', note: 'quita' })).status).toBe(200)
      expect(await cents(card[key].id)).toBe(bal - 100)
    }
  })

  it('no se fijan vencimientos ni se mandan campañas a un tipo de tarjeta que la tienda ya no tiene', async () => {
    expect(await admin().post(`/api/admin/loyalty/programs/${prog.gift}/expiry`, { date: '2030-01-01' })).toMatchObject({ status: 409, body: { error: CARD_TYPES_ADDON_REMOVED } })
    expect(await admin().post('/api/admin/loyalty/campaigns', { programId: prog.gift, message: 'Oferta' })).toMatchObject({ status: 409, body: { error: CARD_TYPES_ADDON_REMOVED } })
    // A campaign that was already queued for that program does not go out either.
    const id = await insertCampaign({ message: 'Para el regalo', status: 'pending', programId: prog.gift })
    await expect(jobs.processCampaign(id)).resolves.toBe('done')
    expect(await campaign(id)).toMatchObject({ status: 'cancelled', sent_count: 0, cancel_reason: 'addon_removed' })
    // The stamps program is unaffected.
    const ok = await insertCampaign({ message: 'Para los sellos', status: 'pending', programId: prog.stamps })
    await jobs.processCampaign(ok)
    expect((await campaign(ok)).status).toBe('sent')
  })
})

describe('5. una tienda que nunca tuvo Lealtad (solo POS) no ve nada de Lealtad', () => {
  it('su panel no se abre en solo lectura y el servidor lo dice', async () => {
    const slug = `e2e-off-pos-${stamp}`
    const r = await platform('POST', '/api/platform/tenants', { name: 'E2E off pos', slug, adminEmail: `admin@${slug}.invalid`, adminPassword: PASSWORD, products: ['pos'] })
    expect(r.status).toBe(201)
    created.push(r.body.tenant.id)
    await settleUsers({ tenantId: r.body.tenant.id })
    const l = await call('POST', '/api/auth/login', { slug, body: { email: `admin@${slug}.invalid`, password: PASSWORD } })
    const res = await call('GET', '/api/admin/loyalty/access', { slug, token: l.body.accessToken })
    expect(res).toMatchObject({ status: 200, body: { loyaltyReadOnly: false } })
    expect(await call('POST', '/api/admin/loyalty/scan', { slug, token: l.body.accessToken, body: { cardId: 'ABCDEFGH' } })).toMatchObject({ status: 403, body: REFUSAL })
  })
})
