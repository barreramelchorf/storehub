import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { startHarness, label, type HarnessRoute } from './helpers/route-harness'

// Spec loyalty-search §3.5, case 16. Built from the REAL API (`buildApp()`): every /api/admin/loyalty/* route is called with
// `app.inject` as a user with only loyalty.scan (a cashier), as a user with no permission, and as an administrator, ALL in a
// store that HAS Loyalty (config.modules.loyalty === true). The same test used to run with a store without modules and expect
// the administrator to pass everywhere: that fixed the MO-1 hole as correct. What a store WITHOUT Loyalty gets is in
// product-gating.test.ts. Only the login and the tenant lookup are replaced (helpers/route-harness.ts); the product gate and
// the permission checks are the real ones, and the handlers never run (a last hook answers 204).
vi.mock('../middleware/auth.js', async () => (await import('./helpers/route-harness')).authMock)
vi.mock('../middleware/tenant.js', async () => (await import('./helpers/route-harness')).tenantMock)

const WITH_LOYALTY = { modules: { pos: true, loyalty: true } }

/** The only /api/admin/loyalty routes a cashier (loyalty.scan, no loyalty.manage) may call. */
const ALLOWED_FOR_SCAN = new Set([
  'POST /api/admin/loyalty/scan',
  'POST /api/admin/loyalty/lookup',   // read-only scanner (Loyalty off): shows the card, adds nothing
  'GET /api/admin/loyalty/access',    // whether the panel opens read-only
  'POST /api/admin/loyalty/redeem',
  'POST /api/admin/loyalty/operate',
  'GET /api/admin/loyalty/cards/by-phone',
  'GET /api/admin/loyalty/cards/search',
  'POST /api/admin/loyalty/cards/:id/handoff',
  'GET /api/admin/loyalty/cards/:id/handoff/:handoffId',
])

let harness: Awaited<ReturnType<typeof startHarness>>
let found: HarnessRoute[] = []
beforeAll(async () => {
  harness = await startHarness()
  found = harness.routes.filter((r) => r.url.startsWith('/api/admin/loyalty'))
}, 60_000)
afterAll(async () => { await harness?.close() })
const call = (route: HarnessRoute, permissions: string[]) => harness.call(route, { permissions, config: WITH_LOYALTY })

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
