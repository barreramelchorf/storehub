import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import postgres from 'postgres'
import { as, call, fakeCustomer, publicOf, world } from './helpers'

// Fixes from the integration review of feat/loyalty-card-types (2026-12-07). Each case fails without its fix.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const sql = postgres(DATABASE_URL, { max: 2 })
const platform = (id: string, body: unknown) => call('PUT', `/api/platform/tenants/${id}`, { headers: { 'x-platform-key': PLATFORM_KEY }, body })
const TZ = 'America/Mexico_City'
const ymd = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: TZ })
const plusDays = (n: number) => ymd(new Date(Date.now() + n * 86_400_000))
const tick = () => JSON.parse(execFileSync('npx', ['tsx', 'src/scripts/notices-tick.ts'], { env: { ...process.env, DATABASE_URL, BUSINESS_TIMEZONE: TZ }, encoding: 'utf8' }).trim().split('\n').pop()!)
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms))

let giftId = '', cbId = '', cpId = '', dsId = ''
const admin = () => as(world().a, 'admin')
const cashier = () => as(world().a, 'cashier')
const code = async (cardId: string) => (await sql`select member_code from loyalty_cards where id = ${cardId}`)[0].member_code as string
const card = async (cardId: string) => (await sql`select balance_cents, uses_left, (extract(epoch from expires_at) * 1000)::bigint::text as exp_ms, (extract(epoch from pass_updated_at) * 1000)::bigint::text as pass_ms from loyalty_cards where id = ${cardId}`)[0]
const ledger = (cardId: string) => sql`select type, amount_cents from loyalty_transactions where card_id = ${cardId} order by created_at, id`
const op = (c: string, body: Record<string, unknown>, requestId = randomUUID()) => cashier().post('/api/admin/loyalty/operate', { code: c, requestId, ...body })
async function sell(amount: number, programId = giftId) {
  const r = await admin().post('/api/admin/loyalty/gift-cards', { programId, requestId: randomUUID(), amount, customerName: 'Cliente revision' })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return { id: r.body.card.id as string, code: await code(r.body.card.id) }
}
async function enroll(programId: string) {
  const r = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...fakeCustomer('rev'), programId })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return { id: r.body.cardId as string, code: await code(r.body.cardId) }
}
/** Wait until the background pass update (sendCardUpdate bumps pass_updated_at) runs, or time out. */
async function passTouchedAfter(cardId: string, beforeMs: number) {
  for (let i = 0; i < 30; i++) { if (Number((await card(cardId)).pass_ms) > beforeMs) return true; await sleep(100) }
  return false
}
async function oldPass(cardId: string) {
  await sql`update loyalty_cards set pass_updated_at = now() at time zone 'UTC' - interval '1 day' where id = ${cardId}`
  return Number((await card(cardId)).pass_ms)
}

beforeAll(async () => {
  expect((await platform(world().a.id, { multiProgramEnabled: true, cardTypesEnabled: true })).status).toBe(200)
  giftId = (await admin().post('/api/admin/loyalty/programs', { name: 'Regalo revision', cardType: 'gift' })).body.id
  cbId = (await admin().post('/api/admin/loyalty/programs', { name: 'Cashback revision', cardType: 'cashback', typeConfig: { percentBp: 500 } })).body.id
  cpId = (await admin().post('/api/admin/loyalty/programs', { name: 'Cupon revision', cardType: 'coupon', typeConfig: { description: 'Postre', uses: 5 } })).body.id
  dsId = (await admin().post('/api/admin/loyalty/programs', { name: 'Descuento revision', cardType: 'discount', typeConfig: { percentBp: 1000 } })).body.id
})
afterAll(async () => {
  await sql`drop trigger if exists e2e_fail_expire on loyalty_transactions`
  await sql`drop function if exists e2e_fail_expire()`
  for (const id of [giftId, cbId, cpId, dsId]) if (id) await sql`delete from loyalty_programs where id = ${id}`
  await platform(world().a.id, { multiProgramEnabled: false, cardTypesEnabled: false })
  await sql.end()
})

describe('1. compra con saldo + cashback: todo o nada', () => {
  it('si el cashback no cabe (tope de saldo) se deshace también el gasto; el reintento con la misma clave no responde 200', async () => {
    const { id, code: c } = await enroll(cbId)
    await sql`update loyalty_cards set balance_cents = 99999900 where id = ${id}` // $1.00 debajo del tope de $1,000,000.00
    const reqId = randomUUID()
    const r = await op(c, { op: 'purchase', amount: 2000, useBalance: 1 }, reqId) // gasta $1, ganaría $99.95: no cabe
    expect(r.status).toBe(409)
    expect(r.body.error).toMatch(/no puede pasar de \$1,000,000\.00/)
    expect((await card(id)).balance_cents).toBe(99999900)
    expect(await ledger(id)).toHaveLength(0)
    const again = await op(c, { op: 'purchase', amount: 2000, useBalance: 1 }, reqId)
    expect(again.status).toBe(409)
    expect((await card(id)).balance_cents).toBe(99999900)
  })
})

describe('2. cancelar solo deshace las tarjetas que se aplicaron', () => {
  it('con regla de 6 meses: cancelar devuelve la fecha de la regla (no la borra); una fecha igual a la regla no se toca; una fecha no aplicada se rechaza', async () => {
    expect((await admin().put(`/api/admin/loyalty/programs/${giftId}`, { name: 'Regalo revision', typeConfig: { expiresMonths: 6 } })).status).toBe(200)
    const a = await sell(100) // vence en 6 meses por la regla
    const ruleMs = (await card(a.id)).exp_ms
    const date = plusDays(60)
    expect((await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry`, { date })).body.cards).toBeGreaterThanOrEqual(1)
    expect((await card(a.id)).exp_ms).not.toBe(ruleMs)
    const cancelled = await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry/cancel`, { date })
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200)
    expect((await card(a.id)).exp_ms).toBe(ruleMs) // la fecha de la regla, no null
    // Same day as the rule: the card was not part of the application, cancelling does not clear its rule date.
    const ruleDay = ymd(new Date(Number(ruleMs)))
    await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry`, { date: ruleDay })
    await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry/cancel`, { date: ruleDay })
    expect((await card(a.id)).exp_ms).toBe(ruleMs)
    const never = await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry/cancel`, { date: plusDays(90) })
    expect(never.status).toBe(409)
    expect(never.body.error).toBe('No hay un vencimiento aplicado para esa fecha.')
    // A card reloaded after the application keeps its renewed date when the application is cancelled.
    const b = await sell(100)
    const d2 = plusDays(45)
    await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry`, { date: d2 })
    await admin().post(`/api/admin/loyalty/cards/${b.id}/topup`, { requestId: randomUUID(), amount: 10 })
    const renewed = (await card(b.id)).exp_ms
    await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry/cancel`, { date: d2 })
    expect((await card(b.id)).exp_ms).toBe(renewed)
    expect((await admin().put(`/api/admin/loyalty/programs/${giftId}`, { name: 'Regalo revision', typeConfig: { expiresMonths: null } })).status).toBe(200)
  })
})

describe('3. aplicar: el reintento encola los avisos que falten', () => {
  it('una aplicación guardada sin avisos (caída después del commit): el reintento crea y encola uno por tarjeta, sin duplicar', async () => {
    await sql`update loyalty_cards set status = 'voided', balance_cents = 0 where program_id = ${giftId}`
    const a = await sell(100)
    await sql`insert into apple_pass_registrations (card_id, device_library_id, push_token) values (${a.id}, ${'dev-' + randomUUID()}, ${'tok-' + randomUUID()})`
    const date = plusDays(50)
    const until = (await sql`select ((${date}::date + 1)::timestamp at time zone 'America/Mexico_City' at time zone 'UTC' - interval '1 millisecond') as u`)[0].u
    const [app] = await sql`insert into loyalty_expiry_applications (tenant_id, program_id, expiry_date, expires_at, created_by) values (${world().a.id}, ${giftId}, ${date}, ${until}, ${world().a.adminId}) returning id`
    await sql`insert into loyalty_expiry_application_cards (application_id, card_id, previous_expires_at) values (${app.id}, ${a.id}, null)`
    await sql`update loyalty_cards set expires_at = ${until} where id = ${a.id}`
    const r = await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry`, { date })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ replay: true, cards: 1, queued: 1 })
    const again = await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry`, { date })
    expect(again.body.replay).toBe(true)
    const rows = await sql`select status from loyalty_notice_log where card_id = ${a.id} and kind = 'expiry_applied'`
    expect(rows).toHaveLength(1)
    const jobs = await sql`select count(*)::int n from pgboss.job where name = 'loyalty-expiry-notice-send' and data->>'logId' in (select id::text from loyalty_notice_log where card_id = ${a.id})`
    expect(jobs[0].n).toBe(1)
    await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry/cancel`, { date })
  })
})

describe('4. si una operación rechazada venció un saldo, el pase se reemite', () => {
  it('gasto rechazado por saldo vencido', async () => {
    const { id, code: c } = await sell(100)
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 minute' where id = ${id}`
    const before = await oldPass(id)
    expect((await op(c, { op: 'spend', amount: 10 })).status).toBe(409)
    expect((await card(id)).balance_cents).toBe(0)
    expect(await passTouchedAfter(id, before)).toBe(true)
  })
  it('compra de cashback con saldo rechazada y reversa rechazada', async () => {
    const x = await enroll(cbId)
    await sql`update loyalty_cards set balance_cents = 5000, expires_at = now() at time zone 'UTC' - interval '1 minute' where id = ${x.id}`
    let before = await oldPass(x.id)
    expect((await op(x.code, { op: 'purchase', amount: 100, useBalance: 10 })).status).toBe(409)
    expect(await passTouchedAfter(x.id, before)).toBe(true)
    const y = await sell(100)
    await op(y.code, { op: 'spend', amount: 40 })
    const [spend] = await sql`select id from loyalty_transactions where card_id = ${y.id} and type = 'spend'`
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 minute' where id = ${y.id}`
    before = await oldPass(y.id)
    expect((await admin().post(`/api/admin/loyalty/movements/${spend.id}/reverse`, { note: 'x' })).status).toBe(409)
    expect(await passTouchedAfter(y.id, before)).toBe(true)
  })
  it('ajuste positivo rechazado (D12) en una tarjeta con saldo vencido', async () => {
    const { id } = await sell(100)
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 minute' where id = ${id}`
    const before = await oldPass(id)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/balance-adjust`, { amount: 5, note: 'x' })).status).toBe(409)
    expect(await passTouchedAfter(id, before)).toBe(true)
  })
  it('recarga rechazada (monto sobre el máximo por operación) en una tarjeta con saldo vencido', async () => {
    const { id } = await sell(100)
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 minute' where id = ${id}`
    const before = await oldPass(id)
    const r = await admin().post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: randomUUID(), amount: 999999 })
    expect(r.status, JSON.stringify(r.body)).toBe(400)
    expect((await card(id)).balance_cents).toBe(0)
    expect(await passTouchedAfter(id, before)).toBe(true)
  })
})

describe('5. la pasada de vencimiento no se detiene por una tarjeta ni detiene los avisos', () => {
  it('una tarjeta que falla se salta y las demás vencen; los avisos de cumpleaños salen en el mismo tick', async () => {
    const bad = await sell(100), good = await sell(100)
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 minute' where id = any(${[bad.id, good.id]}::uuid[])`
    await sql.unsafe(`create or replace function e2e_fail_expire() returns trigger language plpgsql as $$ begin
      if new.type = 'expire' and new.card_id = '${bad.id}' then raise exception 'falla simulada'; end if; return new; end $$`)
    await sql`drop trigger if exists e2e_fail_expire on loyalty_transactions`
    await sql`create trigger e2e_fail_expire before insert on loyalty_transactions for each row execute function e2e_fail_expire()`
    // A stamps-like birthday notice due now on another program of the store (the cashback one) to prove notices still run.
    const bday = await enroll(cbId)
    const today = ymd(new Date())
    const hour = Number(new Date().toLocaleString('en-US', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }))
    await sql`update loyalty_cards set birth_date = ${'1990' + today.slice(4)} where id = ${bday.id}`
    await sql`insert into apple_pass_registrations (card_id, device_library_id, push_token) values (${bday.id}, ${'dev-' + randomUUID()}, ${'tok-' + randomUUID()})`
    expect((await admin().put(`/api/admin/loyalty/programs/${cbId}`, { name: 'Cashback revision', typeConfig: { percentBp: 500 }, notifications: { birthday: { enabled: true, message: 'Feliz' }, sendHour: hour } })).status).toBe(200)
    const out = tick()
    expect((await card(good.id)).balance_cents).toBe(0)
    expect((await card(bad.id)).balance_cents).toBe(10000)
    expect(out.delivered?.sent ?? 0).toBeGreaterThanOrEqual(1)
    expect(await sql`select 1 from loyalty_notice_log where card_id = ${bday.id} and kind = 'birthday'`).toHaveLength(1)
    await sql`drop trigger e2e_fail_expire on loyalty_transactions`
    tick()
    expect((await card(bad.id)).balance_cents).toBe(0) // the next tick retries it
    await admin().put(`/api/admin/loyalty/programs/${cbId}`, { name: 'Cashback revision', typeConfig: { percentBp: 500 }, notifications: {} })
  })
})

describe('6. fechas imposibles', () => {
  it('31 de febrero, 30 de febrero y 31 de abril se rechazan al aplicar, al cancelar y en la vigencia de cupón y descuento', async () => {
    const y = new Date().getFullYear() + 1
    for (const bad of [`${y}-02-31`, `${y}-02-30`, `${y}-04-31`, `${y}-13-01`]) {
      expect((await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry`, { date: bad })).body.error, bad).toBe('Elige una fecha válida.')
      expect((await admin().get(`/api/admin/loyalty/programs/${giftId}/expiry?date=${bad}`)).status, bad).toBe(400)
      expect((await admin().post(`/api/admin/loyalty/programs/${giftId}/expiry/cancel`, { date: bad })).status, bad).toBe(400)
      expect((await admin().post('/api/admin/loyalty/programs', { name: 'X', cardType: 'coupon', typeConfig: { description: 'x', validity: { mode: 'until', until: bad } } })).status, bad).toBe(400)
      expect((await admin().post('/api/admin/loyalty/programs', { name: 'X', cardType: 'discount', typeConfig: { percentBp: 1000, validity: { mode: 'until', until: bad } } })).status, bad).toBe(400)
    }
  })
})

describe('7. una clave repetida en otra tarjeta no responde con los datos de la otra', () => {
  it('gasto, compra, cupón y descuento', async () => {
    const pairs: Array<[Record<string, unknown>, { id: string; code: string }, { id: string; code: string }]> = [
      [{ op: 'spend', amount: 10 }, await sell(100), await sell(100)],
      [{ op: 'purchase', amount: 100 }, await enroll(cbId), await enroll(cbId)],
      [{ op: 'coupon' }, await enroll(cpId), await enroll(cpId)],
      [{ op: 'discount' }, await enroll(dsId), await enroll(dsId)],
    ]
    for (const [body, a, b] of pairs) {
      const reqId = randomUUID()
      expect((await op(a.code, body, reqId)).status, String(body.op)).toBe(200)
      const before = await card(b.id)
      const other = await op(b.code, body, reqId)
      expect(other.status, String(body.op)).toBe(409)
      expect(other.body.error).toBe('Esta operación ya se registró en otra tarjeta. Vuelve a escanear la tarjeta.')
      expect(other.body.card).toBeUndefined()
      expect(await card(b.id)).toEqual(before)
    }
  })
})

describe('D12. ajuste positivo sobre una tarjeta vencida', () => {
  it('regalo y cashback: se rechaza con su mensaje; el negativo sí pasa', async () => {
    const g = await sell(100)
    await sql`update loyalty_cards set expires_at = '2026-01-01T05:59:59.999' where id = ${g.id}`
    const r = await admin().post(`/api/admin/loyalty/cards/${g.id}/balance-adjust`, { amount: 5, note: 'x' })
    expect(r.status).toBe(409)
    expect(r.body.error).toBe('Esta tarjeta venció el 31 dic 2025. Para darle saldo usa Recargar.')
    expect((await card(g.id)).balance_cents).toBe(0) // expired by the operation, nothing added
    const cb = await enroll(cbId)
    await sql`update loyalty_cards set balance_cents = 2000, expires_at = '2026-01-01T05:59:59.999' where id = ${cb.id}`
    const r2 = await admin().post(`/api/admin/loyalty/cards/${cb.id}/balance-adjust`, { amount: 5, note: 'x' })
    expect(r2.body.error).toBe('Esta tarjeta venció el 31 dic 2025. El saldo vuelve con su siguiente compra.')
    // Negative adjustments are unchanged (here: nothing left to take after the expiry).
    const live = await sell(100)
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' + interval '10 days' where id = ${live.id}`
    expect((await admin().post(`/api/admin/loyalty/cards/${live.id}/balance-adjust`, { amount: -5, note: 'x' })).status).toBe(200)
    expect((await admin().post(`/api/admin/loyalty/cards/${live.id}/balance-adjust`, { amount: 5, note: 'x' })).status).toBe(200)
  })
})

describe('D11. programa desactivado', () => {
  it('regalo: se gasta y se revierte; no se vende ni se recarga. Cupón y descuento: "Programa inactivo"', async () => {
    const g = await sell(100)
    await op(g.code, { op: 'spend', amount: 30 })
    const [spend] = await sql`select id from loyalty_transactions where card_id = ${g.id} and type = 'spend'`
    const cp = await enroll(cpId), ds = await enroll(dsId)
    await sql`update loyalty_programs set active = false where id = any(${[giftId, cpId, dsId]}::uuid[])`
    try {
      // The cashier scans first: the card shows, in spend-only mode. Coupon and discount cards still refuse the scan.
      const scan = await cashier().post('/api/admin/loyalty/scan', { cardId: g.code, via: 'qr' })
      expect(scan.status, JSON.stringify(scan.body)).toBe(200)
      expect(scan.body).toMatchObject({ cardType: 'gift', spendOnly: true, canSpend: true })
      for (const c of [cp, ds]) expect((await cashier().post('/api/admin/loyalty/scan', { cardId: c.code, via: 'qr' })).body.error).toBe('Programa inactivo')
      expect((await op(g.code, { op: 'spend', amount: 10 })).status).toBe(200)
      expect((await admin().post(`/api/admin/loyalty/movements/${spend.id}/reverse`, { note: 'error' })).status).toBe(200)
      expect((await card(g.id)).balance_cents).toBe(9000)
      expect((await admin().post(`/api/admin/loyalty/cards/${g.id}/topup`, { requestId: randomUUID(), amount: 10 })).body.error).toBe('Programa inactivo')
      expect((await admin().post('/api/admin/loyalty/gift-cards', { programId: giftId, requestId: randomUUID(), amount: 10 })).body.error).toBe('Programa inactivo')
      expect((await op(cp.code, { op: 'coupon' })).body.error).toBe('Programa inactivo')
      expect((await op(ds.code, { op: 'discount' })).body.error).toBe('Programa inactivo')
      // The balance keeps expiring with its rule while deactivated.
      await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 minute' where id = ${g.id}`
      tick()
      expect((await card(g.id)).balance_cents).toBe(0)
    } finally {
      await sql`update loyalty_programs set active = true where id = any(${[giftId, cpId, dsId]}::uuid[])`
    }
  })
})
