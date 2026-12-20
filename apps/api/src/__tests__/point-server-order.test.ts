import { describe, it, expect, vi } from 'vitest'

// The module imports the database client (never used here): a URL that connects to nothing.
vi.hoisted(() => { process.env.DATABASE_URL = 'postgres://nobody:nobody@127.0.0.1:1/none' })
import { pointServerOrderOn, maxTipCents, MAX_TIP_FLOOR_CENTS } from '../lib/point-server-order'
import { PLAN_MODULES, STORE_CONTROLLED_MODULES, mergeStoreModules } from '../lib/store-modules'

// Batch L21 (D-5): the switch is a plan key, OFF unless exactly `true`, and never reachable from Configuración.
describe('pointServerOrderOn', () => {
  it('está apagado por defecto y con cualquier valor que no sea true', () => {
    expect(pointServerOrderOn(undefined)).toBe(false)
    expect(pointServerOrderOn({})).toBe(false)
    expect(pointServerOrderOn({ modules: {} })).toBe(false)
    for (const v of ['true', 1, 'yes', null, {}, [true]]) expect(pointServerOrderOn({ modules: { pointServerOrder: v } })).toBe(false)
  })
  it('se enciende solo con true, y nunca en una tienda sin POS', () => {
    expect(pointServerOrderOn({ modules: { pointServerOrder: true } })).toBe(true)
    expect(pointServerOrderOn({ modules: { pointServerOrder: true, pos: true } })).toBe(true)
    expect(pointServerOrderOn({ modules: { pointServerOrder: true, pos: false } })).toBe(false)
  })
})

describe('el interruptor es de la plataforma, no de la tienda', () => {
  it('es una llave de plan y no una llave que la tienda controla', () => {
    expect(PLAN_MODULES).toContain('pointServerOrder')
    expect(STORE_CONTROLLED_MODULES as readonly string[]).not.toContain('pointServerOrder')
  })
  it('Configuración no puede encenderlo ni apagarlo', () => {
    expect(mergeStoreModules({ pos: true }, { pointServerOrder: true }).pointServerOrder).toBeUndefined()
    expect(mergeStoreModules({ pointServerOrder: true }, { pointServerOrder: false }).pointServerOrder).toBe(true)
    expect(mergeStoreModules({ pointServerOrder: true }, {}).pointServerOrder).toBe(true)
  })
})

describe('maxTipCents', () => {
  it('permite la venta completa o $200, lo que sea más', () => {
    expect(MAX_TIP_FLOOR_CENTS).toBe(20_000)
    expect(maxTipCents(15_000)).toBe(20_000)
    expect(maxTipCents(80_000)).toBe(80_000)
    expect(maxTipCents(0)).toBe(20_000)
  })
})
