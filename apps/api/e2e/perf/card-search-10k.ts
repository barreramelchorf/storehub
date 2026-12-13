/**
 * Timing of the card search with 10,000 cards in ONE store (spec loyalty-search §5). Not part of the e2e suite (slow, and it
 * waits for the rate limit between groups). Local Docker Compose only:
 *   cd apps/api && npx tsx e2e/perf/card-search-10k.ts
 * Creates a store, inserts 10,000 test cards (@loyalty-test.invalid), measures HTTP time per kind of search
 * (50 requests each, p50/p95/max) and the database time with EXPLAIN ANALYZE, then deletes the store.
 */
import postgres from 'postgres'
import { performance } from 'node:perf_hooks'
import { API_URL, call } from '../client'

const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PASSWORD = 'E2e-Test-Pass1!'
const local = new Set(['localhost', '127.0.0.1', '::1'])
if (!local.has(new URL(API_URL).hostname) || !local.has(new URL(DATABASE_URL).hostname)) throw new Error('Local stack only')
const sql = postgres(DATABASE_URL, { max: 2 })
const key = { 'x-platform-key': PLATFORM_KEY }
const slug = `e2e-perf-${Date.now().toString(36)}`
const N = Number(process.env.PERF_REQUESTS ?? 50)

const pct = (a: number[], p: number) => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))]

async function main() {
  const created = await call('POST', '/api/platform/tenants', { headers: key, body: { name: 'E2E perf', slug, adminEmail: `admin@${slug}.invalid`, adminPassword: PASSWORD } })
  const tenantId = created.body.tenant.id as string
  try {
    await call('PUT', `/api/platform/tenants/${tenantId}`, { headers: key, body: { loyaltyEnabled: true } })
    const login = await call('POST', '/api/auth/login', { slug, body: { email: `admin@${slug}.invalid`, password: PASSWORD } })
    const token = login.body.accessToken
    const prog = await call('POST', '/api/admin/loyalty/programs', { slug, token, body: { name: 'Perf' } })
    const programId = prog.body.id as string
    await sql`
      with names as (select array['José','María','Ángel','Niño','Muñoz','Pérez','López','García','Hernández','Ñandú','Sofía','Luis','Carmen','Rodríguez','Martínez','Gómez','Díaz','Ruiz','Torres','Ramírez'] as a)
      insert into loyalty_cards (tenant_id, program_id, customer_name, customer_email, customer_phone, serial_number, member_code, auth_token)
      select ${tenantId}, ${programId},
        names.a[1 + (g*7) % 20] || ' ' || names.a[1 + (g*13) % 20] || ' ' || names.a[1 + (g*17+3) % 20] || ' P' || g,
        'perf' || g || '@loyalty-test.invalid',
        case g % 3 when 0 then '55' || lpad(((g*7919) % 100000000)::text, 8, '0')
                   when 1 then '+52 55 ' || lpad(((g*7919) % 10000)::text, 4, '0') || ' ' || lpad(((g*104729) % 10000)::text, 4, '0')
                   else '(55) ' || lpad(((g*31) % 10000)::text, 4, '0') || '-' || lpad(((g*17) % 10000)::text, 4, '0') end,
        gen_random_uuid()::text, 'P' || lpad(g::text, 7, '0'), md5(g::text)
      from names, generate_series(1, 10000) g`
    await sql`analyze loyalty_cards`
    const [{ n }] = await sql`select count(*)::int n from loyalty_cards where tenant_id = ${tenantId}`
    console.log(`cards in the store: ${n}`)

    const cases: [string, () => string][] = [
      ['nombre, una palabra (muchos resultados)', () => 'jose'],
      ['nombre, dos palabras', () => `nino ramirez`],
      ['nombre sin resultados (recorre todo)', () => 'zzzqqq'],
      ['últimos 4 dígitos', () => String(1000 + Math.floor(Math.random() * 9000))],
      ['celular completo', () => `55 ${1000 + Math.floor(Math.random() * 9000)} ${1000 + Math.floor(Math.random() * 9000)}`],
    ]
    for (const [label, q] of cases) {
      const ms: number[] = []
      for (let i = 0; i < N; i++) {
        const t0 = performance.now()
        const r = await call('GET', `/api/admin/loyalty/cards/search?q=${encodeURIComponent(q())}`, { slug, token })
        ms.push(performance.now() - t0)
        if (r.status !== 200) throw new Error(`${label}: HTTP ${r.status} ${JSON.stringify(r.body)}`)
      }
      console.log(`${label.padEnd(42)} HTTP p50 ${pct(ms, 0.5).toFixed(1)} ms · p95 ${pct(ms, 0.95).toFixed(1)} ms · max ${Math.max(...ms).toFixed(1)} ms (${N} peticiones)`)
      await new Promise((r) => setTimeout(r, 61_000)) // per-user limit: 60 requests per minute
    }

    const explain = async (label: string, q: ReturnType<typeof sql>) => {
      const times: number[] = []
      for (let i = 0; i < 30; i++) {
        const rows = await sql`explain (analyze, format json) ${q}`
        times.push(rows[0]['QUERY PLAN'][0]['Execution Time'])
      }
      console.log(`${label.padEnd(42)} DB p50 ${pct(times, 0.5).toFixed(1)} ms · p95 ${pct(times, 0.95).toFixed(1)} ms · max ${Math.max(...times).toFixed(1)} ms`)
    }
    const name = (w: string) => sql`select id from loyalty_cards where tenant_id = ${tenantId} and status = 'active' and lower(unaccent(customer_name)) like lower(unaccent(${'%' + w + '%'})) escape '\\' order by customer_name, created_at desc limit 10`
    await explain('nombre "jose"', name('jose'))
    await explain('nombre inexistente', name('zzzqqq'))
    await explain('últimos 4', sql`select id from loyalty_cards where tenant_id = ${tenantId} and status = 'active' and right(regexp_replace(coalesce(customer_phone, ''), '[^0-9]', '', 'g'), 4) = '1234' order by customer_name limit 10`)
  } finally {
    await sql`delete from tenants where id = ${tenantId}`
    await sql.end()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
