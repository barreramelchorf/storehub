import { describe, it, expect } from 'vitest'
import { HANDOFF_TTL_MS, handoffStatus, handoffBlockedReason } from '../lib/loyalty/card-handoff.js'

const now = new Date('2026-12-04T12:00:00Z')

describe('Entregar tarjeta (enlace del mostrador)', () => {
  it('caduca a los 10 minutos', () => {
    expect(HANDOFF_TTL_MS).toBe(10 * 60 * 1000)
  })
  it('estado: pendiente, usado o caducado', () => {
    expect(handoffStatus({ usedAt: null, expiresAt: new Date(now.getTime() + 60_000) }, now)).toBe('pending')
    expect(handoffStatus({ usedAt: new Date(now.getTime() - 1000), expiresAt: new Date(now.getTime() + 60_000) }, now)).toBe('used')
    expect(handoffStatus({ usedAt: null, expiresAt: now }, now)).toBe('expired')
    // usado gana aunque ya haya pasado la hora (el cliente sí la tomó)
    expect(handoffStatus({ usedAt: new Date(now.getTime() - 5000), expiresAt: new Date(now.getTime() - 1000) }, now)).toBe('used')
  })
  it('no se entrega a clientes bloqueados ni tarjetas anuladas', () => {
    expect(handoffBlockedReason({ status: 'active' })).toBeNull()
    expect(handoffBlockedReason({ status: 'blocked' })).toMatch(/bloqueado/)
    expect(handoffBlockedReason({ status: 'voided' })).toMatch(/anulada/)
    // Coupons and discounts that can no longer be used are not delivered again (their pass is voided/expired on the phone).
    const past = new Date(Date.now() - 86_400_000), future = new Date(Date.now() + 86_400_000)
    expect(handoffBlockedReason({ status: 'active', usesLeft: 0, expiresAt: null }, 'coupon')).toMatch(/ya se usó/)
    expect(handoffBlockedReason({ status: 'active', usesLeft: 1, expiresAt: past }, 'coupon')).toMatch(/venció/)
    expect(handoffBlockedReason({ status: 'active', usesLeft: 1, expiresAt: future }, 'coupon')).toBeNull()
    expect(handoffBlockedReason({ status: 'active', expiresAt: past }, 'discount')).toMatch(/descuento venció/)
    expect(handoffBlockedReason({ status: 'active', expiresAt: null }, 'discount')).toBeNull()
    // Gift and cashback stay deliverable with $0 or an expired balance (a top-up or new cashback renews the card).
    expect(handoffBlockedReason({ status: 'active', expiresAt: past }, 'gift')).toBeNull()
    expect(handoffBlockedReason({ status: 'active', expiresAt: past }, 'cashback')).toBeNull()
    // Stamp cards: only blocked/voided matter, as before.
    expect(handoffBlockedReason({ status: 'active', usesLeft: 0, expiresAt: past }, 'stamps')).toBeNull()
  })
})
