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
    expect(handoffBlockedReason('active')).toBeNull()
    expect(handoffBlockedReason('blocked')).toMatch(/bloqueado/)
    expect(handoffBlockedReason('voided')).toMatch(/anulada/)
  })
})
