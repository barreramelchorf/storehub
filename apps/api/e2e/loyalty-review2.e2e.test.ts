import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import postgres from 'postgres'
import { as, call, world } from './helpers'

// Second integration review of feat/loyalty-card-types (2026-12-08). Each case fails without its fix.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const sql = postgres(DATABASE_URL, { max: 2 })
const platform = (id: string, body: unknown) => call('PUT', `/api/platform/tenants/${id}`, { headers: { 'x-platform-key': PLATFORM_KEY }, body })
const TZ = 'America/Mexico_City'
const ymd = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: TZ })
const plusDays = (n: number) => ymd(new Date(Date.now() + n * 86_400_000))
const tick = () => JSON.parse(execFileSync('npx', ['tsx', 'src/scripts/notices-tick.ts'], { env: { ...process.env, DATABASE_URL, BUSINESS_TIMEZONE: TZ }, encoding: 'utf8' }).trim().split('\n').pop()!)
const admin = () => as(world().a, 'admin')
const expiry = (programId: string) => `/api/admin/loyalty/programs/${programId}/expiry`
const expMs = async (cardId: string) => (await sql`select (extract(epoch from expires_at) * 1000)::bigint::text as ms from loyalty_cards where id = ${cardId}`)[0].ms as string | null
const hourNow = () => Number(new Date().toLocaleString('en-US', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }))

let giftId = ''
const programs: string[] = []
async function newGift(name: string) {
  const r = await admin().post('/api/admin/loyalty/programs', { name, cardType: 'gift' })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  programs.push(r.body.id)
  return r.body.id as string
}
async function sell(programId: string, amount = 100) {
  const r = await admin().post('/api/admin/loyalty/gift-cards', { programId, requestId: randomUUID(), amount, customerName: 'Cliente revisión dos' })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body.card.id as string
}
/** A card installed on an iPhone (Compose has no Google Wallet): notices to it are queued, not skipped. */
const install = (cardId: string) => sql`insert into apple_pass_registrations (card_id, device_library_id, push_token) values (${cardId}, ${'dev-' + randomUUID()}, ${'tok-' + randomUUID()})`

beforeAll(async () => {
  expect((await platform(world().a.id, { multiProgramEnabled: true, cardTypesEnabled: true })).status).toBe(200)
  giftId = await newGift('Regalo revisión dos')
})
afterAll(async () => {
  for (const id of programs) await sql`delete from loyalty_programs where id = ${id}`
  await platform(world().a.id, { multiProgramEnabled: false, cardTypesEnabled: false })
  await sql.end()
})

describe('2. aplicar de nuevo la misma fecha después de cancelar vuelve a avisar', () => {
  it('aplicar → cancelar → aplicar → cancelar: dos avisos de cada tipo', async () => {
    const id = await sell(giftId)
    await install(id)
    const date = plusDays(50)
    for (let i = 0; i < 2; i++) {
      expect((await admin().post(expiry(giftId), { date })).status).toBe(200)
      expect((await admin().post(`${expiry(giftId)}/cancel`, { date })).status).toBe(200)
    }
    const kinds = (await sql`select kind from loyalty_notice_log where card_id = ${id} order by created_at`).map((r) => r.kind)
    expect(kinds).toEqual(['expiry_applied', 'expiry_cancelled', 'expiry_applied', 'expiry_cancelled'])
  })
})

describe('3. aplicaciones encimadas', () => {
  it('con una fecha posterior vigente, aplicar una anterior se rechaza; después de cancelarla, sí', async () => {
    const id = await sell(giftId)
    const later = plusDays(70), earlier = plusDays(40)
    expect((await admin().post(expiry(giftId), { date: later })).status).toBe(200)
    const refused = await admin().post(expiry(giftId), { date: earlier })
    expect(refused.status).toBe(409)
    expect(refused.body.error).toMatch(/^Ya hay un vencimiento aplicado el \d{1,2} [a-z]{3} \d{4}\. Cancélalo primero\.$/)
    // A later date than the live one is fine (it does not touch the cards already carrying the earlier one).
    expect((await admin().post(expiry(giftId), { date: plusDays(90) })).status).toBe(200)
    expect((await admin().post(`${expiry(giftId)}/cancel`, { date: plusDays(90) })).status).toBe(200)
    expect((await admin().post(`${expiry(giftId)}/cancel`, { date: later })).status).toBe(200)
    expect(await expMs(id)).toBeNull()
    expect((await admin().post(expiry(giftId), { date: earlier })).status).toBe(200)
    expect((await admin().post(`${expiry(giftId)}/cancel`, { date: earlier })).status).toBe(200)
    expect(await expMs(id)).toBeNull()
  })

  it('cancelar restaura la fecha anterior solo si la aplicación que la puso sigue vigente (si no, va más atrás)', async () => {
    // The API no longer lets two applications stack (case above), so the stacked state of older data is built here:
    // A (later date) set the card first; B (earlier date) on top, remembering that its previous date came from A.
    const programId = await newGift('Regalo encimado')
    const id = await sell(programId)
    const dateA = plusDays(80), dateB = plusDays(60)
    expect((await admin().post(expiry(programId), { date: dateA })).status).toBe(200)
    // Timestamps are copied inside SQL: the driver reads `timestamp` in the Mac's time zone and would shift them.
    const [a] = await sql`select id from loyalty_expiry_applications where program_id = ${programId} and expiry_date = ${dateA}`
    const [b] = await sql`insert into loyalty_expiry_applications (tenant_id, program_id, expiry_date, expires_at)
      values (${world().a.id}, ${programId}, ${dateB}, (${dateB}::date + interval '1 day' - interval '1 millisecond') + interval '6 hours') returning id`
    await sql`insert into loyalty_expiry_application_cards (application_id, card_id, previous_expires_at, previous_application_id)
      select ${b.id}, ${id}, a.expires_at, a.id from loyalty_expiry_applications a where a.id = ${a.id}`
    await sql`update loyalty_cards set expires_at = (select expires_at from loyalty_expiry_applications where id = ${b.id}) where id = ${id}`
    // Cancel A first (the card is on B's date: untouched), then B: the card must not end on A's cancelled date.
    expect((await admin().post(`${expiry(programId)}/cancel`, { date: dateA })).status).toBe(200)
    expect((await admin().post(`${expiry(programId)}/cancel`, { date: dateB })).status).toBe(200)
    expect(await expMs(id)).toBeNull()
  })
})

describe('3b. aviso al cancelar con otro vencimiento vigente (decisión A del dueño, 2026-12-08)', () => {
  it('30 nov y luego 31 dic: cancelar el 30 nov deja sus tarjetas sin vencimiento y la vista previa lo dice', async () => {
    const programId = await newGift('Regalo aviso al cancelar')
    const early = plusDays(40), late = plusDays(70)
    const a = await sell(programId) // has balance when the first date is applied
    expect((await admin().post(expiry(programId), { date: early })).status).toBe(200)
    const d = await sell(programId) // sold afterwards: only the second date reaches it
    const second = await admin().post(expiry(programId), { date: late })
    expect(second.status).toBe(200)
    expect(second.body.cards).toBe(1)
    const aDate = await expMs(a)

    // Preview of cancelling the first date: changes nothing and tells which cards would be left without expiry.
    const prev = await admin().get(`${expiry(programId)}/cancel?date=${early}`)
    expect(prev.status).toBe(200)
    expect(prev.body).toEqual({ date: early, cards: 1, withoutExpiry: 1, otherLive: [late] })
    expect(await expMs(a)).toBe(aDate)

    // Decision A: the card is left without expiry (it never got the notice of the second date).
    expect((await admin().post(`${expiry(programId)}/cancel`, { date: early })).status).toBe(200)
    expect(await expMs(a)).toBeNull()
    // Applying the live date again is a retry: it does not add the card. Cancelling it and applying again does.
    const again = await admin().post(expiry(programId), { date: late })
    expect(again.body.replay).toBe(true)
    expect(await expMs(a)).toBeNull()
    expect((await admin().post(`${expiry(programId)}/cancel`, { date: late })).status).toBe(200)
    expect((await admin().post(expiry(programId), { date: late })).body.cards).toBe(2)
    expect(await expMs(a)).toBe(await expMs(d))
  })

  it('con un solo vencimiento vigente la vista previa no trae otras fechas (el panel no agrega aviso)', async () => {
    const programId = await newGift('Regalo un vencimiento')
    await sell(programId)
    const date = plusDays(45)
    expect((await admin().post(expiry(programId), { date })).status).toBe(200)
    const prev = await admin().get(`${expiry(programId)}/cancel?date=${date}`)
    expect(prev.body).toEqual({ date, cards: 1, withoutExpiry: 1, otherLive: [] })
    expect((await admin().get(`${expiry(programId)}/cancel?date=${plusDays(46)}`)).status).toBe(409)
    expect((await admin().get(`${expiry(programId)}/cancel?date=2027-02-31`)).status).toBe(400)
  })
})

describe('4. D11: el aviso de vencimiento sale también en programas de saldo desactivados', () => {
  it('"expiring" sí; cumpleaños y "Te extrañamos" no', async () => {
    const programId = await newGift('Regalo desactivado avisos')
    const soon = await sell(programId)
    await install(soon)
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' + interval '3 days', last_scan_at = now() at time zone 'UTC' - interval '90 days' where id = ${soon}`
    const today = new Date().toLocaleDateString('en-CA', { timeZone: TZ })
    await sql`update loyalty_cards set birth_date = ${'1990' + today.slice(4)} where id = ${soon}`
    const notifications = {
      expiring: { enabled: true, days: 7, message: '{nombre}, tu saldo de {saldo} vence el {vence}.' },
      birthday: { enabled: true, message: 'Feliz cumpleaños {nombre}' },
      inactive: { enabled: true, days: 30, message: 'Te extrañamos {nombre}' },
      sendHour: hourNow(),
    }
    const put = await admin().put(`/api/admin/loyalty/programs/${programId}`, { name: 'Regalo desactivado avisos', active: false, notifications })
    expect(put.status, JSON.stringify(put.body)).toBe(200)
    tick()
    const kinds = (await sql`select kind from loyalty_notice_log where card_id = ${soon} order by kind`).map((r) => r.kind)
    expect(kinds).toEqual(['expiring'])
    // Applying and cancelling an expiry on the deactivated program also tells the customer.
    const other = await sell(giftId)
    await sql`update loyalty_cards set program_id = ${programId} where id = ${other}`
    await install(other)
    expect((await admin().post(expiry(programId), { date: plusDays(50) })).status).toBe(200)
    expect((await admin().post(`${expiry(programId)}/cancel`, { date: plusDays(50) })).status).toBe(200)
    expect((await sql`select kind from loyalty_notice_log where card_id = ${other} order by created_at`).map((r) => r.kind)).toEqual(['expiry_applied', 'expiry_cancelled'])
  })
})

describe('5. aplicar a muchas tarjetas (límite de 65,535 parámetros de Postgres)', () => {
  it('22,000 tarjetas con saldo: se aplica y se cancela', async () => {
    const programId = await newGift('Regalo masivo')
    const n = 22_000
    await sql`
      insert into loyalty_cards (tenant_id, program_id, customer_name, serial_number, member_code, auth_token, balance_cents, points)
      select ${world().a.id}, ${programId}, 'Cliente masivo', gen_random_uuid()::text, 'Q' || lpad(i::text, 7, '0'), md5(random()::text), 1000, 0
      from generate_series(1, ${n}) i`
    const date = plusDays(55)
    const r = await admin().post(expiry(programId), { date })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.cards).toBe(n)
    expect((await sql`select count(*)::int n from loyalty_cards where program_id = ${programId} and expires_at is not null`)[0].n).toBe(n)
    const c = await admin().post(`${expiry(programId)}/cancel`, { date })
    expect(c.status, JSON.stringify(c.body)).toBe(200)
    expect(c.body.cards).toBe(n)
  }, 300_000)
})

describe('9. dos programas del mismo tipo creados a la vez sin múltiples programas', () => {
  it('solo uno se crea (también por el endpoint antiguo, para el primer programa)', async () => {
    const store = world().b
    await sql`delete from loyalty_programs where tenant_id = ${store.id}`
    expect((await platform(store.id, { loyaltyEnabled: true, multiProgramEnabled: false, cardTypesEnabled: true })).status).toBe(200)
    try {
      const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => as(store).post('/api/admin/loyalty/programs', { name: `Regalo a la vez ${i}`, cardType: 'gift' })))
      expect(rs.filter((r) => r.status === 201)).toHaveLength(1)
      expect((await sql`select count(*)::int n from loyalty_programs where tenant_id = ${store.id} and card_type = 'gift'`)[0].n).toBe(1)
      await sql`delete from loyalty_programs where tenant_id = ${store.id}`
      const legacy = await Promise.all(Array.from({ length: 6 }, (_, i) => as(store).put('/api/admin/loyalty/program', { name: `Sellos a la vez ${i}` })))
      expect(legacy.filter((r) => r.status === 201)).toHaveLength(1)
      expect((await sql`select count(*)::int n from loyalty_programs where tenant_id = ${store.id}`)[0].n).toBe(1)
    } finally {
      await sql`delete from loyalty_programs where tenant_id = ${store.id}`
      await platform(store.id, { multiProgramEnabled: false, cardTypesEnabled: false })
    }
  })
})

describe('10. índices de 0044', () => {
  it('por tarjeta y por tienda', async () => {
    const names = (await sql`select indexname from pg_indexes where tablename in ('loyalty_expiry_applications', 'loyalty_expiry_application_cards')`).map((r) => r.indexname)
    expect(names).toEqual(expect.arrayContaining(['loyalty_expiry_application_cards_card_idx', 'loyalty_expiry_applications_tenant_idx']))
  })
})
