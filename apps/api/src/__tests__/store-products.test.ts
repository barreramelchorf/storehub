import { describe, it, expect, vi } from 'vitest'
import { storeProductsOf, defaultRolesFor, POS_NOT_CONTRACTED, POS_NOT_CONTRACTED_CODE } from '@storehub/schemas'
import { requirePosProduct } from '../middleware/pos-enabled.js'

describe('storeProductsOf: absent pos means POS is on', () => {
  it('only an explicit false is a Loyalty-only store', () => {
    expect(storeProductsOf({ modules: { pos: false, loyalty: true } })).toEqual({ pos: false, loyalty: true })
    expect(storeProductsOf({ modules: { loyalty: true } })).toEqual({ pos: true, loyalty: true })
    expect(storeProductsOf({ modules: { pos: true } })).toEqual({ pos: true, loyalty: false })
  })
  it('old or odd configs keep POS on', () => {
    for (const cfg of [null, undefined, {}, { modules: {} }, { modules: { pos: 'false' } }, { modules: { pos: 0 } }, { modules: { pos: null } }]) {
      expect(storeProductsOf(cfg).pos, JSON.stringify(cfg)).toBe(true)
    }
  })
})

describe('defaultRolesFor', () => {
  const names = (pos: boolean) => defaultRolesFor(pos).map((r) => r.name)
  it('POS stores get the original five roles with the original permissions', () => {
    expect(names(true)).toEqual(['administrador', 'gerente', 'cajero', 'almacenista', 'cajero_almacenista'])
    expect(defaultRolesFor(true).find((r) => r.name === 'cajero')!.permissions).toEqual(['sales.create', 'sales.delete', 'sales.discount', 'loyalty.scan'])
    expect(defaultRolesFor(true).find((r) => r.name === 'administrador')!.permissions).toHaveLength(17)
  })
  it('Loyalty-only stores keep the cashier name, with only loyalty.scan, and no sales/inventory/analytics/cash permission anywhere', () => {
    expect(names(false)).toEqual(['administrador', 'gerente', 'cajero'])
    expect(defaultRolesFor(false).find((r) => r.name === 'cajero')!.permissions).toEqual(['loyalty.scan'])
    for (const r of defaultRolesFor(false)) {
      expect(r.permissions.filter((p) => /^(sales|inventory|analytics|cash|documents)\./.test(p)), r.name).toEqual([])
    }
    const admin = defaultRolesFor(false).find((r) => r.name === 'administrador')!.permissions
    expect(admin).toEqual(expect.arrayContaining(['loyalty.scan', 'loyalty.manage', 'users.manage', 'settings.manage']))
  })
})

describe('requirePosProduct', () => {
  const run = async (config: unknown) => {
    const send = vi.fn(); const code = vi.fn(() => ({ send }))
    const out = await requirePosProduct({ tenant: { config } } as any, { code } as any)
    return { code, send, out }
  }
  it('lets POS stores and old stores through', async () => {
    for (const cfg of [{ modules: { pos: true } }, { modules: { loyalty: true } }, {}, null]) expect((await run(cfg)).code).not.toHaveBeenCalled()
  })
  it('answers 403 in Spanish with a stable code for a Loyalty-only store', async () => {
    const r = await run({ modules: { pos: false, loyalty: true } })
    expect(r.code).toHaveBeenCalledWith(403)
    expect(r.send).toHaveBeenCalledWith({ error: POS_NOT_CONTRACTED, code: POS_NOT_CONTRACTED_CODE })
    expect(POS_NOT_CONTRACTED).toMatch(/punto de venta/)
  })
})
