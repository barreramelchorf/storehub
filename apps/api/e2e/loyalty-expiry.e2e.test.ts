import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import postgres from 'postgres'
import { as, call, fakeCustomer, publicOf, world } from './helpers'

// Balance expiry of gift / cashback cards (.kiro/specs/loyalty-card-types.md, part 5, decisions D2 / P1 / P2).

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const sql = postgres(DATABASE_URL, { max: 2 })
const platform = (id: string, body: unknown) => call('PUT', `/api/platform/tenants/${id}`, { headers: { 'x-platform-key': PLATFORM_KEY }, body })
const TZ = 'America/Mexico_City'
const ymd = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: TZ })
const plusDays = (n: number) => ymd(new Date(Date.now() + n * 86_400_000))
const tick = () => JSON.parse(execFileSync('npx', ['tsx', 'src/scripts/notices-tick.ts'], { env: { ...process.env, DATABASE_URL, BUSINESS_TIMEZONE: TZ }, encoding: 'utf8' }).trim().split('\n').pop()!)

let giftId = ''
let cbId = ''
const admin = () => as(world().a, 'admin')
const cashier = () => as(world().a, 'cashier')
const code = async (cardId: string) => (await sql`select member_code from loyalty_cards where id = ${cardId}`)[0].member_code as string
// exp_ms: the expiry as epoch milliseconds computed in Postgres (the driver reads `timestamp` as the Mac's local time).
const card = async (cardId: string) => (await sql`select balance_cents, expires_at, (extract(epoch from expires_at) * 1000)::bigint::text as exp_ms from loyalty_cards where id = ${cardId}`)[0]
const expMs = async (cardId: string) => Number((await card(cardId)).exp_ms)
const ledger = (cardId: string) => sql`select type, amount_cents, balance_after_cents, performed_by, note from loyalty_transactions where card_id = ${cardId} order by created_at, id`
async function sell(amount: number) {
  const r = await admin().post('/api/admin/loyalty/gift-cards', { programId: giftId, requestId: randomUUID(), amount, customerName: 'Cliente vence' })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return { id: r.body.card.id as string, code: await code(r.body.card.id) }
}
const giftRules = (over: Record<string, unknown> = {}) => ({ maxOperationCents: 500000, allowTopUp: true, expiresMonths: null, ...over })
const setGift = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => admin().put(`/api/admin/loyalty/programs/${giftId}`, { name: 'Regalo vence E2E', typeConfig: giftRules(over), ...extra })

beforeAll(async () => {
  expect((await platform(world().a.id, { multiProgramEnabled: true, cardTypesEnabled: true })).status).toBe(200)
  giftId = (await admin().post('/api/admin/loyalty/programs', { name: 'Regalo vence E2E', cardType: 'gift' })).body.id
  cbId = (await admin().post('/api/admin/loyalty/programs', { name: 'Cashback vence E2E', cardType: 'cashback', typeConfig: { percentBp: 1000, expiresMonths: 6 } })).body.id
})
afterAll(async () => {
  for (const id of [giftId, cbId]) if (id) await sql`delete from loyalty_programs where id = ${id}`
  await platform(world().a.id, { multiProgramEnabled: false, cardTypesEnabled: false })
  await sql.end()
})

describe('regla del programa', () => {
  it('por defecto no vence: vender no pone fecha', async () => {
    const { id } = await sell(100)
    expect((await card(id)).expires_at).toBeNull()
  })
  it('activar el vencimiento con clientes con saldo pide la confirmación legal; sin clientes con saldo, no', async () => {
    const refused = await setGift({ expiresMonths: 12 })
    expect(refused.status).toBe(409)
    expect(refused.body).toMatchObject({ code: 'EXPIRY_CONFIRMATION', needsExpiryConfirmation: true })
    expect(refused.body.error).toMatch(/podría infringir leyes de protección al consumidor/)
    expect((await sql`select type_config->>'expiresMonths' m from loyalty_programs where id = ${giftId}`)[0].m).toBeNull()
    expect((await setGift({ expiresMonths: 12 }, { confirmExpiryChange: true })).status).toBe(200)
    // Alargar no pide confirmación; acortar sí.
    expect((await setGift({ expiresMonths: 24 })).status).toBe(200)
    expect((await setGift({ expiresMonths: 6 })).status).toBe(409)
    expect((await setGift({ expiresMonths: 6 }, { confirmExpiryChange: true })).status).toBe(200)
    expect((await setGift({ expiresMonths: 0 }, { confirmExpiryChange: true })).status).toBe(400)
    // A program without balances: no warning needed.
    const fresh = await admin().post('/api/admin/loyalty/programs', { name: 'Regalo vacío', cardType: 'gift' })
    expect((await admin().put(`/api/admin/loyalty/programs/${fresh.body.id}`, { name: 'Regalo vacío', typeConfig: giftRules({ expiresMonths: 3 }) })).status).toBe(200)
    await sql`delete from loyalty_programs where id = ${fresh.body.id}`
  })
  it('con regla: la venta y cada recarga renuevan la fecha de toda la tarjeta (N meses desde la última carga)', async () => {
    expect((await setGift({ expiresMonths: 6 }, { confirmExpiryChange: true })).status).toBe(200)
    const { id } = await sell(100)
    const first = await expMs(id)
    const months = (first - Date.now()) / (30.44 * 86_400_000)
    expect(months).toBeGreaterThan(5.8)
    expect(months).toBeLessThan(6.2)
    await sql`update loyalty_cards set expires_at = expires_at - interval '60 days' where id = ${id}`
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: randomUUID(), amount: 10 })).status).toBe(200)
    expect(await expMs(id)).toBe(first)
  })
  it('el cashback ganado también renueva la fecha', async () => {
    const r = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...fakeCustomer('cbvence'), programId: cbId })
    const c = await code(r.body.cardId)
    expect((await card(r.body.cardId)).expires_at).toBeNull() // registro sin saldo: sin fecha
    expect((await cashier().post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), op: 'purchase', amount: 100 })).status).toBe(200)
    expect((await card(r.body.cardId)).expires_at).not.toBeNull()
    const months = (await expMs(r.body.cardId) - Date.now()) / (30.44 * 86_400_000)
    expect(months).toBeGreaterThan(5.8)
  })
})

describe('saldo vencido', () => {
  it('no se puede gastar; la operación lo vence al momento (movimiento expire) y el saldo queda en 0', async () => {
    const { id, code: c } = await sell(100)
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 minute' where id = ${id}`
    const r = await cashier().post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), op: 'spend', amount: 10 })
    expect(r.status).toBe(409)
    expect(r.body.error).toMatch(/^El saldo de esta tarjeta venció el .+\. Ya no se puede usar\.$/)
    expect((await card(id)).balance_cents).toBe(0)
    const rows = await ledger(id)
    expect(rows.at(-1)).toMatchObject({ type: 'expire', amount_cents: -10000, balance_after_cents: 0, performed_by: null })
    expect(rows.at(-1)!.note).toMatch(/^Saldo vencido el /)
    expect(rows.reduce((s, x) => s + (x.amount_cents ?? 0), 0)).toBe(0)
    expect(await sql`select 1 from audit_log where entity_id = ${id} and event_type = 'loyalty_balance_expire'`).toHaveLength(1)
  })
  it('una recarga de una tarjeta vencida no revive el saldo viejo; el nuevo arranca con la regla', async () => {
    const { id } = await sell(100)
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 minute' where id = ${id}`
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: randomUUID(), amount: 30 })).status).toBe(200)
    const c = await card(id)
    expect(c.balance_cents).toBe(3000)
    expect(Number(c.exp_ms)).toBeGreaterThan(Date.now() + 150 * 86_400_000)
    expect((await ledger(id)).map((r) => [r.type, r.amount_cents])).toEqual([['topup', 10000], ['expire', -10000], ['topup', 3000]])
  })
  it('compra de cashback en una tarjeta vencida: se puede registrar sin usar saldo (el saldo viejo vence primero); usando saldo, no', async () => {
    const r = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...fakeCustomer('cbv2'), programId: cbId })
    const id = r.body.cardId as string
    const c = await code(id)
    await sql`update loyalty_cards set balance_cents = 5000, expires_at = now() at time zone 'UTC' - interval '1 hour' where id = ${id}`
    const used = await cashier().post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), op: 'purchase', amount: 100, useBalance: 10 })
    expect(used.status).toBe(409)
    expect(used.body.error).toMatch(/Registra la compra sin usar saldo\.$/)
    const ok = await cashier().post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), op: 'purchase', amount: 100 })
    expect(ok.status).toBe(200)
    expect(ok.body.card.balanceCents).toBe(1000) // solo el cashback nuevo
    expect(await expMs(id)).toBeGreaterThan(Date.now())
  })
  it('después de vencer no se revierte un cobro (no devuelve dinero vencido); lo que quedaba vence', async () => {
    const { id, code: c } = await sell(100)
    await cashier().post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), op: 'spend', amount: 40 })
    const [spend] = await sql`select id from loyalty_transactions where card_id = ${id} and type = 'spend'`
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 minute' where id = ${id}`
    const r = await admin().post(`/api/admin/loyalty/movements/${spend.id}/reverse`, { note: 'tarde' })
    expect(r.status).toBe(409)
    expect(r.body.error).toMatch(/Ya no se puede revertir este movimiento\.$/)
    expect((await card(id)).balance_cents).toBe(0)
    expect((await ledger(id)).map((x) => [x.type, x.amount_cents])).toEqual([['topup', 10000], ['spend', -4000], ['expire', -6000]])
  })
  it('la pasada periódica vence los saldos que nadie usa, una sola vez, y no toca los vigentes ni los de $0', async () => {
    const a = await sell(100), b = await sell(100), z = await sell(100)
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 minute' where id = any(${[a.id, z.id]}::uuid[])`
    await sql`update loyalty_cards set balance_cents = 0 where id = ${z.id}`
    const before = await ledger(z.id)
    // The compose worker runs the same pass every 15 minutes, so it may expire card `a` before this tick does (the
    // full suite spans a worker tick). The outcome is what matters: `a` expired once, `b` and `z` untouched.
    tick()
    expect((await card(a.id)).balance_cents).toBe(0)
    expect((await card(b.id)).balance_cents).toBe(10000)
    expect(await ledger(z.id)).toEqual(before)
    tick()
    expect((await ledger(a.id)).filter((r) => r.type === 'expire')).toHaveLength(1)
  })
  it('anular una tarjeta con saldo vencido lo registra como vencido, no como reembolso', async () => {
    const { id } = await sell(100)
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 minute' where id = ${id}`
    const r = await admin().post(`/api/admin/loyalty/cards/${id}/void`, {})
    expect(r.status).toBe(200) // ya no tiene saldo: no pide motivo
    expect((await ledger(id)).map((x) => x.type)).toEqual(['topup', 'expire'])
  })
})

describe('aplicar a tarjetas ya emitidas', () => {
  it('sin regla en el programa: la fecha mínima es hoy + 30 días; antes solo con ENTIENDO y nunca hoy', async () => {
    expect((await setGift({ expiresMonths: null })).status).toBe(200)
    const base = `/api/admin/loyalty/programs/${giftId}/expiry`
    expect((await admin().get(`${base}?date=${plusDays(29)}`)).status).toBe(400)
    expect((await admin().get(`${base}?date=${plusDays(31)}`)).status).toBe(200)
    expect((await admin().post(base, { date: plusDays(10) })).body.error).toMatch(/al menos 30 días/)
    expect((await admin().post(base, { date: plusDays(10), underResponsibility: true })).body.error).toBe('Para aplicar con menos de 30 días de aviso escribe ENTIENDO.')
    expect((await admin().post(base, { date: ymd(new Date()), underResponsibility: true, confirmWord: 'ENTIENDO' })).body.error).toMatch(/a partir de mañana/)
    expect((await cashier().post(base, { date: plusDays(40) })).status).toBe(403)
    expect((await as(world().b).post(base, { date: plusDays(40) })).status).toBe(404)
  })
  it('aplica solo a tarjetas con saldo y sin fecha anterior; avisa a cada una; queda en auditoría; un doble clic no repite', async () => {
    await sql`update loyalty_cards set status = 'voided', balance_cents = 0 where program_id = ${giftId}`
    const rich = await sell(100), empty = await sell(50), early = await sell(80)
    await sql`update loyalty_cards set balance_cents = 0 where id = ${empty.id}`
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' + interval '10 days' where id = ${early.id}`
    const earlyMs = await expMs(early.id)
    await sql`update loyalty_cards set google_link_opened_at = now() at time zone 'UTC' where id = ${rich.id}`
    const date = plusDays(45)
    const pv = await admin().get(`/api/admin/loyalty/programs/${giftId}/expiry?date=${date}`)
    expect(pv.body).toMatchObject({ cards: 1, balanceCents: 10000 })
    const rs = await Promise.all([1, 2].map(() => admin().post(`/api/admin/loyalty/programs/${giftId}/expiry`, { date })))
    expect(rs.map((r) => r.status)).toEqual([200, 200])
    expect(rs.filter((r) => r.body.replay === true)).toHaveLength(1)
    expect(rs.find((r) => !r.body.replay)!.body).toMatchObject({ cards: 1 })
    expect((await card(rich.id)).expires_at).not.toBeNull()
    expect((await card(empty.id)).expires_at).toBeNull()
    expect(await expMs(early.id)).toBe(earlyMs)
    const notices = await sql`select card_id, kind, status, message from loyalty_notice_log where program_id = ${giftId} and kind = 'expiry_applied'`
    expect(notices).toHaveLength(1)
    expect(notices[0].card_id).toBe(rich.id)
    expect(notices[0].message).toMatch(/^Cliente, tu saldo de \$100\.00 en .+ vence el .+\. Úsalo antes de esa fecha\.$/)
    expect(await sql`select 1 from audit_log where entity_id = ${giftId} and event_type = 'loyalty_expiry_applied'`).toHaveLength(1)
    const list = await admin().get(`/api/admin/loyalty/programs/${giftId}/expiry`)
    expect(list.body.applied).toEqual([expect.objectContaining({ date, cards: 1, underResponsibility: false })])
  })
  it('cancelar antes de la fecha: las tarjetas dejan de vencer y sus clientes reciben el aviso', async () => {
    const date = plusDays(45)
    const [affected] = await sql`select id from loyalty_cards where program_id = ${giftId} and status <> 'voided' and expires_at is not null and balance_cents = 10000`
    const r = await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry/cancel`, { date })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.cards).toBe(1)
    expect((await card(affected.id)).expires_at).toBeNull()
    const n = await sql`select message from loyalty_notice_log where card_id = ${affected.id} and kind = 'expiry_cancelled'`
    expect(n[0].message).toMatch(/^Buenas noticias, Cliente: tu saldo de \$100\.00 en .+ ya no vence el /)
    expect((await admin().get(`/api/admin/loyalty/programs/${giftId}/expiry`)).body.applied).toEqual([])
    expect((await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry/cancel`, { date: '2020-01-01' })).status).toBe(409)
  })
  it('bajo responsabilidad con ENTIENDO: desde mañana, marcado en la auditoría', async () => {
    const r = await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry`, { date: plusDays(5), underResponsibility: true, confirmWord: 'entiendo' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const [a] = await sql`select payload from audit_log where entity_id = ${giftId} and event_type = 'loyalty_expiry_applied' order by created_at desc limit 1`
    expect(a.payload).toMatchObject({ date: plusDays(5), underResponsibility: true })
    expect((await admin().get(`/api/admin/loyalty/programs/${giftId}/expiry`)).body.applied[0]).toMatchObject({ underResponsibility: true })
  })
  it('sin regla: una recarga conserva la fecha aplicada; si la fecha ya pasó, la recarga la quita (el saldo nuevo no vence)', async () => {
    const { id } = await sell(100)
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' + interval '40 days' where id = ${id}`
    const applied = await expMs(id)
    await admin().post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: randomUUID(), amount: 10 })
    expect(await expMs(id)).toBe(applied)
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 minute' where id = ${id}`
    await admin().post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: randomUUID(), amount: 25 })
    expect(await card(id)).toMatchObject({ balance_cents: 2500, expires_at: null })
  })
})

describe('aviso previo al vencimiento', () => {
  it('llega una vez, N días antes, solo a tarjetas con saldo; con el saldo y la fecha', async () => {
    const soon = await sell(120), far = await sell(120), none = await sell(120)
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' + interval '3 days', google_link_opened_at = now() at time zone 'UTC' where id = ${soon.id}`
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' + interval '20 days', google_link_opened_at = now() at time zone 'UTC' where id = ${far.id}`
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' + interval '3 days', balance_cents = 0, google_link_opened_at = now() at time zone 'UTC' where id = ${none.id}`
    // Installed on an iPhone (Compose has no Google Wallet, so only an Apple registration makes a card reachable).
    for (const id of [soon.id, far.id, none.id]) await sql`insert into apple_pass_registrations (card_id, device_library_id, push_token) values (${id}, ${'dev-' + randomUUID()}, ${'tok-' + randomUUID()})`
    const hour = Number(new Date().toLocaleString('en-US', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }))
    expect((await admin().put(`/api/admin/loyalty/programs/${giftId}`, { name: 'Regalo vence E2E', typeConfig: giftRules(), notifications: { expiring: { enabled: true, days: 7, message: '{nombre}, tu saldo de {saldo} vence el {vence}.' }, sendHour: hour } })).status).toBe(200)
    tick(); tick()
    const log = await sql`select card_id, message from loyalty_notice_log where kind = 'expiring' and card_id = any(${[soon.id, far.id, none.id]}::uuid[])`
    expect(log.map((r) => r.card_id)).toEqual([soon.id])
    expect(log[0].message).toMatch(/^Cliente, tu saldo de \$120\.00 vence el \d{1,2} [a-z]{3} \d{4}\.$/)
  })
})
