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

const H = (token?: string) => (token ? { 'x-demo-token': token } : {})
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
}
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
  const left = await sql`select id from loyalty_cards where customer_name like ${MARK + '%'}`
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
  })

  it('redeem sin requestId válido: 400', async () => {
    const c = await newCard()
    expect((await post(`/api/public/demo/cards/${c.id}/redeem`, {}, c.token)).status).toBe(400)
    expect((await post(`/api/public/demo/cards/${c.id}/redeem`, { requestId: 'x' }, c.token)).status).toBe(400)
  })

  it('tope de sellos por tarjeta (12) y de canjes (3)', async () => {
    const c = await newCard()
    for (let i = 0; i < 12; i++) {
      await sql`insert into loyalty_transactions (tenant_id, card_id, type, points, balance_after, performed_by, created_at)
        values (${demoTenantId}, ${c.id}, 'earn', 1, 0, ${systemUserId}, now() - interval '2 hours')`
    }
    const v = await visit(c)
    expect(v.status).toBe(409)
    expect(v.body.error).toMatch(/todas las visitas/)
    expect(v.body.stampsLeft).toBe(0)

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
    expect(redeemed.status).toBe(200) // leaves an audit entry of the redemption
    expect((await sql`select count(*)::int as n from audit_log where entity_type = 'loyalty_card' and entity_id = ${c.id}`)[0].n).toBe(1)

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
    // 300 earn movements "just now" on a throwaway card: the site-wide count of the last minute.
    const filler = await newCard()
    await sql`insert into loyalty_transactions (tenant_id, card_id, type, points, balance_after, performed_by)
      select ${demoTenantId}, ${filler.id}, 'earn', 1, 0, ${systemUserId} from generate_series(1, 300)`
    try {
      const create = await post('/api/public/demo/cards', { name: `${MARK} carga` })
      expect(create.status).toBe(429)
      expect(create.body.error).toMatch(/muy concurrida/)
      expect((await visit(c)).status).toBe(429)
      expect((await redeem(c)).status).toBe(429)
      expect((await state(c)).status).toBe(200) // reading the state is not an action
    } finally {
      await sql`delete from loyalty_transactions where card_id = ${filler.id}`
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
