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
  it('cupón: usos en el lugar de los puntos, la oferta y el vencimiento; Google lo vence solo', () => {
    const exp = new Date('2027-01-01T05:59:59.999Z')
    const data = { ...base, cardType: 'coupon', balanceCents: 0, points: 4, offer: null, coupon: { description: '2x1 en cafés', usesLeft: 1, totalUses: 1, expiresAt: exp, state: 'available' } } as any
    const p = buildObjectPayload(data, 'ISS', 'prog', { heroUri: null })
    expect(p.loyaltyPoints).toEqual({ label: 'Usos', balance: { int: 1 } })
    expect(p.textModulesData).toEqual([{ id: 'coupon', header: 'Cupón', body: '2x1 en cafés' }, { id: 'expires', header: 'Vence', body: '31 dic 2026' }])
    expect(p.validTimeInterval).toEqual({ end: { date: '2027-01-01T05:59:59.999Z' } })
    expect(p).not.toHaveProperty('heroImage')
    expect(p.state).toBe('ACTIVE')
    // Without expiry: no interval, no "Vence" line (no placeholder values).
    const open = buildObjectPayload({ ...data, coupon: { ...data.coupon, expiresAt: null } }, 'ISS', 'prog', { heroUri: null })
    expect(open).not.toHaveProperty('validTimeInterval')
    expect(open.textModulesData).toEqual([{ id: 'coupon', header: 'Cupón', body: '2x1 en cafés' }])
    // Used: the builder marks it voided -> expired passes.
    expect(buildObjectPayload({ ...data, voided: true }, 'ISS', 'prog', { heroUri: null }).state).toBe('EXPIRED')
  })
  it('descuento: el % en el lugar de los puntos, condición y vencimiento solo si existen', () => {
    const exp = new Date('2027-07-01T05:59:59.999Z')
    const data = { ...base, cardType: 'discount', balanceCents: 0, points: 5, offer: null, discount: { percentText: '12.5 %', conditions: 'en bebidas', expiresAt: exp } } as any
    const p = buildObjectPayload(data, 'ISS', 'prog', { heroUri: null })
    expect(p.loyaltyPoints).toEqual({ label: 'Descuento', balance: { string: '12.5 %' } })
    expect(p.textModulesData).toEqual([{ id: 'conditions', header: 'Aplica', body: 'en bebidas' }, { id: 'expires', header: 'Vence', body: '30 jun 2027' }])
    expect(p.validTimeInterval).toEqual({ end: { date: '2027-07-01T05:59:59.999Z' } })
    expect(p).not.toHaveProperty('secondaryLoyaltyPoints')
    expect(p).not.toHaveProperty('heroImage')
    const plain = buildObjectPayload({ ...data, discount: { percentText: '10 %', conditions: '', expiresAt: null } }, 'ISS', 'prog', { heroUri: null })
    expect(plain).not.toHaveProperty('textModulesData')
    expect(plain).not.toHaveProperty('validTimeInterval')
  })
  it('saldo con vencimiento: texto "Vence" sin validTimeInterval (la recarga lo renueva)', () => {
    const p = buildObjectPayload({ ...base, cardType: 'gift', balanceCents: 5000, points: 0, offer: null, balanceExpiresAt: new Date('2027-01-01T05:59:59.999Z') } as any, 'ISS', 'prog', { heroUri: null })
    expect(p.textModulesData).toEqual([{ id: 'expires', header: 'Vence', body: 'Tu saldo vence el 31 dic 2026' }])
    expect(p).not.toHaveProperty('validTimeInterval')
    expect(p.state).toBe('ACTIVE')
  })
  it('regalo con centavos y tarjeta anulada', () => {
    const p = buildObjectPayload({ ...base, cardType: 'gift', balanceCents: 5, points: 0, offer: null, voided: true } as any, 'ISS', 'prog', { heroUri: null })
    expect(p.loyaltyPoints.balance).toEqual({ string: '$0.05' })
    expect(p.state).toBe('EXPIRED')
  })
})
