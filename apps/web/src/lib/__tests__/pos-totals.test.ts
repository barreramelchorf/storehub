import { describe, expect, it } from 'vitest'
import { computePosTotal } from '../pos-totals'

// Guards the charge consistency rule: every payment path (cash, Point, Point
// with the tip reminder, with campaigns) must charge and register the same
// total. The tip reminder once forgot the campaign discount and overcharged.
describe('computePosTotal (total compartido del POS)', () => {
  it('resta descuento manual y ofertas, y suma la propina', () => {
    expect(computePosTotal(100, 10, 20, 15)).toBe(85)
  })

  it('incluye el descuento de campaña también cuando hay propina (caso del recordatorio)', () => {
    // Subtotal $100, campaña -$20, propina $10 → la terminal debe cobrar $90, no $110
    expect(computePosTotal(100, 0, 20, 10)).toBe(90)
  })

  it('sin descuentos ni propina devuelve el subtotal', () => {
    expect(computePosTotal(100, 0, 0, 0)).toBe(100)
  })

  it('redondea a centavos', () => {
    expect(computePosTotal(33.33, 0, 3.333, 1.005)).toBe(31)
    expect(computePosTotal(19.99, 0, 0, 2.01)).toBe(22)
  })
})
