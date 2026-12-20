import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

const mocks = vi.hoisted(() => ({
  findTenant: vi.fn(),
  findUser: vi.fn(),
  verifyToken: vi.fn(),
}))

vi.mock('@storehub/db', () => ({
  db: { query: { tenants: { findFirst: mocks.findTenant }, users: { findFirst: mocks.findUser } } },
  tenants: {},
}))
vi.mock('../plugins/jwt.js', () => ({ verifyToken: mocks.verifyToken }))

import { authenticate, MUST_CHANGE_ALLOWED_ROUTES, MUST_CHANGE_PASSWORD_CODE } from '../middleware/auth.js'
import { resolveTenant } from '../middleware/tenant.js'

// SE-3: the forced password change is enforced by the server, in `authenticate`, from the database flag.
describe('cambio de contraseña obligatorio en el servidor (SE-3)', () => {
  let mustChange: boolean

  beforeEach(() => {
    vi.clearAllMocks()
    mustChange = true
    mocks.findTenant.mockResolvedValue({ id: 'tenant-a', slug: 'a', customDomain: null })
    // The token says "no pending change": the database is what counts.
    mocks.verifyToken.mockResolvedValue({ userId: 'u1', tenantId: 'tenant-a', permissions: [], mustChangePassword: false })
    mocks.findUser.mockImplementation(async () => ({
      id: 'u1', tenantId: 'tenant-a', email: 'u@a.test', sessionVersion: 0,
      mustChangePassword: mustChange, role: { permissions: ['sales.create'] },
    }))
  })

  async function build() {
    const app = Fastify()
    app.addHook('preHandler', resolveTenant)
    app.addHook('preHandler', authenticate)
    app.post('/api/admin/sales', async () => ({ ok: true }))
    app.get('/api/admin/users', async () => ({ ok: true }))
    app.get('/api/admin/profile', async () => ({ ok: true }))
    app.put('/api/admin/profile/password', async () => ({ ok: true }))
    app.post('/api/admin/profile/logout-all', async () => ({ ok: true }))
    return app
  }
  const call = (app: Awaited<ReturnType<typeof build>>, method: 'GET' | 'POST' | 'PUT', url: string) =>
    app.inject({ method, url, headers: { authorization: 'Bearer t', 'x-tenant-slug': 'a' } })

  it('con la bandera, vender y operar dan 403 con el código estable', async () => {
    const app = await build()
    for (const [method, url] of [['POST', '/api/admin/sales'], ['GET', '/api/admin/users']] as const) {
      const r = await call(app, method, url)
      expect(r.statusCode).toBe(403)
      expect(r.json()).toEqual({ error: 'Debes cambiar tu contraseña antes de continuar.', code: MUST_CHANGE_PASSWORD_CODE })
    }
  })

  it('con la bandera, solo pasan perfil (lectura), cambio de contraseña y cerrar todas', async () => {
    const app = await build()
    expect((await call(app, 'GET', '/api/admin/profile')).statusCode).toBe(200)
    expect((await call(app, 'PUT', '/api/admin/profile/password')).statusCode).toBe(200)
    expect((await call(app, 'POST', '/api/admin/profile/logout-all')).statusCode).toBe(200)
    expect(MUST_CHANGE_ALLOWED_ROUTES.size).toBe(3)
  })

  it('sin la bandera todo pasa como antes', async () => {
    mustChange = false
    const app = await build()
    expect((await call(app, 'POST', '/api/admin/sales')).statusCode).toBe(200)
    expect((await call(app, 'GET', '/api/admin/users')).statusCode).toBe(200)
  })
})
