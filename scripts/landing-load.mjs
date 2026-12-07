// Load measurement of the landing demo against LOCAL Docker Compose (.kiro/specs/landing.md, section 11).
// N visitors at once, each creates a demo card and then simulates one visit. Meanwhile a real store (created here through the
// platform API, deleted at the end) keeps scanning cards, to see whether the demo slows real stores down.
//
//   node scripts/landing-load.mjs 10 50 100 200         # concurrency levels
//
// Not representative of production: Compose on a laptop, no CPU limit on the API container (the cluster pod has 600m), and
// without Apple/Google certificates, so the .pkpass build and the pushes are NOT part of what is measured (see TECH_DEBT
// "Pases de Wallet: costo medido": ~150 ms of API CPU per Apple pass). Refuses to run against anything but localhost.
import { execFileSync } from 'node:child_process'

const API = process.env.API_URL ?? 'http://localhost:3001'
const KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const PASSWORD = 'E2e-Test-Pass1!'
if (!['localhost', '127.0.0.1'].includes(new URL(API).hostname)) throw new Error('Solo localhost')
const levels = process.argv.slice(2).map(Number).filter(Boolean)
if (!levels.length) levels.push(10, 50, 100)
const MARK = `Carga${Date.now().toString(36)}`
const psql = (q) => execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'storehub', '-At', '-c', q], { encoding: 'utf8' }).trim()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function call(method, path, { token, body, slug, platform, headers } = {}) {
  const t0 = performance.now()
  const res = await fetch(API + path, { method, headers: { 'content-type': 'application/json', ...(slug ? { 'x-tenant-slug': slug } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(platform ? { 'x-platform-key': KEY } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined })
  const text = await res.text(); let json; try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, body: json, ms: performance.now() - t0 }
}
const pct = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]) }
const row = (label, ms, extra = '') => `${label.padEnd(34)} n=${String(ms.length).padStart(4)}  p50=${String(pct(ms, 50)).padStart(5)} ms  p95=${String(pct(ms, 95)).padStart(5)} ms  max=${String(pct(ms, 100)).padStart(5)} ms ${extra}`

// A real store with a few cards, scanned by a cashier.
const slug = `e2e-load-${Date.now().toString(36)}`
const created = await call('POST', '/api/platform/tenants', { platform: true, body: { name: 'E2E carga', slug, adminEmail: `admin@${slug}.invalid`, adminPassword: PASSWORD } })
const tenantId = created.body.tenant.id
try {
  await call('PUT', `/api/platform/tenants/${tenantId}`, { platform: true, body: { loyaltyEnabled: true } })
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const token = (await call('POST', '/api/auth/login', { slug, body: { email: `admin@${slug}.invalid`, password: PASSWORD } })).body.accessToken
  const program = (await call('POST', '/api/admin/loyalty/programs', { slug, token, body: { name: 'Carga', pointsPerVisit: 1, welcomePoints: 0, maxScansPerDay: 0, rewardThreshold: 5, rewardDescription: 'Premio' } })).body
  const codes = []
  for (let i = 0; i < 5; i++) {
    const e = await call('POST', '/api/public/loyalty/enroll', { slug, body: { customerName: `Cliente carga ${i}`, customerEmail: `carga${i}-${Date.now()}@loyalty-test.invalid`, customerPhone: `5509${String(1000000 + i * 31).slice(0, 6)}`.slice(0, 10).padEnd(10, '0'), programId: program.id } })
    codes.push(psql(`select member_code from loyalty_cards where id = '${e.body.cardId}'`))
  }
  const probe = async () => (await call('POST', '/api/admin/loyalty/scan', { slug, token, body: { cardId: codes[Math.floor(Math.random() * codes.length)] } })).ms

  // Baseline of the real store alone.
  const base = []
  for (let i = 0; i < 30; i++) { base.push(await probe()); await sleep(30) }
  console.log('Tienda real sola (escáner):')
  console.log('  ' + row('escaneo', base))

  for (const n of levels) {
    console.log(`\n${n} visitantes a la vez (crear tarjeta + 1 visita):`)
    let stop = false
    const during = []
    const prober = (async () => { while (!stop) { during.push(await probe()); await sleep(30) } })()
    const t0 = performance.now()
    const outcomes = await Promise.all(Array.from({ length: n }, async (_, i) => {
      const c = await call('POST', '/api/public/demo/cards', { body: { name: `${MARK} ${n}-${i}` } })
      if (c.status !== 201) return { create: c, visit: null }
      const v = await call('POST', `/api/public/demo/cards/${c.body.cardId}/visit`, { body: {}, headers: { 'x-demo-token': c.body.demoToken } })
      return { create: c, visit: v }
    }))
    const wall = Math.round(performance.now() - t0)
    stop = true; await prober
    const ok = outcomes.filter((o) => o.create.status === 201)
    const created429 = outcomes.filter((o) => o.create.status === 429).length
    const visits = ok.map((o) => o.visit).filter(Boolean)
    console.log('  ' + row('crear tarjeta', ok.map((o) => o.create.ms), `(201: ${ok.length}, 429: ${created429}, otros: ${outcomes.length - ok.length - created429})`))
    console.log('  ' + row('simular visita', visits.filter((v) => v.status === 200).map((v) => v.ms), `(200: ${visits.filter((v) => v.status === 200).length}, 429: ${visits.filter((v) => v.status === 429).length}, otros: ${visits.filter((v) => ![200, 429].includes(v.status)).length})`))
    console.log('  ' + row('escaneo de la tienda real durante', during, `(todo el lote en ${wall} ms)`))
    // Let the 1-minute window of the site-wide cap and the per-IP counters recover between levels.
    await sleep(Number(process.env.PAUSE_MS ?? 62_000))
  }
} finally {
  psql(`delete from audit_log where entity_type = 'loyalty_card' and entity_id in (select id::text from loyalty_cards where customer_name like '${MARK}%')`)
  psql(`delete from loyalty_cards where customer_name like '${MARK}%'`)
  psql(`delete from sales where tenant_id = '${tenantId}'; delete from tenants where id = '${tenantId}'`)
  console.log('\nDatos de prueba borrados.')
}
