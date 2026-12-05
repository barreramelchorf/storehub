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
