import { describe, it, expect, vi } from 'vitest'
import { createDemoLoader } from '../lib/loyalty/demo-loader.js'

const tenant = { id: 't1', slug: 'demo-storehub', config: { demo: true, modules: { loyalty: true } } }
const program = { id: 'p1', rewardThreshold: 5 }

function setup(over: Partial<{ tenant: any; programs: any[]; user: string | undefined; ttlMs: number }> = {}) {
  let t = 1_000
  const state = { tenant: 'tenant' in over ? over.tenant : tenant, programs: over.programs ?? [program], user: 'user' in over ? over.user : 'u1' }
  const calls = { tenant: 0, programs: 0, user: 0 }
  const log = { warn: vi.fn() }
  const loader = createDemoLoader({
    slug: () => 'demo-storehub',
    findTenant: async () => { calls.tenant++; return state.tenant },
    findActivePrograms: async () => { calls.programs++; return state.programs },
    findSystemUserId: async () => { calls.user++; return state.user },
    log, ttlMs: over.ttlMs ?? 10_000, now: () => t,
  })
  return { loader, state, calls, log, advance: (ms: number) => { t += ms } }
}

describe('carga de la tienda demo en memoria (5 s a 10 s, no 3 consultas por petición)', () => {
  it('con todo en su lugar devuelve tienda, programa y usuario de sistema', async () => {
    const { loader } = setup()
    expect(await loader.load()).toMatchObject({ tenant: { id: 't1' }, program: { id: 'p1' }, systemUserId: 'u1' })
  })
  it('varias peticiones dentro del tiempo usan la misma respuesta: una sola ronda de consultas', async () => {
    const { loader, calls, advance } = setup()
    await loader.load(); await loader.load(); advance(9_000); await loader.load()
    expect(calls).toEqual({ tenant: 1, programs: 1, user: 1 })
    advance(2_000)
    await loader.load()
    expect(calls).toEqual({ tenant: 2, programs: 2, user: 2 })
  })
  it('peticiones simultáneas comparten la misma consulta', async () => {
    const { loader, calls } = setup()
    await Promise.all(Array.from({ length: 20 }, () => loader.load()))
    expect(calls.tenant).toBe(1)
  })
  it('un error de base de datos no se guarda: la siguiente petición lo intenta otra vez', async () => {
    let fail = true
    const loader = createDemoLoader({
      slug: () => 'demo-storehub', findTenant: async () => { if (fail) throw new Error('db'); return tenant }, findActivePrograms: async () => [program],
      findSystemUserId: async () => 'u1', log: { warn: vi.fn() }, ttlMs: 10_000,
    })
    await expect(loader.load()).rejects.toThrow('db')
    fail = false
    expect(await loader.load()).not.toBeNull()
  })
})

describe('si el seed no se corrió: advertencia clara, una sola vez', () => {
  it('sin tienda demo: null y UNA advertencia aunque lleguen 50 peticiones', async () => {
    const { loader, log, advance } = setup({ tenant: undefined, ttlMs: 1 })
    for (let i = 0; i < 50; i++) { expect(await loader.load()).toBeNull(); advance(5) }
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(log.warn.mock.calls[0][0]).toMatch(/No existe la tienda demo "demo-storehub".*seed-demo-store/)
  })
  it('cada causa distinta avisa una vez: sin marca demo, sin lealtad, sin programa, sin usuario de sistema', async () => {
    for (const [over, re] of [
      [{ tenant: { ...tenant, config: { modules: { loyalty: true } } } }, /no está marcada config\.demo/],
      [{ tenant: { ...tenant, config: { demo: true, modules: {} } } }, /módulo de lealtad/],
      [{ programs: [] }, /exactamente un programa activo/],
      [{ programs: [program, { id: 'p2', rewardThreshold: 3 }] }, /exactamente un programa activo/],
      [{ programs: [{ id: 'p1', rewardThreshold: null }] }, /exactamente un programa activo/],
      [{ user: undefined }, /usuario de sistema/],
    ] as const) {
      const { loader, log, advance } = setup({ ...over, ttlMs: 1 } as never)
      expect(await loader.load()).toBeNull()
      advance(5); await loader.load()
      expect(log.warn).toHaveBeenCalledTimes(1)
      expect(log.warn.mock.calls[0][0]).toMatch(re)
    }
  })
  it('si luego la tienda aparece, la demo se enciende sola al vencer la memoria', async () => {
    const { loader, state, advance } = setup({ tenant: undefined, ttlMs: 1_000 })
    expect(await loader.load()).toBeNull()
    state.tenant = tenant
    advance(1_500)
    expect(await loader.load()).not.toBeNull()
  })
})
