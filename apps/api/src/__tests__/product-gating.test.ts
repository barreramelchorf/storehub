import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { startHarness, label, type HarnessRoute } from './helpers/route-harness'
import { classifyRoute, LOYALTY_OFF_ALLOWED, type RouteClass } from '../lib/product-routes'
import { LOYALTY_NOT_CONTRACTED, LOYALTY_NOT_CONTRACTED_CODE, POS_NOT_CONTRACTED_CODE } from '@storehub/schemas'

// MO-1 + PV-1 (dynamic layer). Every route the REAL API registers (`buildApp()`) must be classified (POS, Loyalty, both,
// public, platform, device...), and the product each class needs must really be enforced on it. Only the login and the tenant
// lookup are replaced (helpers/route-harness.ts): the gate, the permission checks and the route registration are the real ones.
vi.mock('../middleware/auth.js', async () => (await import('./helpers/route-harness')).authMock)
vi.mock('../middleware/tenant.js', async () => (await import('./helpers/route-harness')).tenantMock)

const ALL_PERMISSIONS = ['loyalty.scan', 'loyalty.manage', 'sales.create', 'sales.view', 'sales.delete', 'sales.override_price', 'sales.backdate',
  'inventory.view', 'inventory.manage', 'inventory.restock', 'analytics.view', 'audit.view', 'settings.manage', 'users.manage', 'documents.manage', 'cash.view']

const BOTH = { modules: { pos: true, loyalty: true } }
/** Stores that do NOT have Loyalty, in every shape the data can take (legacy stores have no `modules`; "true" is a string). */
const WITHOUT_LOYALTY: [string, unknown][] = [
  ['config vacío (tienda antigua)', {}],
  ['config nulo', null],
  ['modules vacío', { modules: {} }],
  ['modules nulo', { modules: null }],
  ['solo POS, sin la clave loyalty', { modules: { pos: true, inventory: true, analytics: true } }],
  ['loyalty apagada', { modules: { pos: true, loyalty: false } }],
  ['loyalty como texto "true" (la API y SQL lo leen distinto: solo el booleano cuenta)', { modules: { pos: true, loyalty: 'true' } }],
]

let h: Awaited<ReturnType<typeof startHarness>>
const byClass = new Map<RouteClass, HarnessRoute[]>()
beforeAll(async () => {
  h = await startHarness()
  for (const r of h.routes) {
    const cls = classifyRoute(r.url)
    if (cls) byClass.set(cls, [...(byClass.get(cls) ?? []), r])
  }
}, 60_000)
afterAll(async () => { await h?.close() })
const routesOf = (...c: RouteClass[]) => c.flatMap((x) => byClass.get(x) ?? [])
const asAdmin = (r: HarnessRoute, config: unknown) => h.call(r, { permissions: ALL_PERMISSIONS, config })

describe('clasificación de todas las rutas registradas (PV-1)', () => {
  it('ninguna ruta queda sin clasificar: una ruta nueva obliga a decidir a qué producto pertenece', () => {
    const unclassified = h.routes.filter((r) => !classifyRoute(r.url)).map(label)
    expect(unclassified).toEqual([])
    expect(h.routes.length).toBeGreaterThanOrEqual(130) // not an empty enumeration
  })
  it('cada clase tiene rutas (una clase vacía sería una clasificación que ya no coincide con nada)', () => {
    for (const cls of ['loyalty', 'pos+loyalty', 'pos', 'store-admin', 'public', 'device', 'platform', 'auth', 'webhook', 'health'] as RouteClass[]) {
      expect(byClass.get(cls)?.length ?? 0, cls).toBeGreaterThan(0)
    }
    expect(byClass.get('loyalty')!.length).toBeGreaterThanOrEqual(39) // the 39 audited routes (loyalty-admin 27 + balance 10 + 2 logos)
  })
  it('las rutas de Lealtad del archivo de marca (branding.ts) quedan dentro del control por prefijo', () => {
    const loyalty = byClass.get('loyalty')!.map(label)
    expect(loyalty).toContain('POST /api/admin/loyalty/logo')
    expect(loyalty).toContain('POST /api/admin/loyalty/logo/trim')
  })
  it('la lista de lo que sigue abierto sin Lealtad (D-1) no tiene entradas viejas y no contiene nada que sume valor', () => {
    const registered = new Set(byClass.get('loyalty')!.map(label))
    for (const k of LOYALTY_OFF_ALLOWED) expect(registered.has(k), `entrada sin ruta: ${k}`).toBe(true)
    const writes = [...LOYALTY_OFF_ALLOWED].filter((k) => !k.startsWith('GET '))
    // Spending what exists, blocking/unblocking a card (protects the customer) and a balance correction that the handler limits to
    // taking money off. Void, revert, top-up, sell, scan, point adjust, campaigns and programs are NOT here.
    expect(writes.sort()).toEqual([
      'POST /api/admin/loyalty/cards/:id/balance-adjust', 'POST /api/admin/loyalty/cards/:id/block', 'POST /api/admin/loyalty/cards/:id/unblock',
      'POST /api/admin/loyalty/lookup', 'POST /api/admin/loyalty/operate', 'POST /api/admin/loyalty/redeem',
    ])
    for (const closed of ['POST /api/admin/loyalty/cards/:id/void', 'POST /api/admin/loyalty/movements/:id/reverse', 'POST /api/admin/loyalty/cards/:id/topup',
      'POST /api/admin/loyalty/cards/:id/adjust', 'POST /api/admin/loyalty/scan', 'DELETE /api/admin/loyalty/cards/:id']) {
      expect(LOYALTY_OFF_ALLOWED.has(closed), `${closed} debe seguir cerrada sin Lealtad`).toBe(false)
    }
  })
})

describe.each(WITHOUT_LOYALTY)('tienda sin Lealtad: %s', (_name, config) => {
  it('cada ruta del panel de Lealtad responde 403 loyalty_not_contracted, salvo la lista de D-1, aun con todos los permisos', async () => {
    for (const r of byClass.get('loyalty')!) {
      const res = await asAdmin(r, config)
      if (LOYALTY_OFF_ALLOWED.has(label(r))) expect({ route: label(r), status: res.status }, 'permitida por D-1').toEqual({ route: label(r), status: 204 })
      else expect({ route: label(r), ...res }).toEqual({ route: label(r), status: 403, error: LOYALTY_NOT_CONTRACTED, code: LOYALTY_NOT_CONTRACTED_CODE })
    }
  }, 60_000)
  it('el escáner de la integración con POS también responde 403 de Lealtad', async () => {
    for (const r of byClass.get('pos+loyalty')!) {
      expect(await asAdmin(r, config), label(r)).toMatchObject({ status: 403, code: LOYALTY_NOT_CONTRACTED_CODE })
    }
  })
  it('lo que no es Lealtad no cambia: POS, usuarios, configuración y auditoría siguen pasando', async () => {
    for (const r of routesOf('pos', 'store-admin')) {
      const res = await asAdmin(r, config)
      // POS stays on for these configs (no `pos: false`); nothing here may answer with the Loyalty refusal.
      expect({ route: label(r), status: res.status, code: res.code }, label(r)).toEqual({ route: label(r), status: 204, code: undefined })
    }
  }, 60_000)
})

describe('tienda con Lealtad', () => {
  it('todas las rutas de Lealtad pasan (administrador con todos los permisos)', async () => {
    for (const r of byClass.get('loyalty')!) expect(await asAdmin(r, BOTH), label(r)).toMatchObject({ status: 204 })
  }, 60_000)
  it('una tienda de solo Lealtad (pos:false, loyalty:true) usa su panel y sigue sin POS', async () => {
    const only = { modules: { pos: false, loyalty: true } }
    for (const r of byClass.get('loyalty')!) expect(await asAdmin(r, only), label(r)).toMatchObject({ status: 204 })
    for (const r of routesOf('pos', 'pos+loyalty')) expect(await asAdmin(r, only), label(r)).toMatchObject({ status: 403, code: POS_NOT_CONTRACTED_CODE })
  }, 60_000)
  it('la integración (POS + Lealtad) pasa con los dos productos', async () => {
    for (const r of byClass.get('pos+loyalty')!) expect(await asAdmin(r, BOTH), label(r)).toMatchObject({ status: 204 })
  })
  it('cajero con solo loyalty.scan: el escáner y la búsqueda pasan; lo que pide loyalty.manage sigue dando Forbidden', async () => {
    const scan = (m: string, u: string) => h.call({ method: m, url: u }, { permissions: ['loyalty.scan'], config: BOTH })
    expect(await scan('POST', '/api/admin/loyalty/scan')).toMatchObject({ status: 204 })
    expect(await scan('GET', '/api/admin/loyalty/cards/search')).toMatchObject({ status: 204 })
    expect(await scan('POST', '/api/admin/loyalty/programs')).toMatchObject({ status: 403, error: 'Forbidden' })
  })
})

describe('orden de los controles', () => {
  it('sin permiso sigue respondiendo Forbidden (el control de producto no revela nada a quien no puede usar la ruta)', async () => {
    const res = await h.call({ method: 'POST', url: '/api/admin/loyalty/scan' }, { permissions: [], config: {} })
    expect(res).toMatchObject({ status: 403, error: 'Forbidden' })
  })
  it('un cajero con solo loyalty.scan en una tienda sin Lealtad recibe el aviso de Lealtad en el escáner', async () => {
    const res = await h.call({ method: 'POST', url: '/api/admin/loyalty/scan' }, { permissions: ['loyalty.scan'], config: { modules: { pos: true } } })
    expect(res).toMatchObject({ status: 403, code: LOYALTY_NOT_CONTRACTED_CODE })
  })
})

describe('POS sigue igual', () => {
  it('una tienda sin Lealtad usa todo el POS; una de solo Lealtad no (403 de POS)', async () => {
    for (const r of byClass.get('pos')!) {
      expect(await asAdmin(r, { modules: { pos: true } }), label(r)).toMatchObject({ status: 204 })
      expect(await asAdmin(r, { modules: { pos: false, loyalty: true } }), label(r)).toMatchObject({ status: 403, code: POS_NOT_CONTRACTED_CODE })
    }
  }, 60_000)
})
