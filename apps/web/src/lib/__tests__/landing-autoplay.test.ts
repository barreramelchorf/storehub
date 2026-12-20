import { describe, it, expect } from 'vitest'
import { itemDurationMs } from '@/components/landing/ShowcaseTabs'
import { CARD_TYPES } from '@/components/landing/CardTypesShowcase'

const item = (n: number, ideal?: number) => ({ key: 'k', title: 't', heading: 'h'.repeat(5), text: 'x'.repeat(n), ideal: ideal ? 'y'.repeat(ideal) : undefined })

describe('itemDurationMs (how long a showcase tab stays before the next one opens)', () => {
  it('is at least 6 s even for a very short text', () => { expect(itemDurationMs(item(10))).toBe(6000) })
  it('grows with the text to be read', () => { expect(itemDurationMs(item(200))).toBeGreaterThan(itemDurationMs(item(150))) })
  it('never passes 9 s', () => { expect(itemDurationMs(item(2000, 500))).toBe(9000) })
  it('every card type stays between 6 and 9 s', () => {
    for (const c of CARD_TYPES) { const ms = itemDurationMs(c); expect(ms).toBeGreaterThanOrEqual(6000); expect(ms).toBeLessThanOrEqual(9000) }
  })
})
