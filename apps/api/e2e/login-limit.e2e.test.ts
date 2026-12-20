import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'
import { API_URL, as, world, settleUsers, type Store } from './helpers'

// SE-4 / AI-3: login limits count FAILURES per resolved store + account + client IP (10) and per account from any IP (50).
// HTTP against the production image. The client IP is played with X-Forwarded-For: the local Compose api trusts it from the
// Docker bridge (TRUST_PROXY in docker-compose.yml); in the cluster only the pod network (Traefik) can set it. What this
// cannot show locally is Traefik itself putting the real address there (infra, not code).

const PASSWORD = 'E2e-Test-Pass1!'
const DOMAIN = 'login-limit.e2e.invalid'
let counter = 0

async function createUser(store: Store, tag: string) {
  counter += 1
  const email = `${tag}-${Date.now().toString(36)}-${counter}@loyalty-test.invalid`
  const roles = (await as(store).get('/api/admin/roles')).body as any[]
  const role = roles.find(r => r.name === 'cajero')
  const res = await as(store).post('/api/admin/users', { email, password: PASSWORD, roleId: role.id })
  expect([200, 201]).toContain(res.status)
  await settleUsers({ email })
  return email
}

interface Who { email?: string; username?: string }

async function login(who: Who, password: string, opts: { slug?: string; ip?: string; host?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.slug) headers['x-tenant-slug'] = opts.slug
  if (opts.ip) headers['x-forwarded-for'] = opts.ip
  if (opts.host) headers['x-forwarded-host'] = opts.host
  const res = await fetch(`${API_URL}/api/auth/login`, { method: 'POST', headers, body: JSON.stringify({ ...who, password }) })
  return { status: res.status, body: await res.json().catch(() => null) as any }
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

describe('límite de login por tienda real, cuenta e IP (SE-4, AI-3)', () => {
  const store = world().a
  const sql = postgres(process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub', { max: 1 })

  afterAll(async () => {
    await sql`update tenants set custom_domain = null where id = ${store.id}`
    await sql.end()
  })

  it('inventar el nombre de la tienda en cada intento no da intentos nuevos', async () => {
    // Locally an unknown slug is a 404; a custom domain reproduces the production fallback (the raw header changes on
    // every try while the request resolves to the same real store).
    await sql`update tenants set custom_domain = ${DOMAIN} where id = ${store.id}`
    const email = await createUser(store, 'rot')
    const ip = '203.0.113.11'
    const statuses: number[] = []
    for (let i = 0; i < 12; i++) {
      statuses.push((await login({ email }, 'Wrong-Pass1!', { slug: `fake-store-${i}`, host: DOMAIN, ip })).status)
    }
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401))
    expect(statuses.slice(10)).toEqual([429, 429])
    // The real slug is the same account: also refused from that address, even with the right password.
    const real = await login({ email }, PASSWORD, { slug: store.slug, ip })
    expect(real.status).toBe(429)
    expect(real.body.error).toMatch(/Demasiados intentos/)
    await sql`update tenants set custom_domain = null where id = ${store.id}`
  })

  it('un atacante desde otra IP no deja fuera al usuario: entra con su contraseña', async () => {
    const email = await createUser(store, 'dos')
    for (let i = 0; i < 11; i++) await login({ email }, 'Wrong-Pass1!', { slug: store.slug, ip: '198.51.100.66' })
    expect((await login({ email }, 'Wrong-Pass1!', { slug: store.slug, ip: '198.51.100.66' })).status).toBe(429)
    const legit = await login({ email }, PASSWORD, { slug: store.slug, ip: '198.51.100.20' })
    expect(legit.status).toBe(200)
    expect(legit.body.accessToken).toBeTruthy()
  })

  it('solo los fallos cuentan: 25 entradas correctas seguidas no bloquean', async () => {
    const email = await createUser(store, 'ok')
    for (let i = 0; i < 25; i++) {
      expect((await login({ email }, PASSWORD, { slug: store.slug, ip: '198.51.100.30' })).status).toBe(200)
    }
    // and a typo in between is still just one failure
    expect((await login({ email }, 'Wrong-Pass1!', { slug: store.slug, ip: '198.51.100.30' })).status).toBe(401)
    expect((await login({ email }, PASSWORD, { slug: store.slug, ip: '198.51.100.30' })).status).toBe(200)
  })

  it('el correo con otras mayúsculas cuenta como la misma cuenta', async () => {
    const email = await createUser(store, 'case')
    for (let i = 0; i < 5; i++) await login({ email }, 'Wrong-Pass1!', { slug: store.slug, ip: '198.51.100.40' })
    for (let i = 0; i < 5; i++) await login({ email: email.toUpperCase() }, 'Wrong-Pass1!', { slug: store.slug, ip: '198.51.100.40' })
    expect((await login({ email }, 'Wrong-Pass1!', { slug: store.slug, ip: '198.51.100.40' })).status).toBe(429)
  })

  it('rotar IPs: a los 50 fallos la cuenta se cierra para todos; otra cuenta de la tienda sigue entrando', async () => {
    const email = await createUser(store, 'many')
    const other = await createUser(store, 'otra')
    for (let i = 0; i < 50; i++) {
      const r = await login({ email }, 'Wrong-Pass1!', { slug: store.slug, ip: `192.0.2.${1 + Math.floor(i / 5)}` })
      expect(r.status).toBe(401)
    }
    expect((await login({ email }, PASSWORD, { slug: store.slug, ip: '192.0.2.200' })).status).toBe(429)
    expect((await login({ email: other }, PASSWORD, { slug: store.slug, ip: '192.0.2.200' })).status).toBe(200)
  })

  it('tardar lo mismo con un correo que existe y con uno que no (mediana)', async () => {
    const email = await createUser(store, 'tim')
    const known: number[] = []
    const unknown: number[] = []
    // Different address on every try so no limit interferes. Interleaved so machine noise hits both equally.
    for (let i = 0; i < 15; i++) {
      let t = performance.now()
      const a = await login({ email }, 'Wrong-Pass1!', { slug: store.slug, ip: `100.64.1.${i + 1}` })
      known.push(performance.now() - t)
      t = performance.now()
      const b = await login({ email: `nadie-${i}@loyalty-test.invalid` }, 'Wrong-Pass1!', { slug: store.slug, ip: `100.64.2.${i + 1}` })
      unknown.push(performance.now() - t)
      expect(a.status).toBe(401)
      expect(b.status).toBe(401)
      expect(b.body).toEqual(a.body)
    }
    const mk = median(known)
    const mu = median(unknown)
    console.log(`login medians: existing ${mk.toFixed(1)} ms, unknown ${mu.toFixed(1)} ms`)
    // Before the fix: ~76 ms vs ~5 ms. Both now pay one bcrypt comparison.
    expect(mu).toBeGreaterThan(mk * 0.7)
    expect(mu).toBeLessThan(mk * 1.4)
  })
})
