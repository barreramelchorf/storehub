import { describe, it, expect } from 'vitest'
import {
  loyaltyAddonsOf, programCreationProblem, programTakesNew, cardTypeAllowed, CARD_TYPES, CARD_TYPES_ADDON_REQUIRED, MULTI_PROGRAM_REQUIRED,
} from '@storehub/schemas'

// D14: two add-ons on top of loyalty. Multi-program = more than one program of the SAME type; card types = the types
// other than stamps.
const cfg = (modules: Record<string, unknown>) => ({ modules })
const none = loyaltyAddonsOf(cfg({ loyalty: true }))
const multi = loyaltyAddonsOf(cfg({ loyalty: true, loyaltyMultiProgram: true }))
const types = loyaltyAddonsOf(cfg({ loyalty: true, loyaltyCardTypes: true }))
const both = loyaltyAddonsOf(cfg({ loyalty: true, loyaltyMultiProgram: true, loyaltyCardTypes: true }))
const others = CARD_TYPES.filter((t) => t !== 'stamps')

describe('loyaltyAddonsOf', () => {
  it('both add-ons depend on loyalty; missing config means none', () => {
    expect(loyaltyAddonsOf(cfg({ loyalty: false, loyaltyMultiProgram: true, loyaltyCardTypes: true }))).toEqual({ multiProgram: false, cardTypes: false })
    expect(loyaltyAddonsOf(null)).toEqual({ multiProgram: false, cardTypes: false })
    expect(loyaltyAddonsOf({})).toEqual({ multiProgram: false, cardTypes: false })
    expect(both).toEqual({ multiProgram: true, cardTypes: true })
  })
  it('only a real true turns them on', () => {
    expect(loyaltyAddonsOf(cfg({ loyalty: true, loyaltyCardTypes: 'true' })).cardTypes).toBe(false)
  })
})

describe('programCreationProblem', () => {
  it('neither: one stamps program, no other types', () => {
    expect(programCreationProblem('stamps', none, 0)).toBeNull()
    expect(programCreationProblem('stamps', none, 1)).toBe(MULTI_PROGRAM_REQUIRED)
    for (const t of others) expect(programCreationProblem(t, none, 0)).toBe(CARD_TYPES_ADDON_REQUIRED)
  })
  it('multi only: several stamps programs, still no other types', () => {
    expect(programCreationProblem('stamps', multi, 5)).toBeNull()
    for (const t of others) expect(programCreationProblem(t, multi, 0)).toBe(CARD_TYPES_ADDON_REQUIRED)
  })
  it('types only: one of each type', () => {
    for (const t of CARD_TYPES) {
      expect(programCreationProblem(t, types, 0)).toBeNull()
      expect(programCreationProblem(t, types, 1)).toBe(MULTI_PROGRAM_REQUIRED)
    }
  })
  it('both: any number of any type', () => {
    for (const t of CARD_TYPES) expect(programCreationProblem(t, both, 7)).toBeNull()
  })
  it('an unknown or missing type is stamps (old rows)', () => {
    expect(programCreationProblem(null, none, 0)).toBeNull()
    expect(cardTypeAllowed('nope', none)).toBe(true)
  })
})

describe('programTakesNew (D11 + D14)', () => {
  it('needs the program active and its type allowed', () => {
    expect(programTakesNew({ active: true, cardType: 'gift' }, types)).toBe(true)
    expect(programTakesNew({ active: false, cardType: 'gift' }, types)).toBe(false)
    expect(programTakesNew({ active: true, cardType: 'cashback' }, none)).toBe(false)
    expect(programTakesNew({ active: true, cardType: 'stamps' }, none)).toBe(true)
  })
})
