import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

// The database here does not exist (port 1): any query fails. A request that is rejected for its FORMAT (bad id, missing
// token header, bad body) must answer without touching it, so junk requests cost no queries.
vi.hoisted(() => { process.env.DATABASE_URL = 'postgres://nobody:nobody@127.0.0.1:1/none'; process.env.DEMO_TENANT_SLUG = 'demo-storehub' })

import Fastify from 'fastify'
import { loyaltyDemoRoutes } from '../routes/loyalty-demo.js'

const GOOD_ID = '3f1c2d4e-1111-4222-8333-444455556666'
const TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEF0123456789_-'
let app: ReturnType<typeof Fastify>

beforeAll(async () => {
  app = Fastify({ logger: false })
  app.setErrorHandler((_e: unknown, _req: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => reply.code(500).send({ error: 'db' }))
  await app.register(loyaltyDemoRoutes)
  await new Promise((r) => setTimeout(r, 400)) // let the startup check of the demo store fail and finish
})
afterAll(async () => { await app.close() })

const req = (method: 'GET' | 'POST', url: string, headers: Record<string, string> = {}, payload?: unknown) =>
  app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as object } : {}) })

describe('visit, redeem y estado: se valida el formato antes de cualquier consulta', () => {
  it('control: con id y token bien formados SÍ se consulta la base (y aquí falla con 500)', async () => {
    expect((await req('POST', `/api/public/demo/cards/${GOOD_ID}/visit`, { 'x-demo-token': TOKEN })).statusCode).toBe(500)
  })
  it('id que no es UUID: 404 sin consultas', async () => {
    for (const [m, p] of [['GET', ''], ['POST', '/visit'], ['POST', '/redeem']] as const) {
      const r = await req(m, `/api/public/demo/cards/no-es-uuid${p}`, { 'x-demo-token': TOKEN }, m === 'POST' ? {} : undefined)
      expect(r.statusCode, `${m} ${p}`).toBe(404)
    }
  })
  it('sin el encabezado del token (o con uno corto o enorme): 404 sin consultas', async () => {
    for (const headers of [{} as Record<string, string>, { 'x-demo-token': '' }, { 'x-demo-token': 'corto' }, { 'x-demo-token': 'x'.repeat(101) }]) {
      for (const [m, p] of [['GET', ''], ['POST', '/visit'], ['POST', '/redeem']] as const) {
        const r = await req(m, `/api/public/demo/cards/${GOOD_ID}${p}`, headers, m === 'POST' ? {} : undefined)
        expect(r.statusCode, `${m} ${p} ${JSON.stringify(headers)}`).toBe(404)
      }
    }
  })
  it('canje sin requestId válido: 400 sin consultas', async () => {
    const r = await req('POST', `/api/public/demo/cards/${GOOD_ID}/redeem`, { 'x-demo-token': TOKEN }, { requestId: 'x' })
    expect(r.statusCode).toBe(400)
  })
})
