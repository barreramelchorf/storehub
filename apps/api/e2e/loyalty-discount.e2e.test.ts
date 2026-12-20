import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { as, call, fakeCustomer, publicOf, world } from './helpers'

// Discount cards (.kiro/specs/loyalty-card-types.md, part 4): a permanent percent for card holders. The card holds no
// value: a use only records that the discount was given (optionally with the purchase total and the saving).

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const sql = postgres(DATABASE_URL, { max: 2 })
const platform = (id: string, body: unknown) => call('PUT', `/api/platform/tenants/${id}`, { headers: { 'x-platform-key': PLATFORM_KEY }, body })

let dsId = ''
let staffId = ''
const admin = () => as(world().a, 'admin')
const cashier = () => as(world().a, 'cashier')
const rules = (over: Record<string, unknown> = {}) => ({ percentBp: 1000, conditions: 'en bebidas', validity: { mode: 'none' }, enrollment: 'public', ...over })
const setRules = (id: string, name: string, over: Record<string, unknown> = {}) => admin().put(`/api/admin/loyalty/programs/${id}`, { name, typeConfig: rules(over) })
const code = async (cardId: string) => (await sql`select member_code from loyalty_cards where id = ${cardId}`)[0].member_code as string
const card = async (cardId: string) => (await sql`select expires_at, points, balance_cents, total_visits, uses_left, last_scan_at from loyalty_cards where id = ${cardId}`)[0]
const ledger = (cardId: string) => sql`select id, type, points, amount_cents, balance_after_cents, purchase_cents, request_id, note from loyalty_transactions where card_id = ${cardId} order by created_at, id`
async function enroll(programId = dsId) {
  const r = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...fakeCustomer('desc'), programId })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return { id: r.body.cardId as string, code: await code(r.body.cardId) }
}
const use = (c: string, amount?: unknown, requestId = randomUUID(), who: 'admin' | 'cashier' = 'cashier') =>
  as(world().a, who).post('/api/admin/loyalty/operate', { code: c, requestId, op: 'discount', ...(amount === undefined ? {} : { amount }) })
const issue = (body: Record<string, unknown>, who: 'admin' | 'cashier' = 'admin') =>
  as(world().a, who).post('/api/admin/loyalty/discount-cards', { programId: staffId, requestId: randomUUID(), customerName: 'Socio E2E', ...body })

beforeAll(async () => {
  expect((await platform(world().a.id, { multiProgramEnabled: true, cardTypesEnabled: true })).status).toBe(200)
  const r = await admin().post('/api/admin/loyalty/programs', { name: 'Descuento E2E', cardType: 'discount', typeConfig: rules() })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  dsId = r.body.id
  const s = await admin().post('/api/admin/loyalty/programs', { name: 'Socios E2E', cardType: 'discount', typeConfig: rules({ percentBp: 1500, conditions: '', enrollment: 'staff' }) })
  expect(s.status).toBe(201)
  staffId = s.body.id
})
afterAll(async () => {
  for (const id of [dsId, staffId]) if (id) await sql`delete from loyalty_programs where id = ${id}`
  await platform(world().a.id, { multiProgramEnabled: false, cardTypesEnabled: false })
  await sql.end()
})

describe('programa de descuento', () => {
  it('se crea sin sellos ni meta; las reglas se validan; el tipo no cambia', async () => {
    const p = (await admin().get('/api/admin/loyalty/programs')).body.find((x: any) => x.id === dsId)
    expect(p).toMatchObject({ cardType: 'discount', welcomePoints: 0, rewardThreshold: null, typeConfig: rules() })
    for (const bad of [{}, { percentBp: 0 }, { percentBp: 10001 }, { percentBp: 1000, enrollment: 'x' }, { percentBp: 1000, conditions: 'x'.repeat(61) }]) {
      expect((await admin().post('/api/admin/loyalty/programs', { name: 'X', cardType: 'discount', typeConfig: bad })).status, JSON.stringify(bad)).toBe(400)
    }
    expect((await admin().put(`/api/admin/loyalty/programs/${dsId}`, { name: 'Descuento E2E', cardType: 'coupon' })).status).toBe(409)
  })
})

describe('registro público y entrega por el negocio', () => {
  it('registro abierto: la página muestra el descuento y entrega la tarjeta sin puntos', async () => {
    const info = await publicOf(world().a).get(`/api/public/loyalty/enroll?program=${dsId}`)
    expect(info.body).toMatchObject({ cardType: 'discount', highlight: '🏷 10 % de descuento en bebidas', closedReason: null })
    const { id } = await enroll()
    expect(await card(id)).toMatchObject({ points: 0, balance_cents: 0, total_visits: 0, uses_left: null, expires_at: null })
    expect(await ledger(id)).toHaveLength(0)
  })
  it('vigencia en días: la fecha queda en la tarjeta; con fecha fija pasada se cierra el registro', async () => {
    expect((await setRules(dsId, 'Descuento E2E', { validity: { mode: 'days', days: 90 } })).status).toBe(200)
    const { id } = await enroll()
    // expires_at is a timestamp without time zone holding UTC: parse it as UTC (like landing-demo.e2e), not as local time.
    const days = (new Date((await card(id)).expires_at + 'Z').getTime() - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(89)
    expect(days).toBeLessThan(91.1)
    expect((await setRules(dsId, 'Descuento E2E', { validity: { mode: 'until', until: '2020-01-31' } })).status).toBe(200)
    expect((await publicOf(world().a).get(`/api/public/loyalty/enroll?program=${dsId}`)).body.closedReason).toBe('Esta promoción ya terminó.')
    const r = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...fakeCustomer('desc'), programId: dsId })
    expect(r.status).toBe(409)
    expect((await setRules(dsId, 'Descuento E2E')).status).toBe(200)
  })
  it('programa "solo a quien se la entregues": no aparece en la página pública ni deja registrarse', async () => {
    const pub = publicOf(world().a)
    expect((await pub.get('/api/public/loyalty/programs')).body.programs.map((p: any) => p.id)).not.toContain(staffId)
    expect((await pub.get(`/api/public/loyalty/enroll?program=${staffId}`)).status).toBe(404)
    expect((await pub.post('/api/public/loyalty/enroll', { ...fakeCustomer('socio'), programId: staffId })).status).toBe(404)
  })
  it('entregar desde el panel: solo gerente/admin, nombre obligatorio, sin duplicar correo o celular, una tarjeta por requestId', async () => {
    expect((await issue({}, 'cashier')).status).toBe(403)
    expect((await issue({ customerName: '' })).status).toBe(400)
    expect((await issue({ customerPhone: '123' })).status).toBe(400)
    const who = fakeCustomer('socio')
    const reqId = randomUUID()
    const rs = await Promise.all([1, 2, 3].map(() => admin().post('/api/admin/loyalty/discount-cards', { programId: staffId, requestId: reqId, customerName: 'Socia Uno', customerEmail: who.customerEmail, customerPhone: who.customerPhone })))
    expect(rs.filter((r) => r.status === 201 || r.status === 200)).toHaveLength(3)
    expect(new Set(rs.map((r) => r.body.card.id)).size).toBe(1)
    const id = rs[0].body.card.id
    expect((await sql`select count(*)::int n from loyalty_cards where program_id = ${staffId} and customer_email = ${who.customerEmail}`)[0].n).toBe(1)
    expect((await ledger(id)).map((r) => [r.type, r.note, r.request_id])).toEqual([['adjust', 'Tarjeta de descuento entregada', reqId]])
    const dupEmail = await issue({ customerEmail: who.customerEmail })
    expect(dupEmail.status).toBe(409)
    expect(dupEmail.body.existingCardId).toBe(id)
    expect((await issue({ customerPhone: who.customerPhone })).status).toBe(409)
    expect((await as(world().a).post('/api/admin/loyalty/discount-cards', { programId: dsId, requestId: randomUUID(), customerName: 'En mostrador' })).status).toBe(201) // también en programas abiertos
    // Not for other card types.
    const gift = await admin().post('/api/admin/loyalty/programs', { name: 'Regalo (desc e2e)', cardType: 'gift' })
    expect((await as(world().a).post('/api/admin/loyalty/discount-cards', { programId: gift.body.id, requestId: randomUUID(), customerName: 'X' })).status).toBe(404)
    await sql`delete from loyalty_programs where id = ${gift.body.id}`
    // The card handed out by staff: "Entregar tarjeta" works and the recovery page does not ask for phone or birthday.
    const h = await admin().post(`/api/admin/loyalty/cards/${id}/handoff`, {})
    const token = h.body.url.split('/').pop()
    const info = await publicOf(world().a).get(`/api/public/loyalty/recover/${token}`)
    expect(info.body.missing).toEqual({ phone: false, birthDate: false })
    const done = await publicOf(world().a).post(`/api/public/loyalty/recover/${token}`, {})
    expect(done.body).toMatchObject({ cardType: 'discount', discount: { text: '15 % de descuento', expired: false, expiresText: null } })
  })
})

describe('escanear y registrar usos', () => {
  it('el escaneo solo lee: descuento, vigencia; por celular se consulta pero no se registra', async () => {
    const { id, code: c } = await enroll()
    const r = await cashier().post('/api/admin/loyalty/scan', { cardId: c })
    expect(r.body).toMatchObject({ needsInput: true, cardType: 'discount', canSpend: true, discountExpired: false, config: { percentBp: 1000, conditions: 'en bebidas' } })
    expect((await cashier().post('/api/admin/loyalty/scan', { cardId: id, via: 'phone' })).body).toMatchObject({ canSpend: false, discountExpired: false })
    expect(await ledger(id)).toHaveLength(0)
    expect(await card(id)).toMatchObject({ total_visits: 0 })
  })
  it('un uso sin monto y otro con monto: el ahorro hacia abajo; sin límite diario; no mueve saldo', async () => {
    const { id, code: c } = await enroll()
    const a = await use(c)
    expect(a.status, JSON.stringify(a.body)).toBe(200)
    expect(a.body.operation).toEqual({ type: 'discount', purchaseCents: null, savingsCents: null })
    const b = await use(c, '99.99')
    expect(b.body.operation).toEqual({ type: 'discount', purchaseCents: 9999, savingsCents: 999 }) // 9.999 -> 9.99
    expect((await use(c, 200)).status).toBe(200)
    const rows = await ledger(id)
    expect(rows.map((r) => [r.type, r.purchase_cents, r.amount_cents, r.balance_after_cents, r.points])).toEqual([
      ['discount_use', null, null, null, 0], ['discount_use', 9999, 999, null, 0], ['discount_use', 20000, 2000, null, 0],
    ])
    expect(rows[0].note).toBe('10 % de descuento en bebidas')
    expect(await card(id)).toMatchObject({ total_visits: 3, balance_cents: 0, points: 0 })
    expect((await card(id)).last_scan_at).not.toBeNull()
    expect(await sql`select 1 from audit_log where entity_id = ${id} and event_type = 'loyalty_discount_use'`).toHaveLength(3)
    const d = await admin().get(`/api/admin/loyalty/cards/${id}`)
    expect(d.body).toMatchObject({ totalVisits: 3, program: { cardType: 'discount' } })
  })
  it('montos inválidos se rechazan sin registrar', async () => {
    const { id, code: c } = await enroll()
    for (const bad of [0, '0', -5, 'abc', '10.999', '12,5']) expect((await use(c, bad)).status, `monto ${bad}`).toBe(400)
    expect(await ledger(id)).toHaveLength(0)
  })
  it('mismo requestId: un solo uso aunque lleguen 5 a la vez; con otro monto, 409', async () => {
    const { id, code: c } = await enroll()
    const reqId = randomUUID()
    const rs = await Promise.all(Array.from({ length: 5 }, () => use(c, 150, reqId)))
    expect(rs.map((r) => r.status)).toEqual(Array(5).fill(200))
    expect(rs.filter((r) => r.body.replay === false)).toHaveLength(1)
    for (const r of rs) expect(r.body.operation).toMatchObject({ purchaseCents: 15000, savingsCents: 1500 })
    expect(await ledger(id)).toHaveLength(1)
    expect((await use(c, 151, reqId)).status).toBe(409)
    expect((await use(c, undefined, reqId)).status).toBe(409)
    expect(await ledger(id)).toHaveLength(1)
  })
  it('vencido: el escaneo lo dice y no se registra el uso', async () => {
    const { id, code: c } = await enroll()
    await sql`update loyalty_cards set expires_at = '2026-01-01T05:59:59.999Z' where id = ${id}`
    expect((await cashier().post('/api/admin/loyalty/scan', { cardId: c })).body.discountExpired).toBe(true)
    const r = await use(c, 100)
    expect(r.status).toBe(409)
    expect(r.body.error).toBe('Este descuento ya venció (el 31 dic 2025). No lo apliques.')
    expect(await ledger(id)).toHaveLength(0)
  })
  it('bloqueada, anulada, programa inactivo, otra tienda, sin QR: no se registra', async () => {
    const { id, code: c } = await enroll()
    expect((await cashier().post('/api/admin/loyalty/operate', { code: id, requestId: randomUUID(), op: 'discount' })).status).toBe(400)
    await sql`update loyalty_cards set status = 'blocked' where id = ${id}`
    expect((await use(c)).body.error).toBe('Tarjeta bloqueada')
    await sql`update loyalty_cards set status = 'voided' where id = ${id}`
    expect((await use(c)).body.error).toBe('Tarjeta anulada')
    await sql`update loyalty_cards set status = 'active' where id = ${id}`
    await sql`update loyalty_programs set active = false where id = ${dsId}`
    expect((await use(c)).body.error).toBe('Programa inactivo')
    await sql`update loyalty_programs set active = true where id = ${dsId}`
    expect((await as(world().b, 'cashier').post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), op: 'discount' })).status).toBe(404)
    expect(await ledger(id)).toHaveLength(0)
  })
  it('las operaciones de otros tipos no aplican (saldo, cupón, sellos, ajuste de puntos)', async () => {
    const { id, code: c } = await enroll()
    expect((await cashier().post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), op: 'coupon' })).status).toBe(409)
    expect((await cashier().post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), op: 'spend', amount: 10 })).status).toBe(409)
    expect((await cashier().post('/api/admin/loyalty/redeem', { code: c, requestId: randomUUID() })).status).toBe(409)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/balance-adjust`, { amount: 10, note: 'x' })).status).toBe(409)
    expect(await card(id)).toMatchObject({ points: 0, balance_cents: 0 })
  })
  it('el escaneo avisa si hace minutos ya se registró un uso', async () => {
    const { code: c } = await enroll()
    await use(c, 100)
    expect((await cashier().post('/api/admin/loyalty/scan', { cardId: c })).body.recent).toMatchObject({ type: 'discount_use', purchaseCents: 10000 })
  })
})

describe('recordatorio de última visita', () => {
  it('no le llega a un descuento vencido; sí a uno vigente', async () => {
    const ok = await enroll(), old = await enroll()
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 day' where id = ${old.id}`
    const ids = [ok.id, old.id]
    await sql`update loyalty_cards set created_at = now() at time zone 'UTC' - interval '40 days', last_scan_at = null, google_link_opened_at = now() at time zone 'UTC' where id = any(${ids}::uuid[])`
    const hour = Number(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City', hour: '2-digit', hourCycle: 'h23' }))
    expect((await admin().put(`/api/admin/loyalty/programs/${dsId}`, { name: 'Descuento E2E', typeConfig: rules(), notifications: { inactive: { enabled: true, days: 30, message: '{nombre}, recuerda tu {descuento}.' }, sendHour: hour } })).status).toBe(200)
    const { execFileSync } = await import('node:child_process')
    execFileSync('npx', ['tsx', 'src/scripts/notices-tick.ts'], { env: { ...process.env, DATABASE_URL }, stdio: 'pipe' })
    const log = await sql`select card_id from loyalty_notice_log where kind = 'inactive' and card_id = any(${ids}::uuid[])`
    expect(log.map((r) => r.card_id)).toEqual([ok.id])
    await admin().put(`/api/admin/loyalty/programs/${dsId}`, { name: 'Descuento E2E', typeConfig: rules(), notifications: {} })
  })
})
