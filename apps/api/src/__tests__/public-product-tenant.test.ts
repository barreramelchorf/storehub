import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

const mocks = vi.hoisted(() => ({
  findProduct: vi.fn(),
}))

vi.mock('@storehub/db', () => ({
  db: {
    query: {
      products: { findFirst: mocks.findProduct },
    },
  },
}))

import { publicRoutes } from '../routes/public.js'

describe('aislamiento de productos públicos por tenant', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('limita la consulta de modificadores al producto y al tenant resuelto', async () => {
    let conditions: any
    mocks.findProduct.mockImplementation(async ({ where }: any) => {
      const product = { id: 'products.id', tenantId: 'products.tenantId' }
      const operators = {
        eq: (column: unknown, value: unknown) => ({ operator: 'eq', column, value }),
        and: (...args: unknown[]) => ({ operator: 'and', conditions: args }),
      }
      conditions = where(product, operators)
      return null
    })

    const app = Fastify()
    app.addHook('preHandler', async (request) => {
      request.tenant = { id: 'tenant-a', config: {} } as any
    })
    await app.register(publicRoutes)

    const response = await app.inject({
      method: 'GET',
      url: '/api/public/products/product-b/modifiers',
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual([])
    expect(conditions).toEqual({
      operator: 'and',
      conditions: [
        { operator: 'eq', column: 'products.id', value: 'product-b' },
        { operator: 'eq', column: 'products.tenantId', value: 'tenant-a' },
      ],
    })
    await app.close()
  })
})
