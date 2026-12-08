import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// D13 details from the second integration review (2026-12-08): Retry-After when another request started the lock,
// a short Redis command timeout, and a startup line when REDIS_URL is missing.

const redisMock = { pttl: vi.fn(), eval: vi.fn(), on: vi.fn(), quit: vi.fn() }
const ctor = vi.fn(() => redisMock)
vi.mock('ioredis', () => ({ Redis: ctor }))
const insert = vi.fn(() => ({ values: () => ({ catch: () => Promise.resolve() }) }))
vi.mock('@storehub/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }) }), insert },
  auditLog: {}, loyaltyCards: { tenantId: 'tenant_id', memberCode: 'member_code', id: 'id' },
}))

const request = () => ({ tenant: { id: 't1' }, user: { id: 'u1' }, log: { warn: vi.fn(), error: vi.fn() }, routeOptions: { url: '/api/admin/loyalty/scan' } }) as any

describe('redis.ts', () => {
  const saved = process.env.REDIS_URL
  beforeEach(() => { vi.resetModules(); ctor.mockClear() })
  afterEach(() => { if (saved === undefined) delete process.env.REDIS_URL; else process.env.REDIS_URL = saved })

  it('sin REDIS_URL: una línea al arrancar diciendo que el límite de códigos (D13) está apagado', async () => {
    delete process.env.REDIS_URL
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { getRedis } = await import('../lib/redis.js')
    expect(getRedis()).toBeNull()
    expect(getRedis()).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toMatch(/REDIS_URL is not set: the invalid card code limit \(D13\) is off/)
    warn.mockRestore()
  })

  it('un Redis colgado no frena el escaneo: cada comando se rinde a los 300 ms o menos', async () => {
    process.env.REDIS_URL = 'redis://example.invalid:6379'
    const { getRedis } = await import('../lib/redis.js')
    getRedis()
    const opts = (ctor.mock.calls[0] as unknown as [string, { commandTimeout: number; enableOfflineQueue: boolean }])[1]
    expect(opts.commandTimeout).toBeLessThanOrEqual(300)
    expect(opts.enableOfflineQueue).toBe(false)
  })
})

describe('code-guard.ts', () => {
  beforeEach(() => { vi.resetModules(); process.env.REDIS_URL = 'redis://example.invalid:6379'; redisMock.pttl.mockReset(); redisMock.eval.mockReset() })

  it('si otro pedido empezó el bloqueo un instante antes, Retry-After es lo que realmente falta', async () => {
    // First check: not locked yet; the script then finds the lock (state 2); 42 s are left on it.
    redisMock.pttl.mockResolvedValueOnce(-2).mockResolvedValueOnce(42_000)
    redisMock.eval.mockResolvedValue([0, 2])
    const { guardCardCode } = await import('../lib/loyalty/code-guard.js')
    const stop = await guardCardCode(request(), 'ABCDEFGH')
    expect(stop).toMatchObject({ status: 429, retryAfterSec: 42 })
  })

  it('el pedido que empieza el bloqueo dice los 10 minutos completos', async () => {
    redisMock.pttl.mockResolvedValue(-2)
    redisMock.eval.mockResolvedValue([21, 1])
    const { guardCardCode } = await import('../lib/loyalty/code-guard.js')
    expect(await guardCardCode(request(), 'ABCDEFGH')).toMatchObject({ status: 429, retryAfterSec: 600 })
  })
})

describe('la landing no carga Zod por PassPreview', () => {
  it('money.ts y loyalty-stamps.ts no importan zod ni el índice del paquete', () => {
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../packages/schemas/src')
    for (const f of ['money.ts', 'loyalty-stamps.ts']) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8')
      expect(src, f).not.toMatch(/from ['"]zod['"]/)
      expect(src, f).not.toMatch(/from ['"]\.\/(index|loyalty-card-types|loyalty-notifications)['"]/)
    }
  })
  it('PassPreview importa solo los subpaths sin Zod del paquete', () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../web/src/app/t/[slug]/admin/loyalty/PassPreview.tsx')
    const imports = [...fs.readFileSync(file, 'utf8').matchAll(/from '(@storehub\/schemas[^']*)'/g)].map((m) => m[1])
    expect(imports.length).toBeGreaterThan(0)
    // Never the whole package (index re-exports every Zod schema); each subpath must be declared and free of Zod.
    const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../packages/schemas')
    const exportsMap = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).exports as Record<string, string>
    for (const spec of imports) {
      expect(spec, 'importa el paquete completo').not.toBe('@storehub/schemas')
      const target = exportsMap[`.${spec.slice('@storehub/schemas'.length)}`]
      expect(target, `${spec} no está en exports`).toBeTruthy()
      const src = fs.readFileSync(path.join(pkgDir, target), 'utf8')
      expect(/from ['"]zod['"]/.test(src), `${spec} importa zod`).toBe(false)
    }
  })
})
