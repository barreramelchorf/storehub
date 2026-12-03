import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

const mocks = vi.hoisted(() => ({
  findTenant: vi.fn(),
  findUser: vi.fn(),
  verifyToken: vi.fn(),
}))

vi.mock('@storehub/db', () => ({
  db: {
    query: {
      tenants: { findFirst: mocks.findTenant },
      users: { findFirst: mocks.findUser },
    },
  },
  tenants: {},
}))

vi.mock('../plugins/jwt.js', () => ({ verifyToken: mocks.verifyToken }))

import { authenticate } from '../middleware/auth.js'
import { resolveTenant } from '../middleware/tenant.js'

describe('autorización entre tenants', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.verifyToken.mockResolvedValue({ userId: 'user-a', tenantId: 'tenant-a', permissions: [] })
    mocks.findUser.mockResolvedValue({
      id: 'user-a',
      tenantId: 'tenant-a',
      email: 'user@a.test',
      active: true,
      role: { permissions: ['sales.create'] },
    })
  })

  async function requestProtectedTenant(tenantId: string) {
    const app = Fastify()
    mocks.findTenant.mockResolvedValue({ id: tenantId, slug: tenantId, customDomain: null })
    app.addHook('preHandler', resolveTenant)
    app.addHook('preHandler', authenticate)
    app.get('/protected', async (request) => ({
      userId: request.user.id,
      tenantId: request.tenant.id,
    }))

    const response = await app.inject({
      method: 'GET',
      url: '/protected',
      headers: { authorization: 'Bearer token', 'x-tenant-slug': tenantId },
    })
    await app.close()
    return response
  }

  it('permite al usuario operar en su propio tenant', async () => {
    const response = await requestProtectedTenant('tenant-a')

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ userId: 'user-a', tenantId: 'tenant-a' })
  })

  it('rechaza un token válido usado contra otro tenant', async () => {
    const response = await requestProtectedTenant('tenant-b')

    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ error: 'No tienes acceso a esta tienda' })
    expect(mocks.findUser).toHaveBeenCalledOnce()
  })

  it('sigue rechazando la ausencia de credenciales', async () => {
    const app = Fastify()
    mocks.findTenant.mockResolvedValue({ id: 'tenant-a', slug: 'tenant-a', customDomain: null })
    app.addHook('preHandler', resolveTenant)
    app.addHook('preHandler', authenticate)
    app.get('/protected', async () => ({ ok: true }))

    const response = await app.inject({
      method: 'GET',
      url: '/protected',
      headers: { 'x-tenant-slug': 'tenant-a' },
    })

    expect(response.statusCode).toBe(401)
    expect(mocks.findUser).not.toHaveBeenCalled()
    await app.close()
  })
})
