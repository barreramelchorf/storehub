import { describe, it, expect } from 'vitest'
import { isRedactedDemoCard } from '../lib/loyalty/demo-logic.js'
import { buildObjectPayload, buildObjectPatch } from '../lib/loyalty/google-pass.js'
import { memberBackField } from '../lib/loyalty/apple-pass.js'
import type { PassData } from '../lib/loyalty/pass-data.js'

const base: PassData = {
  cardId: 'c1', memberCode: 'ABCD2345', serialNumber: 's1', authToken: 'tok-1234567890abcdef', programName: 'Tarjeta', businessName: 'Café Demo StoreHub',
  points: 3, rewardThreshold: 5, rewardDescription: 'Café de cortesía', offer: null, customerName: 'Ana Pérez', voided: true,
  branding: {},
} as PassData
const images = { heroUri: null } as never

describe('la última tarjeta de una demo vencida no lleva datos personales', () => {
  it('se detecta solo en tarjetas demo (con demo_expires_at) ya anuladas o bloqueadas', () => {
    const t = new Date()
    expect(isRedactedDemoCard({ status: 'voided', demoExpiresAt: t })).toBe(true)
    expect(isRedactedDemoCard({ status: 'blocked', demoExpiresAt: t })).toBe(true)
    expect(isRedactedDemoCard({ status: 'active', demoExpiresAt: t })).toBe(false)
    // A real card voided by an administrator keeps its data (it is not a demo card).
    expect(isRedactedDemoCard({ status: 'voided', demoExpiresAt: null })).toBe(false)
    expect(isRedactedDemoCard({ status: 'voided' })).toBe(false)
    expect(isRedactedDemoCard(null)).toBe(false)
  })

  it('Google: el PATCH final a EXPIRED borra el nombre y los mensajes (null, porque un PATCH mezcla y omitir no borra)', () => {
    const payload = buildObjectPayload({ ...base, redacted: true, customerName: '' }, 'issuer', 'prog', images)
    expect(payload.state).toBe('EXPIRED')
    expect(payload.accountName).toBeNull()
    expect((payload as { messages?: unknown }).messages).toBeNull()
    const patch = buildObjectPatch(payload) as Record<string, unknown>
    expect(patch.accountName).toBeNull()
    expect(patch.messages).toBeNull()
  })

  it('Google: una tarjeta normal anulada conserva su nombre (solo cambia la demo)', () => {
    const payload = buildObjectPayload(base, 'issuer', 'prog', images)
    expect(payload.state).toBe('EXPIRED')
    expect(payload.accountName).toBe('Ana Pérez')
    expect('messages' in payload).toBe(false)
  })

  it('Apple: sin el campo "Miembro" con el nombre en el pase final de la demo; con él en cualquier otro', () => {
    expect(memberBackField({ customerName: '', redacted: true })).toBeNull()
    expect(memberBackField({ customerName: 'Ana Pérez' })).toEqual({ key: 'member', label: 'Miembro', value: 'Ana Pérez' })
  })
})
