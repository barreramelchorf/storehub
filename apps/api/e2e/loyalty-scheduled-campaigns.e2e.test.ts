import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { zonedWallClockToUtc, wallClockOf } from '@storehub/schemas'
import { as, fakeCustomer, publicOf, world } from './helpers'

// Scheduled campaigns (.kiro/specs/loyalty-scheduled-campaigns.md). The API validates against the real clock, so the
// campaigns are created for a valid time tomorrow and "time passes" by moving scheduled_at into the past in the database;
// the real worker (a tick every minute) then does the sending. Waiting for ticks makes this file take a few minutes.
// Locally Google Wallet is not configured: "reachable" = an iPhone registered.
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const sql = postgres(DATABASE_URL, { max: 1 })
const REPO = fileURLToPath(new URL('../../..', import.meta.url))
const TZ = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
let programId = ''
let createdProgram = false
const cards: string[] = []
const created: string[] = []

const tomorrow = (time: string, plusDays = 1) => {
  const d = new Date(Date.now() + plusDays * 86_400_000)
  const day = wallClockOf(d, TZ).date
  return zonedWallClockToUtc(day, time, TZ)!
}
const iso = (d: Date) => d.toISOString()
const A = () => as(world().a)
async function schedule(message: string, at: Date, extra: Record<string, unknown> = {}) {
  const r = await A().post('/api/admin/loyalty/campaigns', { message, programId, scheduledAt: iso(at), ...extra })
  if (r.status === 201) created.push(r.body.id)
  return r
}
const row = async (id: string) => (await sql`select * from loyalty_campaigns where id = ${id}`)[0]
// Insert a campaign directly (states the API would not create) and track it for cleanup.
async function insertCampaign(v: { message: string; status: string; scheduledAt?: Date | null; claimedAt?: Date | null; expiresAt?: Date | null; programId?: string; tenantId?: string }) {
  const [r] = await sql`insert into loyalty_campaigns (tenant_id, program_id, message, status, scheduled_at, claimed_at, expires_at, created_by)
    values (${v.tenantId ?? world().a.id}, ${v.programId ?? programId}, ${v.message}, ${v.status}, ${v.scheduledAt ?? null}, ${v.claimedAt ?? null}, ${v.expiresAt ?? null},
      (select id from users where tenant_id = ${world().a.id} limit 1)) returning id`
  created.push(r.id)
  return r.id as string
}
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000)
async function waitFor(fn: () => Promise<boolean>, seconds = 170) {
  for (let i = 0; i < seconds; i++) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 1000)) }
  return false
}
const statusOf = async (id: string) => (await row(id)).status as string
const compose = (...args: string[]) => execFileSync('docker', ['compose', ...args], { cwd: REPO, encoding: 'utf8', env: process.env })
const jobsFor = async (id: string) => (await sql`select count(*)::int as n from pgboss.job where name = 'loyalty-campaign-send' and data->>'campaignId' = ${id}`)[0].n as number

async function enroll(tag: string) {
  const r = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...fakeCustomer(tag), programId })
  expect([200, 201]).toContain(r.status)
  return r.body.cardId as string
}

beforeAll(async () => {
  const [t] = await sql`select config->'modules'->>'loyalty' as loyalty from tenants where id = ${world().a.id}`
  expect(t.loyalty).toBe('true')
  const [p] = await sql`select id from loyalty_programs where tenant_id = ${world().a.id} order by created_at limit 1`
  if (p) {
    programId = p.id
    await sql`update loyalty_programs set active = true where id = ${programId}`
  } else {
    const c = await A().post('/api/admin/loyalty/programs', { name: 'Programadas E2E', pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1 })
    expect(c.status).toBe(201)
    programId = c.body.id
    createdProgram = true
  }
  for (let i = 0; i < 3; i++) {
    const id = await enroll(`sched-${i}`)
    await sql`insert into apple_pass_registrations (card_id, device_library_id, push_token) values (${id}, ${'dev-' + crypto.randomUUID()}, ${'tok-' + crypto.randomUUID()})`
    cards.push(id)
  }
  // Campaigns left by other files must not sit within the hour of ours (the API refuses a clash).
  await sql`delete from loyalty_campaigns where program_id = ${programId} and status in ('scheduled', 'pending', 'sending')`
})
afterAll(async () => {
  try { compose('start', 'worker') } catch { /* already running */ }
  if (created.length) await sql`delete from loyalty_campaigns where id in ${sql(created)}`
  await sql`delete from loyalty_cards where id in ${sql(cards)}`
  if (createdProgram) await sql`delete from loyalty_programs where id = ${programId}`
  else await sql`update loyalty_programs set active = true where id = ${programId}`
  await sql`update tenants set config = jsonb_set(config, '{modules,loyalty}', 'true') where id = ${world().a.id}`
  await sql.end()
})

describe('programar: reglas de la API', () => {
  it('guarda el instante en UTC a partir de la hora de la tienda y lo lista como programada', async () => {
    const at = tomorrow('12:00', 3)
    const r = await schedule('Oferta programada e2e', at)
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ status: 'scheduled', message: 'Oferta programada e2e', programId })
    expect(new Date(r.body.scheduledAt).toISOString()).toBe(iso(at))
    expect(wallClockOf(new Date(r.body.scheduledAt), TZ).time).toBe('12:00')
    const list = (await A().get('/api/admin/loyalty/campaigns')).body
    expect(list.find((c: any) => c.id === r.body.id)).toMatchObject({ status: 'scheduled' })
  })

  it('rechaza pasado, menos de 5 minutos, más de 90 días', async () => {
    for (const [label, at, text] of [
      ['pasado', new Date(Date.now() - 3600_000), /al menos 5 minutos/],
      ['muy cercano', new Date(Date.now() + 2 * 60_000), /al menos 5 minutos/],
      ['muy lejano', tomorrow('12:00', 120), /90 días/],
    ] as const) {
      const r = await schedule(`rechazada ${label}`, at)
      expect(r.status, label).toBe(400)
      expect(r.body.error, label).toMatch(text)
    }
    expect((await A().post('/api/admin/loyalty/campaigns', { message: 'x', programId, scheduledAt: 'mañana' })).status).toBe(400)
    expect((await schedule('vence antes', tomorrow('12:00', 6), { expiresAt: iso(tomorrow('11:00', 6)) })).status).toBe(400)
    expect((await schedule('', tomorrow('12:00', 6))).status).toBe(400)
  })

  it('acepta cualquier hora del día, también de madrugada', async () => {
    for (const [i, t] of ['03:00', '23:30'].entries()) {
      const r = await schedule(`de madrugada ${t}`, tomorrow(t, 40 + i * 2))
      expect(r.status, t).toBe(201)
      expect((await row(r.body.id)).status).toBe('scheduled')
    }
  })

  it('el cajero no ve ni toca campañas', async () => {
    const c = as(world().a, 'cashier')
    const id = (await schedule('para el cajero', tomorrow('12:00', 7))).body.id
    expect((await c.get('/api/admin/loyalty/campaigns')).status).toBe(403)
    expect((await c.post('/api/admin/loyalty/campaigns', { message: 'x', programId, scheduledAt: iso(tomorrow('12:00', 8)) })).status).toBe(403)
    expect((await c.put(`/api/admin/loyalty/campaigns/${id}`, { message: 'y' })).status).toBe(403)
    expect((await c.post(`/api/admin/loyalty/campaigns/${id}/cancel`)).status).toBe(403)
    expect((await row(id)).status).toBe('scheduled')
  })

  it('dos ofertas del mismo programa con menos de una hora de separación: se rechaza la segunda; con una hora, sí', async () => {
    const base = tomorrow('12:00', 10)
    const first = await schedule('primera', base)
    expect(first.status).toBe(201)
    const close = await schedule('segunda', new Date(base.getTime() + 30 * 60_000))
    expect(close.status).toBe(409)
    expect(close.body.error).toMatch(/Deja al menos 1 hora/)
    expect((await schedule('tercera', new Date(base.getTime() - 59 * 60_000))).status).toBe(409)
    expect((await schedule('cuarta', new Date(base.getTime() + 60 * 60_000))).status).toBe(201)
  })

  it('"enviar ahora" se rechaza si hay una programada dentro de la próxima hora del mismo programa', async () => {
    const id = await insertCampaign({ message: 'en 30 min', status: 'scheduled', scheduledAt: new Date(Date.now() + 30 * 60_000) })
    const r = await A().post('/api/admin/loyalty/campaigns', { message: 'ahora', programId })
    expect(r.status).toBe(409)
    await sql`delete from loyalty_campaigns where id = ${id}`
    // once nothing is scheduled nearby, sending right away works as before (and two immediate sends in a row are still allowed)
    for (const message of ['ahora 1 e2e', 'ahora 2 e2e']) {
      const ok = await A().post('/api/admin/loyalty/campaigns', { message, programId })
      expect(ok.status).toBe(201)
      expect(ok.body.status).toBe('pending')
      created.push(ok.body.id)
    }
  })

  it('un programa desactivado no admite programar', async () => {
    await sql`update loyalty_programs set active = false where id = ${programId}`
    const r = await schedule('programa apagado', tomorrow('12:00', 20))
    await sql`update loyalty_programs set active = true where id = ${programId}`
    expect(r.status).toBe(409)
  })
})

describe('editar y cancelar antes de que salga', () => {
  it('edita mensaje y fecha; valida la fecha nueva; deja registro de auditoría', async () => {
    const at = tomorrow('15:00', 30)
    const id = (await schedule('antes', at)).body.id
    const r1 = await A().put(`/api/admin/loyalty/campaigns/${id}`, { message: 'después' })
    expect(r1.status).toBe(200)
    expect(r1.body).toMatchObject({ message: 'después', status: 'scheduled' })
    expect(new Date(r1.body.scheduledAt).toISOString()).toBe(iso(at))
    const newAt = tomorrow('17:30', 30)
    const r2 = await A().put(`/api/admin/loyalty/campaigns/${id}`, { scheduledAt: iso(newAt), expiresAt: iso(tomorrow('18:00', 31)) })
    expect(r2.status).toBe(200)
    expect(new Date(r2.body.scheduledAt).toISOString()).toBe(iso(newAt))
    expect((await A().put(`/api/admin/loyalty/campaigns/${id}`, { scheduledAt: iso(tomorrow('12:00', 120)) })).status).toBe(400)
    expect((await A().put(`/api/admin/loyalty/campaigns/${id}`, { scheduledAt: iso(new Date(Date.now() - 1000)) })).status).toBe(400)
    expect((await A().put(`/api/admin/loyalty/campaigns/${id}`, { expiresAt: iso(tomorrow('08:00', 30)) })).status).toBe(400)
    expect((await A().put(`/api/admin/loyalty/campaigns/${id}`, {})).status).toBe(400)
    const audit = await sql`select event_type, user_id from audit_log where entity_id = ${id} order by created_at`
    expect(audit.map((a) => a.event_type)).toEqual(['loyalty_campaign_scheduled', 'loyalty_campaign_updated', 'loyalty_campaign_updated'])
    expect(audit[0].user_id).toBe(world().a.adminId)
  })

  it('editar la fecha respeta la separación de una hora con las demás (pero no choca consigo misma)', async () => {
    const a = tomorrow('10:00', 40), b = tomorrow('13:00', 40)
    const idA = (await schedule('A', a)).body.id
    await schedule('B', b)
    expect((await A().put(`/api/admin/loyalty/campaigns/${idA}`, { scheduledAt: iso(new Date(b.getTime() - 30 * 60_000)) })).status).toBe(409)
    expect((await A().put(`/api/admin/loyalty/campaigns/${idA}`, { scheduledAt: iso(new Date(a.getTime() + 10 * 60_000)) })).status).toBe(200)
  })

  it('cancela, deja quién y cuándo, y ya no se puede editar ni cancelar otra vez', async () => {
    const id = (await schedule('para cancelar', tomorrow('11:00', 50))).body.id
    const r = await A().post(`/api/admin/loyalty/campaigns/${id}/cancel`)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ status: 'cancelled', cancelReason: 'owner', cancelledBy: world().a.adminId })
    expect(r.body.cancelledAt).toBeTruthy()
    const again = await A().post(`/api/admin/loyalty/campaigns/${id}/cancel`)
    expect(again.status).toBe(409)
    expect((await A().put(`/api/admin/loyalty/campaigns/${id}`, { message: 'x' })).status).toBe(409)
    const audit = await sql`select event_type from audit_log where entity_id = ${id} order by created_at`
    expect(audit.map((a) => a.event_type)).toEqual(['loyalty_campaign_scheduled', 'loyalty_campaign_cancelled'])
  })

  it('otra tienda no puede ver, editar ni cancelar mi campaña', async () => {
    const id = (await schedule('de la tienda A', tomorrow('11:00', 60))).body.id
    const b = as(world().b)
    expect((await b.get(`/api/admin/loyalty/campaigns/${id}`)).status).toBe(404)
    expect((await b.put(`/api/admin/loyalty/campaigns/${id}`, { message: 'x' })).status).toBe(404)
    expect((await b.post(`/api/admin/loyalty/campaigns/${id}/cancel`)).status).toBe(404)
    expect((await row(id)).status).toBe('scheduled')
  })

  it('una campaña ya reclamada por el worker no se edita ni se cancela', async () => {
    for (const status of ['pending', 'sending', 'sent', 'failed']) {
      const id = await insertCampaign({ message: status, status, scheduledAt: minutesAgo(1) })
      const put = await A().put(`/api/admin/loyalty/campaigns/${id}`, { message: 'x' })
      const del = await A().post(`/api/admin/loyalty/campaigns/${id}/cancel`)
      expect([put.status, del.status], status).toEqual([409, 409])
      expect(del.body.error).toMatch(/ya empezó a enviarse/)
      expect((await row(id)).status).toBe(status)
    }
  })
})

describe('el worker la envía a la hora, una sola vez', () => {
  it('no sale antes de su hora; sale cuando llega; una sola vez; después ya no se edita ni se cancela', async () => {
    const future = (await schedule('futura e2e {nombre}', tomorrow('12:00', 70))).body.id
    const due = (await schedule('Hola {nombre}, oferta programada e2e', tomorrow('12:00', 71))).body.id
    const offerBefore = await sql`select id, current_offer from loyalty_cards where id in ${sql(cards)}`
    // time passes for `due` only
    await sql`update loyalty_campaigns set scheduled_at = ${minutesAgo(1)} where id = ${due}`
    expect(await waitFor(async () => (await statusOf(due)) === 'sent')).toBe(true)

    const c = await row(due)
    expect(c.status).toBe('sent')
    expect(c.claimed_at).toBeTruthy()
    expect(c.sent_count).toBe(c.target_count)
    expect(c.sent_count).toBeGreaterThanOrEqual(3)
    expect(await jobsFor(due)).toBe(1)
    const offers = await sql`select customer_name, current_offer from loyalty_cards where id in ${sql(cards)}`
    for (const o of offers) expect(o.current_offer).toBe(`Hola ${o.customer_name.split(' ')[0]}, oferta programada e2e`)
    expect(offerBefore.length).toBe(3)

    // the one for tomorrow was not touched
    const f = await row(future)
    expect(f.status).toBe('scheduled')
    expect(f.claimed_at).toBeNull()
    expect(await jobsFor(future)).toBe(0)

    // another minute of ticks: still sent once
    await new Promise((r) => setTimeout(r, 65_000))
    expect((await row(due)).sent_count).toBe(c.sent_count)
    expect(await jobsFor(due)).toBe(1)

    const put = await A().put(`/api/admin/loyalty/campaigns/${due}`, { message: 'tarde' })
    const del = await A().post(`/api/admin/loyalty/campaigns/${due}/cancel`)
    expect([put.status, del.status]).toEqual([409, 409])
    expect(put.body.error).toMatch(/ya empezó a enviarse/)
  }, 300_000)

  it('el tick decide qué no se envía: programa apagado, vencida, demasiado tarde, reemplazada por una más nueva; y Lealtad apagada', async () => {
    const idLate = await insertCampaign({ message: 'tarde', status: 'scheduled', scheduledAt: minutesAgo(180) })
    const idExpired = await insertCampaign({ message: 'vencida', status: 'scheduled', scheduledAt: minutesAgo(10), expiresAt: minutesAgo(5) })
    // two due at once on the same program: only the newer one goes out
    const idOld = await insertCampaign({ message: 'vieja', status: 'scheduled', scheduledAt: minutesAgo(30) })
    const idNew = await insertCampaign({ message: 'Nueva {nombre} e2e', status: 'scheduled', scheduledAt: minutesAgo(5) })
    expect(await waitFor(async () => (await statusOf(idNew)) === 'sent')).toBe(true)
    expect(await row(idLate)).toMatchObject({ status: 'cancelled', cancel_reason: 'late' })
    expect(await row(idExpired)).toMatchObject({ status: 'cancelled', cancel_reason: 'expired' })
    expect(await row(idOld)).toMatchObject({ status: 'cancelled', cancel_reason: 'superseded', sent_count: 0 })
    expect((await row(idNew)).sent_count).toBeGreaterThanOrEqual(3)
    expect(await jobsFor(idLate) + await jobsFor(idExpired) + await jobsFor(idOld)).toBe(0)

    // program turned off between scheduling and sending
    const idOff = await insertCampaign({ message: 'programa apagado', status: 'scheduled', scheduledAt: minutesAgo(2) })
    await sql`update loyalty_programs set active = false where id = ${programId}`
    const offOk = await waitFor(async () => (await statusOf(idOff)) !== 'scheduled')
    await sql`update loyalty_programs set active = true where id = ${programId}`
    expect(offOk).toBe(true)
    expect(await row(idOff)).toMatchObject({ status: 'cancelled', cancel_reason: 'program_inactive' })

    // the store lost Loyalty
    const idModule = await insertCampaign({ message: 'sin lealtad', status: 'scheduled', scheduledAt: minutesAgo(2) })
    await sql`update tenants set config = jsonb_set(config, '{modules,loyalty}', 'false') where id = ${world().a.id}`
    const modOk = await waitFor(async () => (await statusOf(idModule)) !== 'scheduled')
    await sql`update tenants set config = jsonb_set(config, '{modules,loyalty}', 'true') where id = ${world().a.id}`
    expect(modOk).toBe(true)
    expect(await row(idModule)).toMatchObject({ status: 'cancelled', cancel_reason: 'loyalty_off' })
    expect(await jobsFor(idOff) + await jobsFor(idModule)).toBe(0)
  }, 400_000)

  it('la tienda demo de la landing nunca envía campañas programadas', async () => {
    const [demo] = await sql`select t.id, p.id as program_id from tenants t join loyalty_programs p on p.tenant_id = t.id
      where coalesce((t.config->>'demo')::boolean, false) limit 1`
    if (!demo) return // the stack has no demo store with a program: covered by the unit test of the tick rule
    const id = await insertCampaign({ message: 'demo', status: 'scheduled', scheduledAt: minutesAgo(2), programId: demo.program_id, tenantId: demo.id })
    expect(await waitFor(async () => (await statusOf(id)) !== 'scheduled')).toBe(true)
    expect(await row(id)).toMatchObject({ status: 'cancelled', cancel_reason: 'loyalty_off', sent_count: 0 })
  }, 200_000)
})

describe('worker caído o reiniciado', () => {
  it('reclamada pero nunca encolada (el proceso murió en medio): un tick posterior la encola y sale una sola vez', async () => {
    const id = await insertCampaign({ message: 'Reclamada {nombre} e2e', status: 'pending', scheduledAt: minutesAgo(20), claimedAt: minutesAgo(10) })
    expect(await jobsFor(id)).toBe(0)
    expect(await waitFor(async () => (await statusOf(id)) === 'sent')).toBe(true)
    expect(await jobsFor(id)).toBe(1)
    await new Promise((r) => setTimeout(r, 65_000))
    expect(await jobsFor(id)).toBe(1)
  }, 300_000)

  it('worker detenido a la hora: al volver la envía tarde (dentro de 2 h); sin duplicar', async () => {
    compose('stop', 'worker')
    try {
      const id = (await schedule('Tarde {nombre} e2e', tomorrow('12:00', 80))).body.id
      await sql`update loyalty_campaigns set scheduled_at = ${minutesAgo(90)} where id = ${id}`
      await new Promise((r) => setTimeout(r, 70_000))
      expect(await statusOf(id)).toBe('scheduled') // nobody is there to send it
      compose('start', 'worker')
      expect(await waitFor(async () => (await statusOf(id)) === 'sent')).toBe(true)
      expect(await jobsFor(id)).toBe(1)
    } finally { try { compose('start', 'worker') } catch { /* running */ } }
  }, 400_000)

  it('worker reiniciado en medio del envío: continúa después de la última tarjeta y no repite', async () => {
    // 12 cards on an iPhone, 2 per batch with a pause, so a restart lands inside the send
    const extra: string[] = []
    for (let i = 0; i < 9; i++) {
      const id = await enroll(`sched-r${i}`)
      await sql`insert into apple_pass_registrations (card_id, device_library_id, push_token) values (${id}, ${'dev-' + crypto.randomUUID()}, ${'tok-' + crypto.randomUUID()})`
      extra.push(id); cards.push(id)
    }
    const id = await insertCampaign({ message: 'Reinicio e2e', status: 'scheduled', scheduledAt: minutesAgo(1) })
    expect(await waitFor(async () => ['pending', 'sending', 'sent'].includes(await statusOf(id)))).toBe(true)
    // whatever state it is in, restart the worker; the campaign must end sent, once, with every card counted once
    compose('restart', 'worker')
    expect(await waitFor(async () => (await statusOf(id)) === 'sent')).toBe(true)
    const c = await row(id)
    const [{ n }] = await sql`select count(*)::int as n from loyalty_cards c where c.program_id = ${programId} and c.status = 'active' and c.demo_expires_at is null
      and exists (select 1 from apple_pass_registrations r where r.card_id = c.id)`
    expect(c.sent_count).toBeGreaterThanOrEqual(12)
    expect(c.sent_count).toBeLessThanOrEqual(n)
    expect(await jobsFor(id)).toBe(1)
  }, 400_000)
})
