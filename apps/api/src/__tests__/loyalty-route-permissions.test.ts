import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Spec loyalty-search §3.5 / case 16: the only /api/admin/loyalty routes a cashier (loyalty.scan) can call are the ones
// listed here. A new route without loyalty.manage fails this test until someone decides, on purpose, that cashiers get it.
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'routes')
const ALLOWED_FOR_SCAN = new Set([
  'POST /api/admin/loyalty/scan',
  'POST /api/admin/loyalty/redeem',
  'POST /api/admin/loyalty/operate',
  'GET /api/admin/loyalty/cards/by-phone',
  'GET /api/admin/loyalty/cards/search',
  'POST /api/admin/loyalty/cards/:id/handoff',
  'GET /api/admin/loyalty/cards/:id/handoff/:handoffId',
])

function loyaltyRoutes() {
  const out: { route: string; permission: string }[] = []
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8')
    for (const m of src.matchAll(/app\.(get|post|put|patch|delete)\(\s*'(\/api\/admin\/loyalty[^']*)'([\s\S]*?)(?=\n\s*app\.(?:get|post|put|patch|delete)\(|\n}\s*$)/g)) {
      const perm = /(?:requirePermission|requireAnyPermission)\(([^)]*)\)/.exec(m[3])?.[1] ?? 'NONE'
      out.push({ route: `${m[1].toUpperCase()} ${m[2]}`, permission: perm.replace(/['"\s]/g, '') })
    }
  }
  return out
}

describe('permisos de las rutas de lealtad', () => {
  const routes = loyaltyRoutes()
  it('se encontraron las rutas (la prueba no queda vacía)', () => {
    expect(routes.length).toBeGreaterThan(30)
    expect(routes.some((r) => r.route === 'GET /api/admin/loyalty/cards/search')).toBe(true)
  })
  it('todas piden un permiso', () => {
    expect(routes.filter((r) => r.permission === 'NONE')).toEqual([])
  })
  it('las únicas con loyalty.scan son las de la lista; todo lo demás es loyalty.manage', () => {
    const scan = routes.filter((r) => r.permission === 'loyalty.scan').map((r) => r.route).sort()
    expect(scan).toEqual([...ALLOWED_FOR_SCAN].sort())
    const others = routes.filter((r) => r.permission !== 'loyalty.scan').map((r) => r.permission)
    expect(new Set(others)).toEqual(new Set(['loyalty.manage']))
  })
})
