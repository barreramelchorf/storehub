import { describe, it, expect } from 'vitest'
import { rewardPlan, lineKey } from '../pos-rewards'

const latte = { productId: 'latte', price: 85, quantity: 2, modifiers: [{ id: 'shot', price: 15, quantity: 1 }] } // 70 + shot
const galleta = { productId: 'galleta', price: 40, quantity: 1 }

describe('premio de lealtad en el carrito (igual que el servidor)', () => {
  it('la unidad gratis vale el precio de catálogo; los modificadores se cobran', () => {
    const p = rewardPlan([latte, galleta], [{ cardId: 'a', rewardLineKey: lineKey(latte) }])
    expect(p.rewardDiscount).toBe(70)
    expect(p.rewardUnits).toEqual([1, 0])
    expect(p.campaignCart).toEqual([{ ...latte, quantity: 1 }, galleta])
  })
  it('una línea no da más unidades gratis de las que tiene', () => {
    const p = rewardPlan([galleta], [{ cardId: 'a', rewardLineKey: lineKey(galleta) }, { cardId: 'b', rewardLineKey: lineKey(galleta) }])
    expect(p.rewardUnits).toEqual([1])
    expect(p.rewardIndex.has('b')).toBe(false) // b falls back to a stamp card
  })
  it('solo las tarjetas que suman sello necesitan un producto pagado', () => {
    const one = rewardPlan([galleta], [{ cardId: 'a', rewardLineKey: lineKey(galleta) }, { cardId: 'b' }])
    expect(one).toMatchObject({ paidUnits: 0, stampingCards: 1, tooManyCards: true })
    const two = rewardPlan([{ ...galleta, quantity: 2 }], [{ cardId: 'a', rewardLineKey: lineKey(galleta) }, { cardId: 'b' }])
    expect(two).toMatchObject({ paidUnits: 1, stampingCards: 1, tooManyCards: false, rewardDiscount: 40 })
  })
  it('si la línea del premio ya no está, no hay descuento', () => {
    expect(rewardPlan([galleta], [{ cardId: 'a', rewardLineKey: 'otro|' }]).rewardDiscount).toBe(0)
  })
})
