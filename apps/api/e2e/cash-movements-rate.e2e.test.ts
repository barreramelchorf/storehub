import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { as, world } from './helpers'

// Rate limit of POST /api/admin/cash-movements: 10 per minute per user (lib/rate-limits.ts). The Compose API raises it for the
// rest of the suite (CASH_MOVEMENT_USER_MAX=10000), so this file only runs when the API was started with the real value:
//   CASH_MOVEMENT_USER_MAX=10 docker compose up -d api   &&   CASH_MOVEMENT_RATE_E2E=1 pnpm e2e -- cash-movements-rate
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const sql = postgres(DATABASE_URL, { max: 1 })
const enabled = process.env.CASH_MOVEMENT_RATE_E2E === '1'

const A = () => world().a
const mv = (o: Record<string, unknown> = {}) => ({ requestId: randomUUID(), direction: 'in', category: 'extra_float', amountCents: 100, reason: 'Prueba de límite', ...o })

describe.skipIf(!enabled)('límite de registros por minuto (sondeo del esperado)', () => {
  beforeAll(async () => {
    await sql`update tenants set config = jsonb_set(coalesce(config, '{}'), '{modules,cashSessions}', to_jsonb(true)) where id = ${A().id}`
    await sql`insert into cash_sessions (tenant_id, status, opened_by, opening_float, business_date) values (${A().id}, 'open', ${A().adminId}, 100, ${new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' })})`
  })
  afterAll(async () => {
    await sql`update tenants set config = jsonb_set(coalesce(config, '{}'), '{modules,cashSessions}', to_jsonb(false)) where id = ${A().id}`
    await sql.end()
  })

  it('el cajero pasa 10 por minuto y el 11 recibe 429 en español; no se guarda ni se responde 409/201 (sin oráculo)', async () => {
    const cashier = as(A(), 'cashier')
    const statuses: number[] = []
    for (let i = 0; i < 12; i++) statuses.push((await cashier.post('/api/admin/cash-movements', mv({ direction: 'out', category: 'supplies', amountCents: 90_000_00 }))).status)
    expect(statuses.slice(0, 10).every((s) => s === 409)).toBe(true) // 10 answers "bigger than expected"
    expect(statuses.slice(10)).toEqual([429, 429])
    const r = await cashier.post('/api/admin/cash-movements', mv())
    expect(r.status).toBe(429)
    expect(JSON.stringify(r.body)).toMatch(/Demasiadas solicitudes/)
  })
  it('el límite es por usuario: el admin de la misma tienda sigue pudiendo registrar', async () => {
    const r = await as(A()).post('/api/admin/cash-movements', mv())
    expect(r.status).toBe(201)
  })
  it('otra tienda no comparte el contador', async () => {
    const b = world().b
    await sql`update tenants set config = jsonb_set(coalesce(config, '{}'), '{modules,cashSessions}', to_jsonb(true)) where id = ${b.id}`
    await sql`insert into cash_sessions (tenant_id, status, opened_by, opening_float, business_date) values (${b.id}, 'open', ${b.adminId}, 100, ${new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' })})`
    expect((await as(b, 'cashier').post('/api/admin/cash-movements', mv())).status).toBe(201)
    await sql`update tenants set config = jsonb_set(coalesce(config, '{}'), '{modules,cashSessions}', to_jsonb(false)) where id = ${b.id}`
  })
})
