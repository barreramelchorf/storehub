import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { as, fakeCustomer, publicOf, world } from './helpers'
import { localNow } from '../src/lib/loyalty/scheduled-notices-logic'

// Scheduled notices (birthday, last visit) — .kiro/specs/loyalty-scheduled-notices.md.
// The tick runs on demand through src/scripts/notices-tick.ts (same code the worker runs every 15 min).
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const sql = postgres(DATABASE_URL, { max: 1 })
afterAll(async () => { await sql.end() })
const API_DIR = fileURLToPath(new URL('..', import.meta.url))
const TZ = 'America/Mexico_City'
const today = localNow(new Date(), TZ)
const birthdayToday = `1990-${String(today.month).padStart(2, '0')}-${String(today.day).padStart(2, '0')}`

function runTick(extraEnv: Record<string, string> = {}): { programs: number; queued: number; skipped: number; delivered: Record<string, number> } {
  const out = execFileSync('npx', ['tsx', 'src/scripts/notices-tick.ts'], {
    cwd: API_DIR, env: { ...process.env, DATABASE_URL, BUSINESS_TIMEZONE: TZ, ...extraEnv }, encoding: 'utf8',
  })
  return JSON.parse(out.trim().split('\n').pop() as string)
}

let programId: string
const cards: Record<string, string> = {}

async function enroll(tag: string) {
  const r = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...fakeCustomer(tag), programId })
  expect(r.status).toBe(201)
  return r.body.cardId as string
}
async function installOnIphone(cardId: string) {
  await sql`insert into apple_pass_registrations (card_id, device_library_id, push_token)
    values (${cardId}, ${'dev-' + crypto.randomUUID()}, ${'tok-' + crypto.randomUUID()})`
}

beforeAll(async () => {
  // One program per store without the multi-program add-on: turn the notices on in the existing one
  // (created by loyalty.e2e.test.ts) or create it if this file runs alone.
  const list = await as(world().a).get('/api/admin/loyalty/programs')
  const existing = list.body?.[0]
  const body = {
    name: existing?.name ?? 'Avisos E2E', pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 0,
    rewardThreshold: existing?.rewardThreshold ?? 5, rewardDescription: existing?.rewardDescription ?? 'Café gratis',
    notifications: {
      sendHour: 0,
      birthday: { enabled: true, message: '¡Feliz cumpleaños, {nombre}! En {negocio} te esperamos.' },
      inactive: { enabled: true, days: 7, message: '{nombre}, ¡te extrañamos! Te faltan {faltan}.' },
    },
  }
  const r = existing
    ? await as(world().a).put(`/api/admin/loyalty/programs/${existing.id}`, body)
    : await as(world().a).post('/api/admin/loyalty/programs', body)
  expect([200, 201]).toContain(r.status)
  programId = r.body.id
  cards.A = await enroll('cumple-instalada')
  cards.B = await enroll('cumple-sin-instalar')
  cards.C = await enroll('inactiva-instalada')
  cards.D = await enroll('cumple-e-inactiva')
  await sql`update loyalty_cards set birth_date = ${birthdayToday}, birth_year_unknown = true where id in ${sql([cards.A, cards.B, cards.D])}`
  await sql`update loyalty_cards set last_scan_at = (now() at time zone 'UTC') - interval '10 days' where id in ${sql([cards.C, cards.D])}`
  await sql`update loyalty_cards set created_at = (now() at time zone 'UTC') - interval '20 days' where id in ${sql([cards.A, cards.B, cards.C, cards.D])}`
  for (const id of [cards.A, cards.C, cards.D]) await installOnIphone(id)
})

const logOf = async (cardId: string) => sql`select kind, status, message from loyalty_notice_log where card_id = ${cardId} order by kind`

describe('avisos programados (worker)', () => {
  it('el worker de Compose arrancó la cola (esquema pgboss creado)', async () => {
    const [r] = await sql`select exists (select 1 from information_schema.schemata where schema_name = 'pgboss') as ok`
    expect(r.ok).toBe(true)
  })

  it('cumpleaños: llega a la tarjeta instalada (aunque el año sea de relleno) y se omite la no instalada', async () => {
    runTick()
    const a = await logOf(cards.A)
    expect(a.map((x) => [x.kind, x.status])).toEqual([['birthday', 'sent']])
    expect(a[0].message).toMatch(/^¡Feliz cumpleaños, /)
    const [cardA] = await sql`select last_notice from loyalty_cards where id = ${cards.A}`
    expect(cardA.last_notice).toBe(a[0].message) // iPhone: "Último aviso" lleva el texto
    expect((await logOf(cards.B)).map((x) => [x.kind, x.status])).toEqual([['birthday', 'skipped_not_installed']])
  })

  it('última visita: llega tras N días sin venir; el día de su cumpleaños solo recibe el de cumpleaños', async () => {
    expect((await logOf(cards.C)).map((x) => [x.kind, x.status])).toEqual([['inactive', 'sent']])
    expect((await logOf(cards.D)).map((x) => [x.kind, x.status])).toEqual([['birthday', 'sent']])
  })

  it('una segunda corrida no manda nada otra vez', async () => {
    const before = await sql`select count(*)::int as n from loyalty_notice_log where program_id = ${programId}`
    const r = runTick()
    const after = await sql`select count(*)::int as n from loyalty_notice_log where program_id = ${programId}`
    expect(after[0].n).toBe(before[0].n)
    expect(r.delivered.sent ?? 0).toBe(0)
  })

  it('si vuelve a venir y luego se ausenta otra vez, recibe un recordatorio nuevo', async () => {
    await sql`update loyalty_cards set last_scan_at = (now() at time zone 'UTC') - interval '8 days' where id = ${cards.C}`
    runTick()
    const c = await sql`select status from loyalty_notice_log where card_id = ${cards.C} and kind = 'inactive'`
    expect(c.map((x) => x.status)).toEqual(['sent', 'sent'])
  })

  it('el panel muestra el resumen de 30 días; el cajero no lo ve', async () => {
    const r = await as(world().a).get(`/api/admin/loyalty/programs/${programId}/notice-stats`)
    expect(r.status).toBe(200)
    expect(r.body.birthday).toMatchObject({ sent: 2, skipped_not_installed: 1 })
    expect(r.body.inactive).toMatchObject({ sent: 2 })
    expect((await as(world().a, 'cashier').get(`/api/admin/loyalty/programs/${programId}/notice-stats`)).status).toBe(403)
    expect((await as(world().b).get(`/api/admin/loyalty/programs/${programId}/notice-stats`)).body.birthday).toMatchObject({ sent: 0 })
  })
})

// Android (2026-12-05): with Google Wallet configured, cards that may be on Android also get scheduled notices
// (same rule as campaigns). A throwaway service account: Google rejects its token, so nothing is really sent; what
// matters here is who is selected.
describe('avisos programados en Android', () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const fakeGoogle = {
    GOOGLE_WALLET_ISSUER_ID: '3388000000000000000', GOOGLE_WALLET_CLIENT_EMAIL: 'e2e@example.invalid',
    GOOGLE_WALLET_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
  it('sin iPhone pero abrió el enlace de Google: recibe el de cumpleaños; nunca lo abrió: se omite', async () => {
    cards.E = await enroll('cumple-android')
    cards.F = await enroll('cumple-nunca-abrio-google')
    await sql`update loyalty_cards set birth_date = ${birthdayToday}, created_at = (now() at time zone 'UTC') - interval '20 days' where id in ${sql([cards.E, cards.F])}`
    await sql`update loyalty_cards set google_link_opened_at = now() where id = ${cards.E}`
    runTick(fakeGoogle)
    expect((await logOf(cards.E)).map((x) => [x.kind, x.status])).toEqual([['birthday', 'sent']])
    expect((await logOf(cards.F)).map((x) => [x.kind, x.status])).toEqual([['birthday', 'skipped_not_installed']])
  })
})

// Last-visit reminder goes out at the configured hour, counted in calendar days of the store's time zone
// (not elapsed hours). Clocks are injected with --now. America/Mexico_City is UTC-6 all year since 2022.
describe('última visita: sale a la hora configurada, no a la hora de la última visita', () => {
  const tick = (iso: string, extraEnv: Record<string, string> = {}) => {
    const out = execFileSync('npx', ['tsx', 'src/scripts/notices-tick.ts', `--now=${iso}`], {
      cwd: API_DIR, env: { ...process.env, DATABASE_URL, BUSINESS_TIMEZONE: TZ, ...extraEnv }, encoding: 'utf8',
    })
    return JSON.parse(out.trim().split('\n').pop() as string) as { delivered: Record<string, number> }
  }
  const inactiveOf = async (cardId: string) => (await sql`select status, period from loyalty_notice_log where card_id = ${cardId} and kind = 'inactive'`)
  const setSendHour = async (sendHour: number) => {
    const [prog] = (await as(world().a).get('/api/admin/loyalty/programs')).body
    const r = await as(world().a).put(`/api/admin/loyalty/programs/${prog.id}`, {
      name: prog.name, pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 0, rewardThreshold: prog.rewardThreshold, rewardDescription: prog.rewardDescription,
      notifications: { sendHour, birthday: { enabled: false, message: '' }, inactive: { enabled: true, days: 7, message: '{nombre}, ¡te extrañamos!' } },
    })
    expect(r.status).toBe(200)
    const back = await as(world().a).get('/api/admin/loyalty/programs')
    expect(back.body[0].notifications.sendHour).toBe(sendHour) // saved and read back
  }
  const cardsH: Record<string, string> = {}
  const visit = async (tag: string, lastScan: string | null, createdAt?: string) => {
    const id = await enroll(tag)
    await sql`update loyalty_cards set last_scan_at = ${lastScan}, created_at = ${createdAt ?? lastScan ?? '2030-01-01T00:00:00Z'}, birth_date = null where id = ${id}`
    await installOnIphone(id)
    return id
  }

  beforeAll(async () => {
    await setSendHour(10)
    // Last visits, all with 7 days of absence configured; due on local day Mar 8 unless noted.
    cardsH.G = await visit('visita-21h', '2030-03-02T03:00:00Z') // 21:00 local of Mar 1 (already Mar 2 in UTC)
    cardsH.J = await visit('visita-2359', '2030-03-02T05:59:00Z') // 23:59 local of Mar 1 -> due Mar 8
    cardsH.K = await visit('visita-0001', '2030-03-02T06:01:00Z') // 00:01 local of Mar 2 -> due Mar 9
    cardsH.L = await visit('nunca-vino', null, '2030-03-02T03:00:00Z') // never visited: enrollment date counts
    cardsH.M = await visit('demo', '2030-03-02T03:00:00Z')
    await sql`update loyalty_cards set demo_expires_at = '2031-01-01T00:00:00Z' where id = ${cardsH.M}`
  })
  // The store is shared by every e2e file: leave no cards behind (other files count the store's cards, e.g. campaigns).
  afterAll(async () => {
    const ids = Object.values(cardsH)
    if (ids.length) await sql`delete from loyalty_cards where id in ${sql(ids)}`
  })

  it('a las 09:00 locales (sendHour 10) no sale aunque ya toque ese día', () => {
    expect(tick('2030-03-08T15:00:00Z').delivered.sent ?? 0).toBe(0)
    return Promise.all(['G', 'J', 'K', 'L', 'M'].map(async (k) => expect(await inactiveOf(cardsH[k])).toEqual([])))
  })

  it('a las 10:00 locales sale una vez (visita a las 21:00, 23:59 y nunca vino); la de 00:01 y la demo no', async () => {
    tick('2030-03-08T16:00:00Z')
    for (const k of ['G', 'J', 'L']) expect(await inactiveOf(cardsH[k])).toMatchObject([{ status: 'sent' }])
    expect(await inactiveOf(cardsH.G)).toEqual([{ status: 'sent', period: '2030-03-01' }]) // period = local date, not UTC
    expect(await inactiveOf(cardsH.K)).toEqual([]) // 00:01 of Mar 2: due on Mar 9
    expect(await inactiveOf(cardsH.M)).toEqual([]) // demo card
  })

  it('a las 10:15 no se repite, ni en ticks posteriores del mismo día', async () => {
    const r = tick('2030-03-08T16:15:00Z')
    expect(r.delivered.sent ?? 0).toBe(0)
    tick('2030-03-09T05:00:00Z') // 23:00 local, K not due yet (due Mar 9)
    expect((await inactiveOf(cardsH.G)).length).toBe(1)
    expect(await inactiveOf(cardsH.K)).toEqual([])
  })

  it('si el worker estuvo caído a las 10:00, sale más tarde ese día', async () => {
    tick('2030-03-09T22:00:00Z') // 16:00 local of Mar 9: K is due (Mar 2 + 7)
    expect(await inactiveOf(cardsH.K)).toEqual([{ status: 'sent', period: '2030-03-02' }])
  })

  it('sendHour 0 manda desde las 00:00 locales; sendHour 23 espera a las 23:00', async () => {
    await setSendHour(23)
    const x = await visit('visita-sh23', '2030-03-12T15:00:00Z') // 09:00 local Mar 12 -> due Mar 19
    tick('2030-03-20T04:00:00Z') // 22:00 local Mar 19
    expect(await inactiveOf(x)).toEqual([])
    tick('2030-03-20T05:00:00Z') // 23:00 local
    expect(await inactiveOf(x)).toMatchObject([{ status: 'sent' }])
    await setSendHour(0)
    const y = await visit('visita-sh0', '2030-04-01T15:00:00Z') // Apr 1 09:00 local -> due Apr 8
    tick('2030-04-08T05:59:00Z') // 23:59 local Apr 7
    expect(await inactiveOf(y)).toEqual([])
    tick('2030-04-08T06:00:00Z') // 00:00 local Apr 8
    expect(await inactiveOf(y)).toMatchObject([{ status: 'sent' }])
  })

  it('otra BUSINESS_TIMEZONE (Tijuana, UTC-8 en invierno) usa su propio día', async () => {
    await setSendHour(10)
    // 2030-01-02T07:00Z is 01:00 on Jan 2 in Mexico City but 23:00 on Jan 1 in Tijuana
    const h = await visit('visita-tijuana', '2030-01-02T07:00:00Z')
    tick('2030-01-08T18:30:00Z', { BUSINESS_TIMEZONE: 'America/Tijuana' }) // 10:30 Jan 8 in Tijuana: due (Jan 1 + 7)
    expect(await inactiveOf(h)).toEqual([{ status: 'sent', period: '2030-01-01' }])
    const h2 = await visit('visita-cdmx', '2030-02-02T07:00:00Z')
    tick('2030-02-08T18:30:00Z') // 12:30 Feb 8 in Mexico City: not due (Feb 2 + 7 = Feb 9)
    expect(await inactiveOf(h2)).toEqual([])
    tick('2030-02-09T18:30:00Z')
    expect(await inactiveOf(h2)).toEqual([{ status: 'sent', period: '2030-02-02' }])
  })
})
