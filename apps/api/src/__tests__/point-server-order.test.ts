import { describe, it, expect, vi, beforeEach } from 'vitest'

// The module imports the database client (never used here): a URL that connects to nothing.
vi.hoisted(() => { process.env.DATABASE_URL = 'postgres://nobody:nobody@127.0.0.1:1/none' })
import { pointServerOrderOn, maxTipCents, MAX_TIP_FLOOR_CENTS } from '../lib/point-server-order'
import { featureFlagOn, clearFeatureFlagCache, FEATURE_FLAG_CACHE_TTL_MS, FEATURE_FLAGS } from '../lib/feature-flags'
import { PLAN_MODULES, STORE_CONTROLLED_MODULES, mergeStoreModules } from '../lib/store-modules'

// Batch L21 (D-5): the flag is internal (feature_flags table), OFF unless its row says so, and not a plan or store key.
const flagRows = vi.hoisted(() => ({ value: [] as any[], fail: false, reads: 0 }))
vi.mock('@storehub/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => { flagRows.reads++; if (flagRows.fail) throw new Error('db down'); return flagRows.value } }) }) }) },
  featureFlags: { enabled: 'enabled', tenantId: 'tenantId', flag: 'flag' },
  pointOrders: {}, sales: {}, saleItems: {}, products: {}, auditLog: {}, loyaltyPrizeProofs: {},
}))

describe('pointServerOrderOn', () => {
  beforeEach(() => { clearFeatureFlagCache(); flagRows.value = []; flagRows.fail = false; flagRows.reads = 0 })

  it('está apagado por defecto: sin fila, y nada de tenants.config lo enciende', async () => {
    expect(await pointServerOrderOn('t1', undefined)).toBe(false)
    expect(await pointServerOrderOn('t2', { modules: { pointServerOrder: true } })).toBe(false)
  })
  it('se enciende con la fila y nunca en una tienda sin POS', async () => {
    flagRows.value = [{ enabled: true }]
    expect(await pointServerOrderOn('t3', {})).toBe(true)
    expect(await pointServerOrderOn('t4', { modules: { pos: true } })).toBe(true)
    expect(await pointServerOrderOn('t5', { modules: { pos: false } })).toBe(false)
  })
})

describe('caché de 5 segundos', () => {
  beforeEach(() => { clearFeatureFlagCache(); flagRows.value = []; flagRows.fail = false; flagRows.reads = 0 })

  it('lee la base una vez dentro de la ventana y otra vez al vencer', async () => {
    flagRows.value = [{ enabled: false }]
    expect(await featureFlagOn('t', 'point_server_order', 1000)).toBe(false)
    flagRows.value = [{ enabled: true }]
    expect(await featureFlagOn('t', 'point_server_order', 1000 + FEATURE_FLAG_CACHE_TTL_MS - 1)).toBe(false) // todavía el valor viejo
    expect(flagRows.reads).toBe(1)
    expect(await featureFlagOn('t', 'point_server_order', 1000 + FEATURE_FLAG_CACHE_TTL_MS)).toBe(true) // cualquier réplica ya lo ve
    expect(flagRows.reads).toBe(2)
  })
  it('cada tienda tiene su propio valor', async () => {
    flagRows.value = [{ enabled: true }]
    expect(await featureFlagOn('a', 'point_server_order')).toBe(true)
    flagRows.value = []
    expect(await featureFlagOn('b', 'point_server_order')).toBe(false)
  })
  it('si la base falla usa el último valor conocido; sin ninguno, falla (no cobra a ciegas)', async () => {
    flagRows.value = [{ enabled: true }]
    expect(await featureFlagOn('t', 'point_server_order', 0)).toBe(true)
    flagRows.fail = true
    expect(await featureFlagOn('t', 'point_server_order', 60_000)).toBe(true)
    await expect(featureFlagOn('other', 'point_server_order', 60_000)).rejects.toThrow('db down')
  })
})

describe('el interruptor ya no es un módulo', () => {
  it('no está entre las llaves del plan ni entre las de la tienda', () => {
    expect(PLAN_MODULES as readonly string[]).not.toContain('pointServerOrder')
    expect(STORE_CONTROLLED_MODULES as readonly string[]).not.toContain('pointServerOrder')
    expect(FEATURE_FLAGS).toContain('point_server_order')
  })
  it('Configuración no puede escribirlo ni conservarlo por el camino de módulos', () => {
    expect(mergeStoreModules({ pos: true }, { pointServerOrder: true }).pointServerOrder).toBeUndefined()
    expect(mergeStoreModules({}, { point_server_order: true }).point_server_order).toBeUndefined()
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
