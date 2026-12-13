import { describe, it, expect } from 'vitest'
import { parsePesosToCents, checkMovement, CASH_MOVEMENT_CATEGORIES, CASH_MOVEMENT_CATEGORY_LABELS } from '@storehub/schemas/cash-movements'
import { formatMoney } from '@storehub/schemas/money'

// What the POS form does with what the cashier types (the same functions the API validates with).
describe('formulario de entrada / salida de efectivo (POS)', () => {
  it('convierte pesos a centavos sin errores de flotantes y se ve igual en pantalla', () => {
    for (const [text, cents, shown] of [['150', 15000, '$150.00'], ['150.5', 15050, '$150.50'], ['19.99', 1999, '$19.99'], ['1,250.50', 125050, '$1,250.50']] as const) {
      const r = parsePesosToCents(text)
      expect(r).toEqual({ ok: true, cents })
      expect(formatMoney(cents)).toBe(shown)
    }
  })
  it('no deja enviar 0, negativos, más de 2 decimales, vacío ni más de $100,000', () => {
    for (const t of ['', '0', '-1', '12.345', '100000.01', 'doce']) expect(parsePesosToCents(t).ok, t).toBe(false)
  })
  it('todas las categorías tienen nombre en español', () => {
    for (const c of [...CASH_MOVEMENT_CATEGORIES.out, ...CASH_MOVEMENT_CATEGORIES.in]) expect(CASH_MOVEMENT_CATEGORY_LABELS[c]).toBeTruthy()
    expect(CASH_MOVEMENT_CATEGORIES.out.map(c => CASH_MOVEMENT_CATEGORY_LABELS[c])).toEqual(['Insumos', 'Pago a personal', 'Servicios', 'Retiro de efectivo', 'Otro'])
    expect(CASH_MOVEMENT_CATEGORIES.in.map(c => CASH_MOVEMENT_CATEGORY_LABELS[c])).toEqual(['Fondo adicional', 'Otro'])
  })
  it('el botón se habilita solo con todo válido', () => {
    expect(checkMovement({ direction: 'out', category: 'supplies', amountCents: 15000, reason: 'Hielo' }).ok).toBe(true)
    expect(checkMovement({ direction: 'out', category: 'supplies', amountCents: 15000, reason: '' }).ok).toBe(false)
  })
})
