import { beforeEach, describe, expect, it, vi } from 'vitest'

// The SQL itself (tenant filter) is proven against a real database in e2e/cross-store-refs.e2e.test.ts. Here: the input
// handling around it. Malformed values never reach the database (no 22P02 → no 500), and one foreign id in a list
// rejects the whole list. The fake database returns only the rows "of the tenant", like the real WHERE does.

const state = vi.hoisted(() => ({ owned: new Set<string>(), queries: 0, lastTenant: '' as unknown }))

vi.mock('drizzle-orm', async (orig) => {
  const real = await orig<typeof import('drizzle-orm')>()
  return {
    ...real,
    eq: (_col: unknown, value: unknown) => ({ eq: value }),
    inArray: (_col: unknown, values: string[]) => ({ in: values }),
    and: (...c: any[]) => c,
  }
})

vi.mock('@storehub/db', () => {
  const table = { id: 'id', tenantId: 'tenantId' }
  return {
    products: table, categories: table, roles: table, modifierGroups: table, campaigns: table, users: table,
    db: {
      select: () => ({
        from: () => ({
          where: async ([tenant, ids]: any[]) => {
            state.queries += 1
            state.lastTenant = tenant.eq
            return (ids.in as string[]).filter((id) => state.owned.has(id)).map((id) => ({ id }))
          },
        }),
      }),
    },
  }
})

import { allOwned, owns, ownedIds, isUuid } from '../lib/owned-ids.js'

const MINE = '11111111-1111-4111-8111-111111111111'
const MINE2 = '22222222-2222-4222-8222-222222222222'
const FOREIGN = '33333333-3333-4333-8333-333333333333'

describe('owned-ids', () => {
  beforeEach(() => {
    state.owned = new Set([MINE, MINE2])
    state.queries = 0
  })

  it('isUuid acepta solo UUID', () => {
    expect(isUuid(MINE)).toBe(true)
    for (const v of ['x', '', null, undefined, 1, {}, `${MINE}'`, ' ' + MINE]) expect(isUuid(v)).toBe(false)
  })

  it('owns: propio sí, ajeno o mal escrito no; lo mal escrito no consulta la base', async () => {
    expect(await owns('roles', MINE, 't1')).toBe(true)
    expect(state.lastTenant).toBe('t1')
    expect(await owns('roles', FOREIGN, 't1')).toBe(false)
    state.queries = 0
    for (const v of ['x', null, undefined, 42, ['a']]) expect(await owns('roles', v, 't1')).toBe(false)
    expect(state.queries).toBe(0)
  })

  it('allOwned: un solo id ajeno o inválido rechaza toda la lista', async () => {
    expect(await allOwned('products', [MINE, MINE2], 't1')).toBe(true)
    expect(await allOwned('products', [MINE, FOREIGN], 't1')).toBe(false)
    expect(await allOwned('products', [MINE, 'x'], 't1')).toBe(false)
    expect(await allOwned('products', [MINE, MINE], 't1')).toBe(true) // duplicates are fine
    expect(await allOwned('products', [MINE.toUpperCase()], 't1')).toBe(true)
  })

  it('allOwned: lista vacía es válida sin consultar; algo que no es lista no lo es', async () => {
    expect(await allOwned('categories', [], 't1')).toBe(true)
    expect(state.queries).toBe(0)
    for (const v of [undefined, null, 'x', MINE, { 0: MINE }]) expect(await allOwned('categories', v, 't1')).toBe(false)
    expect(state.queries).toBe(0)
  })

  it('ownedIds devuelve solo el subconjunto propio', async () => {
    expect([...(await ownedIds('modifierGroups', [MINE, FOREIGN, 'x'], 't1'))]).toEqual([MINE])
  })
})
