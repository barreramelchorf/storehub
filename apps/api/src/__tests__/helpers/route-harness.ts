import type { FastifyInstance, RouteOptions } from 'fastify'

/**
 * Harness for tests that need EVERY route of the real API (`buildApp()`): the login (`authenticate`) and the tenant lookup
 * (`resolveTenant`) are replaced because the real ones read the database; the product gate and the permission checks
 * (`requirePermission`) are the real ones. After the route's own checks a last handler answers 204, so no handler ever runs:
 * 204 = "every check let this request through"; 403 = one of them refused (the body says which).
 *
 * Each test file must declare the two mocks (vi.mock is hoisted per file):
 *   vi.mock('../middleware/auth.js', async () => (await import('./helpers/route-harness')).authMock)
 *   vi.mock('../middleware/tenant.js', async () => (await import('./helpers/route-harness')).tenantMock)
 * The request says who it is with headers: x-test-permissions (JSON array) and x-test-config (the store's `config`, JSON).
 */
export const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const USER_ID = '00000000-0000-4000-8000-000000000002'
const UUID = '00000000-0000-4000-8000-0000000000aa'

export const tenantMock = {
  resolveTenant: async (request: any) => {
    const raw = request.headers['x-test-config']
    request.tenant = { id: TENANT_ID, slug: 'x', name: 'X', config: raw === undefined ? {} : JSON.parse(String(raw)) }
  },
}

export const authMock = {
  authenticate: async (request: any) => {
    request.user = { id: USER_ID, tenantId: TENANT_ID, email: 'x@loyalty-test.invalid', permissions: JSON.parse(String(request.headers['x-test-permissions'] ?? '[]')) }
  },
}

export interface HarnessRoute { method: string; url: string }
export const label = (r: HarnessRoute) => `${r.method} ${r.url}`

export async function startHarness() {
  process.env.DATABASE_URL ??= 'postgres://nobody:nobody@127.0.0.1:1/none'
  process.env.JWT_SECRET ??= 'test-secret'
  const routes: HarnessRoute[] = []
  const seen = new Set<string>()
  const { buildApp } = await import('../../app.js')
  const app: FastifyInstance = await buildApp({
    logger: false,
    onRoute: (r: RouteOptions) => {
      const passed = async (_req: any, reply: any) => reply.code(204).send()
      r.preHandler = ([] as any[]).concat(r.preHandler ?? [], passed)
      for (const method of ([] as string[]).concat(r.method as any)) {
        if (method === 'HEAD' || method === 'OPTIONS') continue
        const key = `${method} ${r.url}`
        if (!seen.has(key)) { seen.add(key); routes.push({ method, url: r.url }) }
      }
    },
  })
  await app.ready()
  let n = 0
  async function call(route: HarnessRoute, opts: { permissions?: string[]; config?: unknown } = {}) {
    const url = route.url.replace(/:\w+/g, UUID).replace('*', 'x')
    const res = await app.inject({
      method: route.method as any, url,
      // A different client address per call: the per-route rate limits must not interfere with a test that calls every route.
      remoteAddress: `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${++n & 255}`,
      headers: {
        'x-test-permissions': JSON.stringify(opts.permissions ?? []),
        'x-test-config': JSON.stringify(opts.config ?? {}),
        'content-type': 'application/json',
      },
      payload: route.method === 'GET' || route.method === 'DELETE' ? undefined : '{}',
    })
    let body: any
    try { body = res.json() } catch { body = undefined }
    return { status: res.statusCode, error: body?.error as string | undefined, code: body?.code as string | undefined }
  }
  return { app, routes, call, close: () => app.close() }
}
