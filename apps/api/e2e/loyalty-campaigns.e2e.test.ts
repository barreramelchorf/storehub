import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { as, fakeCustomer, publicOf, world } from './helpers'

// Campaigns (2026-12-05): sent by the worker, only to cards that can receive them; the offer text is saved on every
// active card; a send interrupted halfway resumes after its cursor without notifying the same cards again.
// Locally Google Wallet is not configured, so "reachable" = an iPhone registered (the Google rule is unit-tested).
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const sql = postgres(DATABASE_URL, { max: 1 })
const API_DIR = fileURLToPath(new URL('..', import.meta.url))
let programId = ''
let createdProgram = false
const installed: string[] = []
const notInstalled: string[] = []

async function enroll(tag: string) {
  const r = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...fakeCustomer(tag), programId })
  expect([200, 201]).toContain(r.status)
  return r.body.cardId as string
}
const installOnIphone = (cardId: string) => sql`insert into apple_pass_registrations (card_id, device_library_id, push_token)
  values (${cardId}, ${'dev-' + crypto.randomUUID()}, ${'tok-' + crypto.randomUUID()})`
// Same rule as reachableSql() without Google configured: an iPhone registered and not a landing demo card. The store is
// shared by every e2e file, so a demo card with an iPhone left by another file must not count.
async function expectedAudience() {
  const [r] = await sql`select count(*)::int as total,
      (count(*) filter (where c.demo_expires_at is null and exists (select 1 from apple_pass_registrations r where r.card_id = c.id)))::int as reachable
    from loyalty_cards c where c.program_id = ${programId} and c.status = 'active'`
  return r as { total: number; reachable: number }
}
const updatedAt = async (ids: string[]) => Object.fromEntries((await sql`select id, pass_updated_at from loyalty_cards where id in ${sql(ids)}`)
  .map((r) => [r.id, new Date(r.pass_updated_at).getTime()]))

beforeAll(async () => {
  // One program per store without the multi-program add-on: use the store's program (other files may have created
  // it) or create one, deleted at the end.
  const [p] = await sql`select id from loyalty_programs where tenant_id = ${world().a.id} order by created_at limit 1`
  if (p) {
    programId = p.id
    await sql`update loyalty_programs set active = true where id = ${programId}`
  } else {
    const c = await as(world().a).post('/api/admin/loyalty/programs', { name: 'Campañas E2E', pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1 })
    expect(c.status).toBe(201)
    programId = c.body.id
    createdProgram = true
  }
  for (let i = 0; i < 3; i++) { const id = await enroll(`camp-in-${i}`); await installOnIphone(id); installed.push(id) }
  for (let i = 0; i < 2; i++) notInstalled.push(await enroll(`camp-out-${i}`))
})
afterAll(async () => {
  await sql`delete from loyalty_cards where id in ${sql([...installed, ...notInstalled])}`
  if (createdProgram) await sql`delete from loyalty_programs where id = ${programId}`
  await sql.end()
})

describe('campañas: solo a tarjetas instaladas, enviadas por el worker', () => {
  it('el panel dice a cuántas llegará', async () => {
    const r = await as(world().a).get(`/api/admin/loyalty/campaigns/audience?program=${programId}`)
    expect(r.status).toBe(200)
    expect(r.body).toEqual(await expectedAudience())
    expect(r.body.reachable).toBeGreaterThanOrEqual(3)
    expect(r.body.total - r.body.reachable).toBeGreaterThanOrEqual(2)
  })

  it('el worker la envía: solo las instaladas reciben la actualización; todas guardan la oferta', async () => {
    const before = await updatedAt([...installed, ...notInstalled])
    const tag = crypto.randomUUID().slice(0, 8)
    const names = ['Ana López', 'Beto Ruiz', 'Carla Díaz Mora', 'Dani', 'Eva Paz']
    for (const [k, id] of [...installed, ...notInstalled].entries()) await sql`update loyalty_cards set customer_name = ${names[k]} where id = ${id}`
    const message = `{nombre}, oferta e2e ${tag} {desconocida}`
    const r = await as(world().a).post('/api/admin/loyalty/campaigns', { message, programId })
    expect(r.status).toBe(201)
    let c: any
    for (let i = 0; i < 60; i++) {
      c = (await as(world().a).get(`/api/admin/loyalty/campaigns/${r.body.id}`)).body
      if (c.status === 'sent' || c.status === 'failed') break
      await new Promise((res) => setTimeout(res, 500))
    }
    expect(c.status).toBe('sent')
    const audience = await expectedAudience()
    expect(c.targetCount).toBe(audience.reachable)
    expect(c.sentCount).toBe(audience.reachable)
    const after = await updatedAt([...installed, ...notInstalled])
    for (const id of installed) expect(after[id]).toBeGreaterThan(before[id])
    for (const id of notInstalled) expect(after[id]).toBe(before[id])
    // Personalized per card ({nombre} = first word of the name), unknown {words} stay as typed; saved on every card.
    const offers = await sql`select customer_name, current_offer from loyalty_cards where id in ${sql([...installed, ...notInstalled])}`
    for (const o of offers) expect(o.current_offer).toBe(`${o.customer_name.split(' ')[0]}, oferta e2e ${tag} {desconocida}`)
    expect(c.message).toBe(message) // the campaign keeps the template
  })

  it('un envío interrumpido continúa después de la última tarjeta enviada (no repite)', async () => {
    const [{ id: campaignId }] = await sql`insert into loyalty_campaigns (tenant_id, program_id, message, status, created_by)
      values (${world().a.id}, ${programId}, 'Reanudar e2e', 'pending', (select id from users where tenant_id = ${world().a.id} limit 1)) returning id`
    const env = { ...process.env, DATABASE_URL, LOYALTY_PUSH_RATE_MAX: '1', LOYALTY_PUSH_RATE_MS: '0' }
    const run = (...args: string[]) => JSON.parse(execFileSync('npx', ['tsx', 'src/scripts/campaign-run.ts', campaignId, ...args], { cwd: API_DIR, env, encoding: 'utf8' }).trim().split('\n').pop()!)

    expect(run('--stop-after=2')).toEqual({ result: 'stopped' })
    const [mid] = await sql`select status, sent_count, cursor_card_id, target_count from loyalty_campaigns where id = ${campaignId}`
    expect(mid).toMatchObject({ status: 'sending', sent_count: 2 })
    const firstTwo = (await sql`select c.id from loyalty_cards c where c.program_id = ${programId} and c.status = 'active'
      and exists (select 1 from apple_pass_registrations r where r.card_id = c.id) order by c.id limit 2`).map((r) => r.id)
    expect(mid.cursor_card_id).toBe(firstTwo[1])
    const beforeResume = await updatedAt(firstTwo)

    expect(run()).toEqual({ result: 'done' })
    const [end] = await sql`select status, sent_count, target_count from loyalty_campaigns where id = ${campaignId}`
    expect(end).toMatchObject({ status: 'sent', sent_count: mid.target_count })
    expect(await updatedAt(firstTwo)).toEqual(beforeResume) // the cards sent before the stop were not sent again
    await sql`delete from loyalty_campaigns where id = ${campaignId}`
  })

  it('la lista de tarjetas muestra la instalación, filtra y no expone credenciales del pase', async () => {
    const all = (await as(world().a).get(`/api/admin/loyalty/cards?program=${programId}&pageSize=100&search=camp-`)).body.items
    const mine = all.filter((c: any) => [...installed, ...notInstalled].includes(c.id))
    expect(mine).toHaveLength(5)
    for (const c of mine) {
      expect(c.authToken).toBeUndefined()
      expect(c.serialNumber).toBeUndefined()
      expect(c.install.installed).toBe(installed.includes(c.id) ? 'yes' : 'no')
      expect(c.install.iphone).toBe(installed.includes(c.id))
    }
    const yes = (await as(world().a).get(`/api/admin/loyalty/cards?program=${programId}&pageSize=100&search=camp-&installed=yes`)).body.items.map((c: any) => c.id)
    const no = (await as(world().a).get(`/api/admin/loyalty/cards?program=${programId}&pageSize=100&search=camp-&installed=no`)).body.items.map((c: any) => c.id)
    for (const id of installed) { expect(yes).toContain(id); expect(no).not.toContain(id) }
    for (const id of notInstalled) { expect(no).toContain(id); expect(yes).not.toContain(id) }
  })

  it('el detalle dice instalada y sistema', async () => {
    const r = await as(world().a).get(`/api/admin/loyalty/cards/${installed[0]}`)
    expect(r.body.install).toMatchObject({ installed: 'yes', iphone: true, android: false, appleDevices: 1 })
    const n = await as(world().a).get(`/api/admin/loyalty/cards/${notInstalled[0]}`)
    expect(n.body.install).toMatchObject({ installed: 'no', iphone: false, android: false })
  })
})

describe('aviso de Google (callback)', () => {
  it('sin Google configurado responde 404; nunca acepta un cuerpo sin firma válida', async () => {
    const r = await publicOf(world().a).post('/api/wallet/google/callback', { protocolVersion: 'ECv2SigningOnly' })
    expect([400, 404]).toContain(r.status)
  })
})
