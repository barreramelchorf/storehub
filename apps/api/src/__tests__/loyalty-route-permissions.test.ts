import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify, { type FastifyInstance } from 'fastify'

// Spec loyalty-search §3.5, case 16. Built from the REAL routes: every module in routes/ is registered in a Fastify instance
// that records each route with `onRoute`, and every /api/admin/loyalty/* route is then called with `app.inject` as a user
// with only loyalty.scan (a cashier), as a user with no permission, and as an administrator. A route registered in any other
// way than the usual `app.get('/path', ...)` is still seen. Only the login is replaced (the real one reads the database);
// the permission checks (`requirePermission`) are the real ones. After the route's own checks a last hook answers 204, so
// the handlers never run: 204 = "every permission check let this user through", 403 "Forbidden" = one of them refused.
process.env.DATABASE_URL ??= 'postgres://nobody:nobody@127.0.0.1:1/none'
process.env.JWT_SECRET ??= 'test-secret'

vi.mock('../middleware/auth.js', () => ({
  authenticate: async (request: any) => {
    request.tenant = { id: '00000000-0000-4000-8000-000000000001', slug: 'x', config: {} }
    request.user = { id: '00000000-0000-4000-8000-000000000002', tenantId: request.tenant.id, email: 'x@loyalty-test.invalid', permissions: JSON.parse(String(request.headers['x-test-permissions'] ?? '[]')) }
  },
}))

/** The only /api/admin/loyalty routes a cashier (loyalty.scan, no loyalty.manage) may call. */
const ALLOWED_FOR_SCAN = new Set([
  'POST /api/admin/loyalty/scan',
  'POST /api/admin/loyalty/redeem',
  'POST /api/admin/loyalty/operate',
  'GET /api/admin/loyalty/cards/by-phone',
  'GET /api/admin/loyalty/cards/search',
  'POST /api/admin/loyalty/cards/:id/handoff',
  'GET /api/admin/loyalty/cards/:id/handoff/:handoffId',
])

interface Found { method: string; url: string }
const found: Found[] = []
const apps: FastifyInstance[] = []
const UUID = '00000000-0000-4000-8000-0000000000aa'

beforeAll(async () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'routes')
  const seen = new Set<string>()
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.ts')).sort()) {
    const mod = await import(/* @vite-ignore */ `../routes/${f}`)
    for (const [name, fn] of Object.entries(mod)) {
      if (typeof fn !== 'function' || !/Routes$/.test(name)) continue
      const app = Fastify({ logger: false })
      app.addHook('onRoute', (r) => {
        const passed = async (_req: any, reply: any) => reply.code(204).send()
        r.preHandler = ([] as any[]).concat(r.preHandler ?? [], passed)
        for (const method of ([] as string[]).concat(r.method as any)) {
          if (method === 'HEAD' || method === 'OPTIONS') continue
          if (!r.url.startsWith('/api/admin/loyalty')) continue
          const key = `${method} ${r.url}`
          if (!seen.has(key)) { seen.add(key); found.push({ method, url: r.url }) }
        }
      })
      await app.register(fn as any)
      await app.ready()
      apps.push(app)
    }
  }
}, 60_000)
afterAll(async () => { await Promise.all(apps.map((a) => a.close())) })

async function call(route: Found, permissions: string[]) {
  const url = route.url.replace(/:\w+/g, UUID)
  for (const app of apps) {
    if (!app.hasRoute({ method: route.method as any, url: route.url })) continue
    const res = await app.inject({ method: route.method as any, url, headers: { 'x-test-permissions': JSON.stringify(permissions), 'content-type': 'application/json' }, payload: route.method === 'GET' ? undefined : '{}' })
    return { status: res.statusCode, error: (() => { try { return res.json()?.error } catch { return undefined } })() }
  }
  throw new Error(`route not found: ${route.method} ${route.url}`)
}
const label = (r: Found) => `${r.method} ${r.url}`

describe('permisos de las rutas de lealtad (rutas reales)', () => {
  it('encuentra las rutas de verdad (no queda vacía) y las de cada archivo', () => {
    expect(found.length).toBeGreaterThanOrEqual(35)
    for (const must of ['GET /api/admin/loyalty/cards/search', 'POST /api/admin/loyalty/cards/:id/topup', 'POST /api/admin/loyalty/logo', 'POST /api/admin/loyalty/operate', 'GET /api/admin/loyalty/campaigns']) {
      expect(found.map(label), must).toContain(must)
    }
    // Every route the allowed list names exists (a renamed route must not leave a stale entry).
    for (const a of ALLOWED_FOR_SCAN) expect(found.map(label), a).toContain(a)
  })

  it('sin ningún permiso: 403 "Forbidden" en todas', async () => {
    for (const r of found) {
      const res = await call(r, [])
      expect({ route: label(r), ...res }).toEqual({ route: label(r), status: 403, error: 'Forbidden' })
    }
  }, 60_000)

  it('cajero (solo loyalty.scan): 403 en todo lo que no esté en la lista permitida; lo permitido pasa la revisión de permisos', async () => {
    for (const r of found) {
      const res = await call(r, ['loyalty.scan'])
      if (ALLOWED_FOR_SCAN.has(label(r))) {
        expect(res.status, `${label(r)} debería pasar la revisión de permisos`).toBe(204)
      } else {
        expect({ route: label(r), ...res }, `${label(r)} no debería poder llamarlo un cajero`).toEqual({ route: label(r), status: 403, error: 'Forbidden' })
      }
    }
  }, 60_000)

  it('cada ruta tiene un permiso conocido: con loyalty.scan + loyalty.manage todas pasan (un permiso mal escrito dejaría la ruta cerrada para todos)', async () => {
    for (const r of found) {
      const res = await call(r, ['loyalty.scan', 'loyalty.manage'])
      expect(res.status, label(r)).toBe(204)
    }
  }, 60_000)
})
