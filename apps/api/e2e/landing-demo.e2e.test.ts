import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID, createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { as, call, fakeCustomer, publicOf, world, WEB_URL, API_URL } from './helpers'

// Landing demo (.kiro/specs/landing.md): public routes under /api/public/demo/*, always on the demo store
// ("Café Demo StoreHub", created by the demo-seed service). Names used here are fake and carry a unique marker.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const sql = postgres(DATABASE_URL, { max: 1 })
const API_DIR = fileURLToPath(new URL('..', import.meta.url))
const DEMO_SLUG = process.env.DEMO_TENANT_SLUG ?? 'demo-storehub'
const MARK = `E2eDemo${Date.now().toString(36)}`

let demoTenantId = ''
let systemUserId = ''
const created: string[] = []
let createdProgram = false
let realProgramId = ''
const realCards: string[] = []

const H = (token?: string): Record<string, string> => (token ? { 'x-demo-token': token } : {})
const get = (path: string, token?: string) => call('GET', path, { headers: H(token) })
const post = (path: string, body: unknown, token?: string) => call('POST', path, { headers: H(token), body })

async function newCard(name = `${MARK} ${created.length}`) {
  const r = await post('/api/public/demo/cards', { name })
  expect(r.status).toBe(201)
  created.push(r.body.cardId)
  return { id: r.body.cardId as string, token: r.body.demoToken as string, body: r.body }
}
/** The per-card spacing (3 s) is real; the tests move the last movement into the past instead of sleeping. */
async function ageMovements(cardId: string) {
  await sql`update loyalty_transactions set created_at = created_at - interval '1 minute' where card_id = ${cardId}`
  // The 3 s between two notices of a card is measured on the notices the demo wrote (one audit_log row each).
  await sql`update audit_log set created_at = created_at - interval '1 minute' where entity_id = ${cardId} and event_type = 'demo_notice'`
}
/** A phone with the card: iOS registers the device with our web service when the pass is added. Compose has no Wallet. */
async function install(cardId: string) {
  await sql`insert into apple_pass_registrations (card_id, device_library_id, push_token) values (${cardId}, ${'e2e-' + randomUUID()}, 'fake-token')`
}
const win = (c: { id: string; token: string }, requestId = randomUUID()) => post(`/api/public/demo/cards/${c.id}/win`, { requestId }, c.token)
const notice = (c: { id: string; token: string }, kind: string, requestId = randomUUID(), extra: Record<string, unknown> = {}) => post(`/api/public/demo/cards/${c.id}/notice`, { kind, requestId, ...extra }, c.token)
const noticeRows = async (cardId: string) => (await sql`select payload->>'kind' as kind, payload->>'variant' as variant, payload->>'requestId' as request_id from audit_log where entity_id = ${cardId} and event_type = 'demo_notice' order by created_at, id`) as unknown as Array<{ kind: string; variant: string | null; request_id: string | null }>
/** The notice is sent after the answer (like a visit notice): wait until the card shows it. */
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 4000): Promise<T> {
  const t0 = Date.now()
  for (;;) { const v = await read(); if (ok(v) || Date.now() - t0 > ms) return v; await new Promise((r) => setTimeout(r, 100)) }
}
const lastNotice = async (id: string) => (await cardRow(id)).last_notice as string | null
const currentOffer = async (id: string) => (await cardRow(id)).current_offer as string | null
const visit = (c: { id: string; token: string }) => post(`/api/public/demo/cards/${c.id}/visit`, {}, c.token)
const redeem = (c: { id: string; token: string }, requestId = randomUUID()) => post(`/api/public/demo/cards/${c.id}/redeem`, { requestId }, c.token)
const state = (c: { id: string; token: string }) => get(`/api/public/demo/cards/${c.id}`, c.token)
async function cardRow(id: string) { const [r] = await sql`select * from loyalty_cards where id = ${id}`; return r }

function runExpire(): { voided: number; deleted: number } {
  const out = execFileSync('npx', ['tsx', 'src/scripts/demo-expire.ts'], { cwd: API_DIR, env: { ...process.env, DATABASE_URL }, encoding: 'utf8' })
  return JSON.parse(out.trim().split('\n').pop() as string)
}

beforeAll(async () => {
  const [t] = await sql`select id from tenants where slug = ${DEMO_SLUG}`
  expect(t, 'la tienda demo debe existir (servicio demo-seed de Compose)').toBeTruthy()
  demoTenantId = t.id
  const [u] = await sql`select id from users where tenant_id = ${demoTenantId} and email = ${`demo-system@${DEMO_SLUG}.invalid`}`
  systemUserId = u.id
  // A program of real store A, to prove the demo routes and jobs never touch real cards.
  const { a } = world()
  const [p] = await sql`select id from loyalty_programs where tenant_id = ${a.id} order by created_at limit 1`
  if (p) realProgramId = p.id
  else {
    const r = await as(a).post('/api/admin/loyalty/programs', { name: 'Demo e2e real', pointsPerVisit: 1, welcomePoints: 0, maxScansPerDay: 1, rewardThreshold: 3, rewardDescription: 'Premio' })
    expect(r.status).toBe(201)
    realProgramId = r.body.id
    createdProgram = true
  }
})

afterAll(async () => {
  for (const id of created) {
    await sql`delete from audit_log where entity_type = 'loyalty_card' and entity_id = ${id}`
    await sql`delete from loyalty_cards where id = ${id}`
  }
  for (const id of realCards) await sql`delete from loyalty_cards where id = ${id}`
  // If the demo store ever accepted a normal enrollment (the bug these tests guard), do not leave that card behind.
  await sql`delete from loyalty_cards where tenant_id = ${demoTenantId} and demo_expires_at is null and customer_name like 'Cliente en-demo%'`
  if (createdProgram) await sql`delete from loyalty_programs where id = ${realProgramId}`
  const left = created.length ? await sql`select id from loyalty_cards where id = any(${created}::uuid[])` : []
  await sql.end()
  expect(left.length).toBe(0)
})

describe('configuración y alta', () => {
  it('config: disponible, con la meta y el premio del programa demo, sin tienda en la petición', async () => {
    const r = await get('/api/public/demo/config')
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ available: true, businessName: 'Café Demo StoreHub', goal: 5, rewardDescription: 'Café de cortesía', ttlHours: 24 })
  })

  it('nombre inválido: 400 y no se crea tarjeta', async () => {
    for (const name of ['', '   ', 'a'.repeat(41), 42, null]) {
      const r = await post('/api/public/demo/cards', { name })
      expect(r.status).toBe(400)
    }
    expect((await post('/api/public/demo/cards', {})).status).toBe(400)
  })

  it('crea una tarjeta que dura 24 h, con solo el nombre y el token guardado como hash', async () => {
    const before = Date.now()
    const c = await newCard()
    const row = await cardRow(c.id)
    expect(row.tenant_id).toBe(demoTenantId)
    expect(row.customer_name).toContain(MARK)
    expect(row.customer_email).toBeNull()
    expect(row.customer_phone).toBeNull()
    expect(row.birth_date).toBeNull()
    expect(row.points).toBe(0)
    const ttl = new Date(row.demo_expires_at + 'Z').getTime() - before
    expect(ttl).toBeGreaterThan(24 * 3600_000 - 60_000)
    expect(ttl).toBeLessThan(24 * 3600_000 + 60_000)
    expect(row.demo_token_hash).toBe(createHash('sha256').update(c.token).digest('hex'))
    expect(row.demo_token_hash).not.toBe(c.token)
    expect(c.body).toMatchObject({ points: 0, goal: 5, installed: 'no', canVisit: true, canRedeem: false })
    // Compose has no Apple or Google certificates: no wallet links, same as the real enrollment here.
    expect(c.body).toHaveProperty('appleUrl')
    expect(c.body).toHaveProperty('googleUrl')
  })

  it('la ruta lleva límite por IP (cabecera del límite presente)', async () => {
    const res = await fetch(`${process.env.E2E_API_URL ?? 'http://localhost:3001'}/api/public/demo/config`)
    expect(res.headers.get('x-ratelimit-limit')).toBeTruthy()
  })
})

describe('la tarjeta es de ese navegador (token)', () => {
  it('quien conoce el id pero no el token no puede trabar las visitas de ese visitante (el bloqueo va después de validar el token)', async () => {
    const c = await newCard()
    const holder = postgres(DATABASE_URL, { max: 1 })
    let release: (() => void) | undefined
    const held = holder.begin(async (tx) => {
      await tx`select id from loyalty_cards where id = ${c.id} for update`
      await new Promise<void>((r) => { release = r })
    })
    try {
      for (let i = 0; i < 50 && !release; i++) await new Promise((r) => setTimeout(r, 50))
      expect(release, 'el bloqueo de prueba no se tomó').toBeTruthy()
      // A request with a wrong token must answer at once even while someone else holds the row lock.
      const slow = Symbol('colgada')
      for (const path of ['visit', 'redeem']) {
        const body = path === 'redeem' ? { requestId: randomUUID() } : {}
        const r = await Promise.race([post(`/api/public/demo/cards/${c.id}/${path}`, body, 'x'.repeat(43)), new Promise((res) => setTimeout(() => res(slow), 2500))])
        expect(r, `${path} con token ajeno se quedó esperando el bloqueo`).not.toBe(slow)
        expect((r as { status: number }).status).toBe(404)
      }
      // The owner (valid token) does wait for the row, and goes through as soon as it is released.
      const mine = visit(c)
      release?.()
      await held
      expect((await mine).status).toBe(200)
    } finally {
      release?.()
      await held.catch(() => {})
      await holder.end()
    }
  })

  it('sin token o con otro token: 404, igual que una tarjeta inexistente', async () => {
    const c = await newCard()
    const other = await newCard()
    for (const t of [undefined, 'x', other.token, c.token + 'a']) {
      expect((await get(`/api/public/demo/cards/${c.id}`, t)).status).toBe(404)
      expect((await post(`/api/public/demo/cards/${c.id}/visit`, {}, t)).status).toBe(404)
      expect((await post(`/api/public/demo/cards/${c.id}/redeem`, { requestId: randomUUID() }, t)).status).toBe(404)
    }
    expect((await get(`/api/public/demo/cards/${randomUUID()}`, c.token)).status).toBe(404)
    expect((await get('/api/public/demo/cards/no-es-uuid', c.token)).status).toBe(404)
    expect((await cardRow(c.id)).points).toBe(0)
  })
})

describe('visita y canje con las mismas reglas del escáner', () => {
  it('recorre el flujo: 5 sellos el mismo día, premio disponible, canje, repetición del canje', async () => {
    const c = await newCard()
    const txBefore = await sql`select count(*)::int as n from loyalty_transactions where card_id = ${c.id}`
    expect(txBefore[0].n).toBe(0)

    const v1 = await visit(c)
    expect(v1.status).toBe(200)
    expect(v1.body).toMatchObject({ points: 1, earned: 1, canVisit: true, canRedeem: false })

    // Too fast: 429 with the wait, nothing recorded.
    const fast = await visit(c)
    expect(fast.status).toBe(429)
    expect(fast.body.retryAfterMs).toBeGreaterThan(0)
    expect((await cardRow(c.id)).points).toBe(1)

    // One stamp per day is NOT enforced here: stamps 2..5 on the same day work.
    for (let n = 2; n <= 5; n++) {
      await ageMovements(c.id)
      const r = await visit(c)
      expect(r.status).toBe(200)
      expect(r.body.points).toBe(n)
    }
    const s = await state(c)
    expect(s.body).toMatchObject({ points: 5, prizeReady: true, canVisit: false, canRedeem: true })

    // With the prize ready no more stamps (the page shows "Canjear premio").
    await ageMovements(c.id)
    const extra = await visit(c)
    expect(extra.status).toBe(409)
    expect(extra.body.error).toMatch(/Canjear premio/)

    const requestId = randomUUID()
    const r1 = await redeem(c, requestId)
    expect(r1.status).toBe(200)
    expect(r1.body).toMatchObject({ redeemed: true, replay: false, points: 0, canRedeem: false })
    // Double tap / retry with the same requestId: the first answer, no second redemption.
    const r2 = await redeem(c, requestId)
    expect(r2.status).toBe(200)
    expect(r2.body.replay).toBe(true)
    expect((await cardRow(c.id)).points).toBe(0)
    const redeems = await sql`select count(*)::int as n, bool_and(performed_by = ${systemUserId}) as by_system from loyalty_transactions where card_id = ${c.id} and type = 'redeem'`
    expect(redeems[0]).toMatchObject({ n: 1, by_system: true })

    // Redeem with no prize: 409, nothing changes.
    const none = await redeem(c)
    expect(none.status).toBe(409)
    expect((await cardRow(c.id)).points).toBe(0)
    // The earn movements were made by the system user, using the same table as the scanner.
    const earns = await sql`select count(*)::int as n, bool_and(performed_by = ${systemUserId}) as by_system from loyalty_transactions where card_id = ${c.id} and type = 'earn'`
    expect(earns[0]).toMatchObject({ n: 5, by_system: true })
    // Every notice the demo sent left one row: 4 visits, the visit that completed the goal (prize) and the redeem.
    expect((await noticeRows(c.id)).map((r) => r.kind)).toEqual(['visit', 'visit', 'visit', 'visit', 'prize', 'redeem'])
  })

  it('redeem sin requestId válido: 400', async () => {
    const c = await newCard()
    expect((await post(`/api/public/demo/cards/${c.id}/redeem`, {}, c.token)).status).toBe(400)
    expect((await post(`/api/public/demo/cards/${c.id}/redeem`, { requestId: 'x' }, c.token)).status).toBe(400)
  })

  it('tope por tarjeta: 3 premios de sellos (15 con meta 5, ya no 12) y 3 canjes', async () => {
    const c = await newCard()
    // 12 stamps earned is no longer the end of the card.
    await sql`insert into loyalty_transactions (tenant_id, card_id, type, points, balance_after, performed_by, created_at)
      values (${demoTenantId}, ${c.id}, 'earn', 12, 0, ${systemUserId}, now() - interval '2 hours')`
    expect((await visit(c)).status).toBe(200)
    // 15 earned: no more visits and no more "Ganar mi premio".
    await sql`insert into loyalty_transactions (tenant_id, card_id, type, points, balance_after, performed_by, created_at)
      values (${demoTenantId}, ${c.id}, 'earn', 2, 0, ${systemUserId}, now() - interval '2 hours')`
    await ageMovements(c.id)
    const v = await visit(c)
    expect(v.status).toBe(409)
    expect(v.body.error).toMatch(/todas las visitas/)
    expect(v.body.stampsLeft).toBe(0)
    expect((await win(c)).status).toBe(409)

    await sql`update loyalty_cards set points = 5 where id = ${c.id}`
    for (let i = 0; i < 3; i++) {
      await sql`insert into loyalty_transactions (tenant_id, card_id, type, points, balance_after, performed_by, created_at)
        values (${demoTenantId}, ${c.id}, 'redeem', -5, 0, ${systemUserId}, now() - interval '2 hours')`
    }
    const r = await redeem(c)
    expect(r.status).toBe(409)
    expect(r.body.error).toMatch(/máximo de premios/)
    expect((await cardRow(c.id)).points).toBe(5)
  })

  it('avisa que el siguiente aviso puede no sonar en Android cuando ya van 3 en el día', async () => {
    const c = await newCard()
    for (let n = 1; n <= 4; n++) {
      if (n > 1) await ageMovements(c.id)
      // After the 3rd notice of the day the NEXT one (the 4th) may not sound on Android.
      const r = await visit(c)
      expect(r.status).toBe(200)
      expect(r.body.androidMaySkipSound).toBe(n >= 3)
    }
  })

  it('dos visitas al mismo tiempo: solo una suma (tarjeta bloqueada en la transacción)', async () => {
    const c = await newCard()
    const rs = await Promise.all([visit(c), visit(c), visit(c)])
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1)
    expect((await cardRow(c.id)).points).toBe(1)
  })
})

describe('nunca toca tarjetas ni tiendas reales', () => {
  it('con el id de una tarjeta real y cualquier token: 404 y sus puntos no cambian', async () => {
    const { a } = world()
    const e = await publicOf(a).post('/api/public/loyalty/enroll', { ...fakeCustomer('demo-real'), programId: realProgramId })
    expect(e.status).toBe(201)
    realCards.push(e.body.cardId)
    const before = await cardRow(e.body.cardId)
    const fakeToken = 'x'.repeat(43)
    // Even if the attacker knew a matching token hash, the card is real (no demo_expires_at): still 404.
    await sql`update loyalty_cards set demo_token_hash = ${createHash('sha256').update(fakeToken).digest('hex')} where id = ${e.body.cardId}`
    for (const t of [undefined, fakeToken]) {
      expect((await get(`/api/public/demo/cards/${e.body.cardId}`, t)).status).toBe(404)
      expect((await post(`/api/public/demo/cards/${e.body.cardId}/visit`, {}, t)).status).toBe(404)
      expect((await post(`/api/public/demo/cards/${e.body.cardId}/redeem`, { requestId: randomUUID() }, t)).status).toBe(404)
    }
    // A card of ANOTHER store flagged as demo with a matching token is still refused (wrong store).
    await sql`update loyalty_cards set demo_expires_at = now() + interval '1 hour' where id = ${e.body.cardId}`
    expect((await post(`/api/public/demo/cards/${e.body.cardId}/visit`, {}, fakeToken)).status).toBe(404)
    const after = await cardRow(e.body.cardId)
    expect(after.points).toBe(before.points)
    expect(after.total_visits).toBe(before.total_visits)
    const tx = await sql`select count(*)::int as n from loyalty_transactions where card_id = ${e.body.cardId} and type <> 'earn'`
    expect(tx[0].n).toBe(0)
    await sql`update loyalty_cards set demo_expires_at = null, demo_token_hash = null where id = ${e.body.cardId}`
  })

  it('el escáner real sigue con la regla de un sello por día (la excepción es solo de la demo)', async () => {
    const { a } = world()
    const [prog] = await sql`select max_scans_per_day from loyalty_programs where id = ${realProgramId}`
    expect(prog.max_scans_per_day).toBe(1)
    const e = await publicOf(a).post('/api/public/loyalty/enroll', { ...fakeCustomer('demo-scan'), programId: realProgramId })
    realCards.push(e.body.cardId)
    const [row] = await sql`select member_code from loyalty_cards where id = ${e.body.cardId}`
    const s1 = await as(a, 'cashier').post('/api/admin/loyalty/scan', { cardId: row.member_code })
    const s2 = await as(a, 'cashier').post('/api/admin/loyalty/scan', { cardId: row.member_code })
    expect(s1.status).toBe(200)
    expect(s2.body.alreadyScannedToday).toBe(true)
  })

  it('una tarjeta demo no entra en el alcance de campañas ni en los avisos programados', async () => {
    const { a } = world()
    const e = await publicOf(a).post('/api/public/loyalty/enroll', { ...fakeCustomer('demo-reach'), programId: realProgramId })
    realCards.push(e.body.cardId)
    // Make the card reachable (an iPhone registered), then flag it as demo: it must drop out of the audience.
    await sql`insert into apple_pass_registrations (card_id, device_library_id, push_token) values (${e.body.cardId}, ${'e2e-' + randomUUID()}, 'e2e-token')`
    const audience = async () => (await as(a).get(`/api/admin/loyalty/campaigns/audience?program=${realProgramId}`)).body.reachable as number
    const withCard = await audience()
    await sql`update loyalty_cards set demo_expires_at = now() + interval '1 hour' where id = ${e.body.cardId}`
    expect(await audience()).toBe(withCard - 1)
    await sql`update loyalty_cards set demo_expires_at = null where id = ${e.body.cardId}`
    expect(await audience()).toBe(withCard)
  })
})

describe('caducidad a las 24 h', () => {
  it('vencida: 410 con el token correcto (404 sin él); el trabajo la anula y luego la borra', async () => {
    const c = await newCard()
    await visit(c)
    await sql`update loyalty_cards set points = 5 where id = ${c.id}`
    const redeemed = await redeem(c)
    expect(redeemed.status).toBe(200) // leaves the audit entry of the redemption and one demo_notice row per notice (visit, redeem)
    expect((await sql`select count(*)::int as n from audit_log where entity_type = 'loyalty_card' and entity_id = ${c.id}`)[0].n).toBe(3)

    await sql`update loyalty_cards set demo_expires_at = now() at time zone 'UTC' - interval '1 minute' where id = ${c.id}`
    const gone = await state(c)
    expect(gone.status).toBe(410)
    expect(gone.body.expired).toBe(true)
    expect((await visit(c)).status).toBe(410)
    expect((await redeem(c)).status).toBe(410)
    expect((await get(`/api/public/demo/cards/${c.id}`, 'otro-token-que-no-es-' + 'x'.repeat(20))).status).toBe(404)

    // The worker job (same code) voids it, and the row stays for a while.
    const r1 = runExpire()
    expect(r1.voided).toBeGreaterThanOrEqual(1)
    expect((await cardRow(c.id)).status).toBe('voided')

    // An hour after expiry: deleted with its movements and audit entries.
    await sql`update loyalty_cards set demo_expires_at = now() at time zone 'UTC' - interval '2 hours' where id = ${c.id}`
    const r2 = runExpire()
    expect(r2.deleted).toBeGreaterThanOrEqual(1)
    expect(await cardRow(c.id)).toBeUndefined()
    expect((await sql`select count(*)::int as n from loyalty_transactions where card_id = ${c.id}`)[0].n).toBe(0)
    expect((await sql`select count(*)::int as n from audit_log where entity_type = 'loyalty_card' and entity_id = ${c.id}`)[0].n).toBe(0)
  })

  it('el trabajo solo toca tarjetas demo: una tarjeta real vencida de otra forma sigue igual', async () => {
    const { a } = world()
    const e = await publicOf(a).post('/api/public/loyalty/enroll', { ...fakeCustomer('demo-job'), programId: realProgramId })
    realCards.push(e.body.cardId)
    await sql`update loyalty_cards set created_at = now() - interval '5 days' where id = ${e.body.cardId}`
    const live = await newCard()
    runExpire()
    expect((await cardRow(e.body.cardId)).status).toBe('active')
    expect((await cardRow(live.id)).status).toBe('active')
  })
})

describe('tienda demo mal configurada', () => {
  it('sin la marca config.demo la demo se apaga (503 / available:false) y no crea nada', async () => {
    const [t] = await sql`select config from tenants where id = ${demoTenantId}`
    const original = t.config
    try {
      await sql`update tenants set config = ${sql.json({ ...original, demo: false })} where id = ${demoTenantId}`
      await new Promise((r) => setTimeout(r, 600)) // the API keeps the demo store in memory for DEMO_CACHE_MS (Compose: 200 ms)
      expect((await get('/api/public/demo/config')).body).toEqual({ available: false })
      expect((await post('/api/public/demo/cards', { name: `${MARK} off` })).status).toBe(503)
    } finally {
      await sql`update tenants set config = ${sql.json(original)} where id = ${demoTenantId}`
      await new Promise((r) => setTimeout(r, 600))
    }
    expect((await get('/api/public/demo/config')).body.available).toBe(true)
  })
})

describe('carga de toda la demo (protege a las tiendas reales)', () => {
  it('con 300 acciones en el último minuto la demo pide esperar (crear, visitar y canjear) y se recupera sola', async () => {
    const c = await newCard()
    await ageMovements(c.id)
    // 300 notices "just now" on a throwaway card: the site-wide count of the last minute (each notice is one audit row).
    const filler = await newCard()
    await sql`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload)
      select ${demoTenantId}, ${systemUserId}, 'demo_notice', 'loyalty_card', ${filler.id}, '{"kind":"visit"}'::jsonb from generate_series(1, 300)`
    try {
      const create = await post('/api/public/demo/cards', { name: `${MARK} carga` })
      expect(create.status).toBe(429)
      expect(create.body.error).toMatch(/muy concurrida/)
      expect((await visit(c)).status).toBe(429)
      expect((await redeem(c)).status).toBe(429)
      expect((await win(c)).status).toBe(429)
      await install(c.id)
      expect((await notice(c, 'offer')).status).toBe(429)
      expect((await state(c)).status).toBe(200) // reading the state is not an action
    } finally {
      await sql`delete from audit_log where entity_id = ${filler.id} and event_type = 'demo_notice'`
    }
    expect((await visit(c)).status).toBe(200)
  })
})

describe('la tienda demo no funciona como tienda normal (solo entra por /api/public/demo)', () => {
  const asDemo = (method: string, path: string, body?: unknown, token?: string) => call(method, path, { slug: DEMO_SLUG, body, token })
  const normalCardsInDemo = async () => (await sql`select count(*)::int as n from loyalty_cards where tenant_id = ${demoTenantId} and demo_expires_at is null`)[0].n as number

  it('inscripción normal con x-tenant-slug de la demo: 404 y no se crea ninguna tarjeta normal', async () => {
    const before = await normalCardsInDemo()
    const r = await asDemo('POST', '/api/public/loyalty/enroll', { ...fakeCustomer('en-demo'), birthDate: '1990-01-02' })
    expect(r.status).toBe(404)
    expect(await normalCardsInDemo()).toBe(before)
    expect(before).toBe(0)
  })

  it('programas, datos de inscripción, recuperación, info pública, login y panel: todo 404 con la tienda demo', async () => {
    const { a } = world()
    const probes: Array<[string, string, unknown?, string?]> = [
      ['GET', '/api/public/loyalty/enroll'],
      ['GET', '/api/public/loyalty/programs'],
      ['POST', '/api/public/loyalty/recover', { email: 'x@loyalty-test.invalid' }],
      ['GET', '/api/public/loyalty/recover/' + 'a'.repeat(48)],
      ['POST', '/api/public/loyalty/recover/' + 'a'.repeat(48), { phone: '5500000000' }],
      ['GET', '/api/public/info'],
      ['GET', '/api/public/products'],
      ['POST', '/api/auth/login', { email: `demo-system@${DEMO_SLUG}.invalid`, password: 'x' }],
      // Panel: even with a valid token of another store, the demo store is not reachable.
      ['GET', '/api/admin/loyalty/cards', undefined, a.adminToken],
      ['POST', '/api/admin/loyalty/scan', { cardId: 'ABCDEFGH' }, a.adminToken],
      ['GET', '/api/admin/users', undefined, a.adminToken],
    ]
    for (const [method, path, body, token] of probes) {
      const r = await asDemo(method, path, body, token)
      expect(r.status, `${method} ${path}`).toBe(404)
    }
    expect(await normalCardsInDemo()).toBe(0)
  })

  it('por dominio (subdominio de la plataforma) tampoco: demo-storehub.<dominio> responde 404', async () => {
    const url = new URL(API_URL)
    let res: Response | null = null
    try { res = await fetch(`${url.protocol}//${DEMO_SLUG}.localhost:${url.port}/api/public/loyalty/programs`) } catch { /* this machine does not resolve *.localhost */ }
    if (res) expect(res.status).toBe(404)
  })

  it('la página pública /t/<slug>, su inscripción y el panel no muestran la tienda demo', async () => {
    for (const path of [`/t/${DEMO_SLUG}`, `/t/${DEMO_SLUG}/loyalty`, `/t/${DEMO_SLUG}/admin/login`]) {
      const res = await fetch(`${WEB_URL}${path}`)
      const html = await res.text()
      expect(html.includes('Café Demo StoreHub') && /Tarjeta de sellos|Café de cortesía|Crear mi tarjeta/.test(html), `${path} muestra la tienda demo`).toBe(false)
    }
  })

  it('la demo sigue funcionando por su ruta propia', async () => {
    expect((await get('/api/public/demo/config')).body.available).toBe(true)
    const c = await newCard()
    expect((await visit(c)).status).toBe(200)
  })
})

// ─── "Ganar mi premio" y avisos simulados (.kiro/specs/landing.md, sección 17) ───────────────────────────────────────────
const PRIZE_TEXT = '¡Completaste tus sellos! Gana Café de cortesía: toca "Canjear premio" en la página.'

describe('"Ganar mi premio": llena hasta la meta y manda UN aviso de premio', () => {
  it('desde 0 suma 5, deja el premio listo y manda solo el aviso de premio (no uno por sello)', async () => {
    const c = await newCard(`Ana ${MARK}`)
    await install(c.id)
    const r = await win(c)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ won: true, added: 5, replay: false, points: 5, prizes: 1, prizeReady: true, canRedeem: true, canVisit: false })
    const earns = await sql`select points, performed_by from loyalty_transactions where card_id = ${c.id} and type = 'earn' order by created_at, id`
    expect(earns).toHaveLength(5)
    expect(earns.every((e) => e.points === 1 && e.performed_by === systemUserId)).toBe(true)
    // One notice, the prize one: a visit notice per stamp would be 5 rows of kind "visit".
    expect((await noticeRows(c.id)).map((n) => n.kind)).toEqual(['prize'])
    // The card shows the prize text (same text a real store sends on the visit that completes the goal).
    expect(await until(() => lastNotice(c.id), (v) => v === PRIZE_TEXT)).toBe(PRIZE_TEXT)
    // The last stamp is the one that crosses the goal (the pass reads the last movement to pick its notice).
    const last = await sql`select balance_after, points from loyalty_transactions where card_id = ${c.id} and type = 'earn' order by created_at desc, id desc limit 1`
    expect(last[0]).toMatchObject({ balance_after: 5, points: 1 })
  })

  it('con 2 de 5 suma 3 (no 5 de más)', async () => {
    const c = await newCard(`Ana ${MARK}`)
    await install(c.id)
    expect((await visit(c)).status).toBe(200)
    await ageMovements(c.id)
    expect((await visit(c)).status).toBe(200)
    await ageMovements(c.id)
    const r = await win(c)
    expect(r.body).toMatchObject({ added: 3, points: 5, prizes: 1 })
    expect((await cardRow(c.id)).points).toBe(5)
  })

  it('con un premio sin canjear otro toque llena otra ronda (2 premios, luego 3); el cuarto se rechaza', async () => {
    const c = await newCard(`Ana ${MARK}`)
    await install(c.id)
    for (const [points, prizes] of [[5, 1], [10, 2], [15, 3]] as const) {
      const r = await win(c)
      expect(r.status).toBe(200)
      expect(r.body).toMatchObject({ added: 5, points, prizes })
      await ageMovements(c.id)
    }
    const fourth = await win(c)
    expect(fourth.status).toBe(409)
    expect(fourth.body.error).toMatch(/3 premios/)
    expect((await cardRow(c.id)).points).toBe(15)
    expect(fourth.body).toMatchObject({ canWin: false, prizes: 3 })
    // The other buttons keep their own rules: redeem still works, and after redeeming there is still no fourth prize.
    expect((await redeem(c)).status).toBe(200)
    await ageMovements(c.id)
    expect((await win(c)).status).toBe(409)
  })

  it('doble toque o reintento con el mismo requestId: una sola vez (también en paralelo)', async () => {
    const c = await newCard(`Ana ${MARK}`)
    const id = randomUUID()
    const rs = await Promise.all([win(c, id), win(c, id), win(c, id)])
    expect(rs.every((r) => r.status === 200)).toBe(true)
    expect(rs.filter((r) => r.body.replay === false)).toHaveLength(1)
    expect((await cardRow(c.id)).points).toBe(5)
    expect((await noticeRows(c.id)).filter((n) => n.kind === 'prize')).toHaveLength(1)
    const again = await win(c, id)
    expect(again.body.replay).toBe(true)
    expect((await cardRow(c.id)).points).toBe(5)
  })

  it('dos toques seguidos con requestId distinto: el segundo espera 3 s (no manda dos avisos)', async () => {
    const c = await newCard(`Ana ${MARK}`)
    expect((await win(c)).status).toBe(200)
    const fast = await win(c)
    expect(fast.status).toBe(429)
    expect(fast.body.retryAfterMs).toBeGreaterThan(0)
    expect((await cardRow(c.id)).points).toBe(5)
  })

  it('solo la tarjeta de ese navegador: token ajeno 404, tarjeta real 404, requestId inválido 400, tarjeta vencida 410', async () => {
    const c = await newCard()
    const other = await newCard()
    expect((await post(`/api/public/demo/cards/${c.id}/win`, { requestId: randomUUID() }, other.token)).status).toBe(404)
    expect((await post(`/api/public/demo/cards/${c.id}/win`, { requestId: randomUUID() })).status).toBe(404)
    expect((await post(`/api/public/demo/cards/${c.id}/win`, { requestId: 'x' }, c.token)).status).toBe(400)
    expect((await post(`/api/public/demo/cards/${c.id}/win`, {}, c.token)).status).toBe(400)
    const { a } = world()
    const e = await publicOf(a).post('/api/public/loyalty/enroll', { ...fakeCustomer('win-real'), programId: realProgramId })
    realCards.push(e.body.cardId)
    expect((await post(`/api/public/demo/cards/${e.body.cardId}/win`, { requestId: randomUUID() }, c.token)).status).toBe(404)
    expect((await cardRow(e.body.cardId)).points).toBe(0)
    await sql`update loyalty_cards set demo_expires_at = now() at time zone 'UTC' - interval '1 minute' where id = ${c.id}`
    const gone = await win(c)
    expect(gone.status).toBe(410)
    expect((await cardRow(c.id)).points).toBe(0)
    expect(await noticeRows(c.id)).toHaveLength(0)
  })
})

describe('avisos simulados: cumpleaños, "Te extrañamos" y oferta', () => {
  it('con la tarjeta sin instalar nada se manda (409) y no queda ninguna fila', async () => {
    const c = await newCard(`Ana ${MARK}`)
    for (const kind of ['birthday', 'inactive', 'offer']) {
      const r = await notice(c, kind)
      expect(r.status, kind).toBe(409)
      expect(r.body.error).toBe('Agrega la tarjeta a tu celular primero.')
    }
    expect(await noticeRows(c.id)).toHaveLength(0)
    expect((await cardRow(c.id)).last_notice).toBeNull()
    expect((await cardRow(c.id)).current_offer).toBeNull()
  })

  it('cumpleaños y "Te extrañamos" mandan el texto del programa a ESA tarjeta, una sola vez, sin tocar datos reales ni el worker', async () => {
    const c = await newCard(`Ana ${MARK}`)
    await install(c.id)
    const before = await cardRow(c.id)
    const b = await notice(c, 'birthday')
    expect(b.status).toBe(200)
    expect(b.body).toMatchObject({ sent: 'birthday', replay: false })
    expect(b.body.notices.birthday).toMatchObject({ used: true, canSend: false })
    expect(await until(() => lastNotice(c.id), (v) => !!v)).toBe('¡Feliz cumpleaños, Ana! En Café Demo StoreHub te esperamos para celebrarte.')
    await ageMovements(c.id)
    const i = await notice(c, 'inactive')
    expect(i.status).toBe(200)
    expect(i.body.notices.inactive).toMatchObject({ used: true, days: 30 })
    expect(await until(() => lastNotice(c.id), (v) => /extrañamos/.test(v ?? ''))).toBe('Ana, ¡te extrañamos! Te faltan 5 sellos para Café de cortesía.')

    // No real data was asked for or changed: no birthday, same last visit and points.
    const after = await cardRow(c.id)
    expect(after.birth_date).toBeNull()
    expect(after.last_scan_at).toEqual(before.last_scan_at)
    expect(after.points).toBe(before.points)
    expect(after.total_visits).toBe(before.total_visits)
    // Nothing the worker reads: no loyalty_notice_log rows for the card.
    expect((await sql`select count(*)::int as n from loyalty_notice_log where card_id = ${c.id}`)[0].n).toBe(0)

    // Once per card: the second tap is refused ("Ya lo probaste"), nothing is sent again.
    await ageMovements(c.id)
    const b2 = await notice(c, 'birthday')
    expect(b2.status).toBe(409)
    expect(b2.body.error).toMatch(/Ya probaste el aviso de cumpleaños/)
    const i2 = await notice(c, 'inactive')
    expect(i2.status).toBe(409)
    expect((await noticeRows(c.id)).map((n) => n.kind)).toEqual(['birthday', 'inactive'])
  })

  it('"Mandar una oferta": textos fijos que rotan (nunca el mismo dos veces seguidas), con {nombre} y {progreso}; tope de 6', async () => {
    const c = await newCard(`Ana ${MARK}`)
    await install(c.id)
    const sent: string[] = []
    for (let n = 0; n < 6; n++) {
      const r = await notice(c, 'offer')
      expect(r.status, `oferta ${n + 1}`).toBe(200)
      const text = await until(() => currentOffer(c.id), (v) => !!v && v !== sent[sent.length - 1])
      expect(text, `oferta ${n + 1} no cambió`).not.toBe(sent[sent.length - 1])
      sent.push(text as string)
      await ageMovements(c.id)
    }
    expect(sent[0]).toBe('¡Ana, hoy 2x1 en capuchinos! Muestra tu tarjeta y aprovecha.')
    expect(sent[2]).toBe('¡Hola Ana! Llevas 0 de 5 sellos. Ven hoy y te acercas a tu Café de cortesía.')
    expect(sent.every((t) => !/[{}]/.test(t))).toBe(true)
    expect(sent[4]).toBe(sent[0]) // 5th = first text again, after three different ones in between
    const seventh = await notice(c, 'offer')
    expect(seventh.status).toBe(409)
    expect(seventh.body.error).toMatch(/todas las ofertas/)
    expect((await noticeRows(c.id)).filter((n) => n.kind === 'offer').map((n) => n.variant)).toEqual(['0', '1', '2', '3', '0', '1'])
  })

  it('sin texto libre: un campo "text" se ignora, un tipo inventado es 400', async () => {
    const c = await newCard(`Ana ${MARK}`)
    await install(c.id)
    expect((await notice(c, 'insulto')).status).toBe(400)
    expect((await post(`/api/public/demo/cards/${c.id}/notice`, { kind: 'offer' }, c.token)).status).toBe(400)
    const r = await notice(c, 'offer', randomUUID(), { text: 'texto libre que no debe salir', message: 'otro', offer: 'otro más' })
    expect(r.status).toBe(200)
    const sent = await until(() => currentOffer(c.id), (v) => !!v)
    expect(sent).toBe('¡Ana, hoy 2x1 en capuchinos! Muestra tu tarjeta y aprovecha.')
  })

  it('doble toque o reintento (mismo requestId): un solo aviso, también en paralelo', async () => {
    const c = await newCard(`Ana ${MARK}`)
    await install(c.id)
    const id = randomUUID()
    const rs = await Promise.all([notice(c, 'birthday', id), notice(c, 'birthday', id), notice(c, 'birthday', id)])
    expect(rs.every((r) => r.status === 200)).toBe(true)
    expect(rs.filter((r) => r.body.replay === false)).toHaveLength(1)
    expect((await noticeRows(c.id)).filter((n) => n.kind === 'birthday')).toHaveLength(1)
    const again = await notice(c, 'birthday', id)
    expect(again.status).toBe(200)
    expect(again.body.replay).toBe(true)
  })

  it('tres avisos seguidos muy rápidos: esperan 3 s entre sí', async () => {
    const c = await newCard(`Ana ${MARK}`)
    await install(c.id)
    expect((await notice(c, 'offer')).status).toBe(200)
    const fast = await notice(c, 'birthday')
    expect(fast.status).toBe(429)
    expect(fast.body.retryAfterMs).toBeGreaterThan(0)
  })

  it('solo la tarjeta de ese navegador, solo tienda demo: token ajeno y tarjetas reales dan 404; vencida 410 y no manda nada', async () => {
    const c = await newCard(`Ana ${MARK}`)
    const other = await newCard()
    await install(c.id)
    expect((await post(`/api/public/demo/cards/${c.id}/notice`, { kind: 'offer', requestId: randomUUID() }, other.token)).status).toBe(404)
    expect((await post(`/api/public/demo/cards/${c.id}/notice`, { kind: 'offer', requestId: randomUUID() })).status).toBe(404)
    const { a } = world()
    const e = await publicOf(a).post('/api/public/loyalty/enroll', { ...fakeCustomer('notice-real'), programId: realProgramId })
    realCards.push(e.body.cardId)
    expect((await post(`/api/public/demo/cards/${e.body.cardId}/notice`, { kind: 'offer', requestId: randomUUID() }, c.token)).status).toBe(404)
    expect((await cardRow(e.body.cardId)).current_offer).toBeNull()
    await sql`update loyalty_cards set demo_expires_at = now() at time zone 'UTC' - interval '1 minute' where id = ${c.id}`
    const gone = await notice(c, 'offer')
    expect(gone.status).toBe(410)
    expect(await noticeRows(c.id)).toHaveLength(0)
    expect((await cardRow(c.id)).current_offer).toBeNull()
  })

  it('tope de 30 avisos por tarjeta en total', async () => {
    const c = await newCard(`Ana ${MARK}`)
    await install(c.id)
    await sql`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload, created_at)
      select ${demoTenantId}, ${systemUserId}, 'demo_notice', 'loyalty_card', ${c.id}, '{"kind":"visit"}'::jsonb, now() - interval '10 minutes' from generate_series(1, 30)`
    expect((await notice(c, 'offer')).status).toBe(409)
    expect((await win(c)).status).toBe(409)
    expect((await visit(c)).status).toBe(409)
    expect((await state(c)).body).toMatchObject({ canVisit: false, canWin: false })
  })
})

describe('Google: 3 avisos con sonido por tarjeta en 24 h', () => {
  it('cuenta todos los avisos enviados (visita, premio, canje y los nuevos) y los muestra en el estado', async () => {
    const c = await newCard(`Ana ${MARK}`)
    await install(c.id)
    expect((await state(c)).body).toMatchObject({ soundsLeft: 3, noticesLast24h: 0, androidMaySkipSound: false })
    expect((await visit(c)).body).toMatchObject({ soundsLeft: 2 })
    await ageMovements(c.id)
    expect((await notice(c, 'birthday')).body).toMatchObject({ soundsLeft: 1 })
    await ageMovements(c.id)
    expect((await notice(c, 'offer')).body).toMatchObject({ soundsLeft: 0, androidMaySkipSound: true })
    await ageMovements(c.id)
    // Past the limit nothing is blocked: the notice is accepted (it reaches the card, just without sound) and the counter stays at 0.
    const fourth = await notice(c, 'inactive')
    expect(fourth.status).toBe(200)
    expect(fourth.body).toMatchObject({ soundsLeft: 0, noticesLast24h: 4 })
    await ageMovements(c.id)
    const w = await win(c)
    expect(w.status).toBe(200)
    expect(w.body.noticesLast24h).toBe(5)
  })

  it('los avisos de hace más de 24 horas ya no cuentan', async () => {
    const c = await newCard(`Ana ${MARK}`)
    await sql`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload, created_at)
      select ${demoTenantId}, ${systemUserId}, 'demo_notice', 'loyalty_card', ${c.id}, '{"kind":"visit"}'::jsonb, now() - interval '25 hours' from generate_series(1, 3)`
    expect((await state(c)).body).toMatchObject({ soundsLeft: 3, noticesLast24h: 0 })
  })
})

describe('los avisos simulados no dejan nada que el worker mande después ni tocan otras tiendas', () => {
  it('con el programa demo configurado para mandar "Te extrañamos" y la tarjeta ausente, el worker no manda nada a una tarjeta demo', async () => {
    const [program] = await sql`select id, notifications from loyalty_programs where tenant_id = ${demoTenantId} and active`
    const c = await newCard(`Ana ${MARK}`)
    await install(c.id)
    await sql`update loyalty_programs set notifications = ${sql.json({ ...(program.notifications as Record<string, unknown>), inactive: { enabled: true, days: 7, message: '{nombre}, ¡vuelve!' }, birthday: { enabled: true, message: 'Feliz cumpleaños' } })} where id = ${program.id}`
    try {
      await sql`update loyalty_cards set created_at = now() - interval '20 days', last_scan_at = now() - interval '20 days', birth_date = current_date where id = ${c.id}`
      const tick = execFileSync('npx', ['tsx', 'src/scripts/notices-tick.ts'], { cwd: API_DIR, env: { ...process.env, DATABASE_URL }, encoding: 'utf8' })
      expect(tick).toBeTruthy()
      expect((await sql`select count(*)::int as n from loyalty_notice_log where card_id = ${c.id}`)[0].n).toBe(0)
    } finally {
      await sql`update loyalty_programs set notifications = ${sql.json(program.notifications as never)} where id = ${program.id}`
    }
  })

  it('las otras tiendas no cambian: mismas tarjetas, movimientos, avisos del worker y auditoría que antes', async () => {
    const snapshot = async () => (await sql`select
      (select count(*) from loyalty_cards where tenant_id <> ${demoTenantId}) as cards,
      (select count(*) from loyalty_transactions where tenant_id <> ${demoTenantId}) as tx,
      (select count(*) from loyalty_notice_log where tenant_id <> ${demoTenantId}) as logs,
      (select count(*) from audit_log where tenant_id <> ${demoTenantId} and event_type = 'demo_notice') as demo_rows`)[0]
    const before = await snapshot()
    const c = await newCard(`Ana ${MARK}`)
    await install(c.id)
    await win(c)
    await ageMovements(c.id)
    await notice(c, 'offer')
    await ageMovements(c.id)
    await notice(c, 'birthday')
    expect(await snapshot()).toEqual(before)
    expect(before.demo_rows).toBe('0')
  })
})
