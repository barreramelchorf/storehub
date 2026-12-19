import { describe, it, expect } from 'vitest'
import { mergeStoreModules, STORE_CONTROLLED_MODULES } from '../lib/store-modules.js'

const stored = { pos: true, inventory: true, analytics: true, loyalty: true, loyaltyMultiProgram: false, loyaltyCardTypes: true, multicomanda: false, futureKey: 'x' }

describe('mergeStoreModules (PUT /api/admin/settings)', () => {
  it('a request cannot switch on a plan key sold separately', () => {
    const out = mergeStoreModules({ ...stored, loyaltyCardTypes: false, loyalty: false }, { loyalty: true, loyaltyMultiProgram: true, loyaltyCardTypes: true, pos: true })
    expect(out.loyalty).toBe(false)
    expect(out.loyaltyMultiProgram).toBe(false)
    expect(out.loyaltyCardTypes).toBe(false)
  })
  it('a stale copy does not switch an add-on off (platform enabled it while Configuración was open)', () => {
    const out = mergeStoreModules(stored, { loyaltyCardTypes: false, loyalty: false, pos: true, tipReminder: true })
    expect(out.loyaltyCardTypes).toBe(true)
    expect(out.loyalty).toBe(true)
    expect(out.tipReminder).toBe(true)
  })
  it('an explicit pos:false survives a save that sends pos:true', () => {
    expect(mergeStoreModules({ pos: false, loyalty: true }, { pos: true, inventory: true, analytics: true }).pos).toBe(false)
  })
  it('allow-listed keys are saved, only as booleans', () => {
    const incoming = { multicomanda: true, modifiers: true, requireCashAmount: true, tipReminder: true, cashSessions: true }
    const out = mergeStoreModules(stored, incoming)
    for (const k of STORE_CONTROLLED_MODULES) expect(out[k]).toBe(true)
    expect(mergeStoreModules(stored, { multicomanda: 'yes', modifiers: 1 }).multicomanda).toBe(false)
    expect(mergeStoreModules(stored, { modifiers: 1 }).modifiers).toBeUndefined()
  })
  it('keeps unknown stored keys; does not add unknown incoming keys', () => {
    const out = mergeStoreModules(stored, { evil: true, futureKey: 'y' })
    expect(out.futureKey).toBe('x')
    expect(out).not.toHaveProperty('evil')
  })
  it('missing or malformed input leaves the stored value untouched', () => {
    expect(mergeStoreModules(stored, undefined)).toEqual(stored)
    expect(mergeStoreModules(stored, [true])).toEqual(stored)
    expect(mergeStoreModules(undefined, { tipReminder: true })).toEqual({ tipReminder: true })
  })
})
