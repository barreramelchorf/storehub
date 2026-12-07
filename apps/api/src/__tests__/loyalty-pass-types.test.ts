import { describe, it, expect, vi } from 'vitest'

vi.mock('../lib/loyalty/wallet-assets.js', () => ({ googleFallbackLogoUrl: async () => 'https://x/logo.png', googleHeroUrl: async () => null }))
const { buildObjectPayload, resolveObjectImages } = await import('../lib/loyalty/google-pass.js')

const base = {
  cardId: 'c1', memberCode: 'ABCD2345', serialNumber: 's', authToken: 't', programName: 'P', businessName: 'B', customerName: 'Ana',
  branding: {}, notices: { earn: 'e', prize: 'p', redeem: 'r' },
}

describe('pase de Google: tarjetas de sellos (sin cambios) y de regalo', () => {
  // Golden values: the output of the code BEFORE card types existed (compared against origin/main over 256 inputs on
  // 2026-12-06). A stamps pass already installed on a phone must not change.
  it('sellos: igual que antes de los tipos', () => {
    const p = buildObjectPayload({ ...base, cardType: 'stamps', balanceCents: 0, points: 3, rewardThreshold: 10, rewardDescription: 'Café', offer: null } as any, 'ISS', 'prog', { heroUri: 'https://h/1.png' })
    expect(p).toEqual({
      id: 'ISS.card_c1', classId: 'ISS.program_prog', state: 'ACTIVE', accountName: 'Ana', accountId: 'ABCD2345',
      loyaltyPoints: { label: 'Sellos', balance: { string: '3 de 10' } },
      secondaryLoyaltyPoints: { label: 'Premios', balance: { int: 0 } },
      barcode: { type: 'QR_CODE', value: 'ABCD2345', alternateText: 'ABCD2345' },
      heroImage: { sourceUri: { uri: 'https://h/1.png' }, contentDescription: { defaultValue: { language: 'es', value: '3 de 10 sellos' } } },
      textModulesData: [{ id: 'reward', header: 'Premio', body: 'Café (10 sellos)' }],
    })
  })
  it('regalo: saldo en el lugar de los puntos, sin premios ni imagen de sellos', async () => {
    const data = { ...base, cardType: 'gift', balanceCents: 125000, points: 7, rewardThreshold: 10, rewardDescription: 'Café', offer: null } as any
    // Even if a stamp reached the card by another path (points 7), the pass shows only the balance.
    expect(await resolveObjectImages(data)).toEqual({ heroUri: null })
    const p = buildObjectPayload(data, 'ISS', 'prog', { heroUri: null })
    expect(p.loyaltyPoints).toEqual({ label: 'Saldo', balance: { string: '$1,250' } })
    expect(p).not.toHaveProperty('secondaryLoyaltyPoints')
    expect(p).not.toHaveProperty('heroImage')
    expect(p).not.toHaveProperty('textModulesData')
    expect(p.barcode.value).toBe('ABCD2345')
  })
  it('cashback: saldo y la regla impresa en la tarjeta', () => {
    const p = buildObjectPayload({ ...base, cardType: 'cashback', balanceCents: 4500, points: 0, offer: null, cashbackPercentBp: 250 } as any, 'ISS', 'prog', { heroUri: null })
    expect(p.loyaltyPoints).toEqual({ label: 'Saldo', balance: { string: '$45' } })
    expect(p.textModulesData).toEqual([{ id: 'cashback', header: 'Cashback', body: 'Ganas 2.5 % de tus compras en saldo para usar aquí.' }])
    expect(p).not.toHaveProperty('secondaryLoyaltyPoints')
    // A gift card has no such line.
    const g = buildObjectPayload({ ...base, cardType: 'gift', balanceCents: 4500, points: 0, offer: null } as any, 'ISS', 'prog', { heroUri: null })
    expect(g).not.toHaveProperty('textModulesData')
  })
  it('regalo con centavos y tarjeta anulada', () => {
    const p = buildObjectPayload({ ...base, cardType: 'gift', balanceCents: 5, points: 0, offer: null, voided: true } as any, 'ISS', 'prog', { heroUri: null })
    expect(p.loyaltyPoints.balance).toEqual({ string: '$0.05' })
    expect(p.state).toBe('EXPIRED')
  })
})
