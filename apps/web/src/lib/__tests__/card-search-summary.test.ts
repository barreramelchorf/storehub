import { describe, it, expect } from 'vitest'
import { cardSummary, balanceHidden, BALANCE_HIDDEN, type CardSearchResult } from '@/app/t/[slug]/admin/loyalty/CardSearch'

const card = (cardType: string, balanceCents: number | null): CardSearchResult => ({
  id: 'x', customerName: 'Ana', phoneLast4: '1234', status: 'active', points: 2, balanceCents, usesLeft: null, expiresAt: null,
  program: { id: 'p', name: 'P', cardType, active: true }, delivery: null,
})

describe('resumen de la tarjeta en la búsqueda', () => {
  it('regalo y cashback sin saldo (cajero): "Saldo: se ve al escanear el QR" y sin botón de ver saldo', () => {
    for (const t of ['gift', 'cashback']) {
      expect(cardSummary(card(t, null))).toBe(BALANCE_HIDDEN)
      expect(balanceHidden(card(t, null))).toBe(true)
    }
    expect(BALANCE_HIDDEN).toBe('Saldo: se ve al escanear el QR')
  })
  it('admin/gerente: el saldo real y el botón se queda', () => {
    expect(cardSummary(card('gift', 5000))).toMatch(/^Saldo \$50\.00$/)
    expect(balanceHidden(card('gift', 5000))).toBe(false)
    expect(balanceHidden(card('gift', 0))).toBe(false)
  })
  it('sellos no cambia', () => {
    expect(cardSummary(card('stamps', 0))).toBe('2 pts')
    expect(balanceHidden(card('stamps', 0))).toBe(false)
  })
})
