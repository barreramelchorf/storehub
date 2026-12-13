import { describe, it, expect, vi, beforeEach } from 'vitest'

const redisMock = { pttl: vi.fn(), eval: vi.fn(), on: vi.fn(), quit: vi.fn() }
vi.mock('ioredis', () => ({ Redis: vi.fn(() => redisMock) }))
const values = vi.fn(() => ({ catch: () => Promise.resolve() }))
vi.mock('@storehub/db', () => ({ db: { insert: () => ({ values }) }, auditLog: {} }))

const request = () => ({ tenant: { id: 't1' }, user: { id: 'u1' }, log: { warn: vi.fn(), error: vi.fn() } }) as any

describe('search-guard', () => {
  beforeEach(() => { vi.resetModules(); process.env.REDIS_URL = 'redis://example.invalid:6379'; redisMock.pttl.mockReset(); redisMock.eval.mockReset(); values.mockClear() })

  it('por debajo del límite no bloquea y manda los ids de las tarjetas, no el texto buscado', async () => {
    redisMock.eval.mockResolvedValue([5, 0])
    const { recordSeenCards } = await import('../lib/loyalty/search-guard.js')
    expect(await recordSeenCards(request(), ['c1', 'c2'])).toBeNull()
    const args = redisMock.eval.mock.calls[0]
    expect(args.slice(-2)).toEqual(['c1', 'c2'])
    expect(args[2]).toBe('loyalty:search-seen:t1:u1')
  })
  it('el pedido que cruza el límite: 429 con 10 min y una fila de auditoría sin texto buscado', async () => {
    redisMock.eval.mockResolvedValue([301, 1])
    const { recordSeenCards, SEARCH_LOCK_MESSAGE } = await import('../lib/loyalty/search-guard.js')
    const stop = await recordSeenCards(request(), ['c1'])
    expect(stop).toMatchObject({ status: 429, retryAfterSec: 600, body: { error: SEARCH_LOCK_MESSAGE } })
    expect(values).toHaveBeenCalledTimes(1)
    expect(JSON.stringify((values.mock.calls[0] as any)[0])).toMatch(/loyalty_search_lockout/)
  })
  it('si otro pedido ya inició el bloqueo: 429 con lo que falta y sin segunda fila de auditoría', async () => {
    redisMock.eval.mockResolvedValue([0, 2]); redisMock.pttl.mockResolvedValue(42_000)
    const { recordSeenCards } = await import('../lib/loyalty/search-guard.js')
    expect(await recordSeenCards(request(), ['c1'])).toMatchObject({ status: 429, retryAfterSec: 42 })
    expect(values).not.toHaveBeenCalled()
  })
  it('bloqueado antes de buscar: checkSearchLock responde 429', async () => {
    redisMock.pttl.mockResolvedValue(90_000)
    const { checkSearchLock } = await import('../lib/loyalty/search-guard.js')
    expect(await checkSearchLock(request())).toMatchObject({ status: 429, retryAfterSec: 90 })
  })
  it('Redis caído: se omite el límite (fail open) y la búsqueda sigue', async () => {
    redisMock.eval.mockRejectedValue(new Error('down')); redisMock.pttl.mockRejectedValue(new Error('down'))
    const { recordSeenCards, checkSearchLock } = await import('../lib/loyalty/search-guard.js')
    expect(await recordSeenCards(request(), ['c1'])).toBeNull()
    expect(await checkSearchLock(request())).toBeNull()
  })
  it('sin REDIS_URL: se omite', async () => {
    delete process.env.REDIS_URL
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { recordSeenCards, checkSearchLock } = await import('../lib/loyalty/search-guard.js')
    expect(await recordSeenCards(request(), ['c1'])).toBeNull()
    expect(await checkSearchLock(request())).toBeNull()
  })
  it('sin resultados no cuenta nada', async () => {
    const { recordSeenCards } = await import('../lib/loyalty/search-guard.js')
    expect(await recordSeenCards(request(), [])).toBeNull()
    expect(redisMock.eval).not.toHaveBeenCalled()
  })
})
