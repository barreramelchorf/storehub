import { describe, it, expect } from 'vitest'
import {
  zonedWallClockToUtc, wallClockOf, scheduleProblem, campaignsTooClose, campaignTooLate, campaignChangeable,
  loyaltyCampaignSchema, loyaltyCampaignUpdateSchema,
} from '@storehub/schemas'

const MX = 'America/Mexico_City'
const NOW = new Date('2026-12-10T18:00:00Z') // 12:00 in Mexico City

describe('campañas programadas: hora de la tienda ↔ UTC', () => {
  it('18:30 en CDMX es 00:30 UTC del día siguiente', () => {
    expect(zonedWallClockToUtc('2026-12-12', '18:30', MX)?.toISOString()).toBe('2026-12-13T00:30:00.000Z')
  })
  it('ida y vuelta con la zona', () => {
    const d = zonedWallClockToUtc('2027-01-05', '09:05', MX)!
    expect(wallClockOf(d, MX)).toMatchObject({ date: '2027-01-05', time: '09:05', hour: 9, minute: 5 })
  })
  it('la misma hora de pared da instantes distintos en otra zona', () => {
    expect(zonedWallClockToUtc('2026-12-12', '10:00', 'America/Tijuana')?.toISOString()).toBe('2026-12-12T18:00:00.000Z')
    expect(zonedWallClockToUtc('2026-12-12', '10:00', 'America/Cancun')?.toISOString()).toBe('2026-12-12T15:00:00.000Z')
  })
  it('zona con horario de verano: usa el desfase de esa fecha, no uno fijo', () => {
    expect(zonedWallClockToUtc('2027-01-15', '12:00', 'America/New_York')?.toISOString()).toBe('2027-01-15T17:00:00.000Z')
    expect(zonedWallClockToUtc('2027-07-15', '12:00', 'America/New_York')?.toISOString()).toBe('2027-07-15T16:00:00.000Z')
  })
  it('la hora que no existe al adelantar el reloj es inválida; la que se repite toma la primera', () => {
    expect(zonedWallClockToUtc('2027-03-14', '02:30', 'America/New_York')).toBeNull()
    expect(zonedWallClockToUtc('2027-11-07', '01:30', 'America/New_York')?.toISOString()).toBe('2027-11-07T05:30:00.000Z')
  })
  it('texto inválido', () => {
    expect(zonedWallClockToUtc('2026-02-30', '10:00', MX)).toBeNull()
    expect(zonedWallClockToUtc('2026-12-12', '25:00', MX)).toBeNull()
    expect(zonedWallClockToUtc('12/12/2026', '10:00', MX)).toBeNull()
    expect(zonedWallClockToUtc('2026-12-12', '10:60', MX)).toBeNull()
  })
})

describe('campañas programadas: reglas de fecha', () => {
  const at = (t: string, d = '2026-12-12') => zonedWallClockToUtc(d, t, MX)!
  it('acepta una hora normal', () => { expect(scheduleProblem(at('18:30'), NOW)).toBeNull() })
  it('rechaza el pasado y lo demasiado cercano (menos de 5 minutos)', () => {
    expect(scheduleProblem(new Date('2026-12-10T17:00:00Z'), NOW)?.code).toBe('too_soon')
    expect(scheduleProblem(new Date(NOW.getTime() + 4 * 60_000), NOW)?.code).toBe('too_soon')
    expect(scheduleProblem(new Date(NOW.getTime() + 5 * 60_000), NOW)).toBeNull()
  })
  it('máximo 90 días hacia adelante', () => {
    expect(scheduleProblem(at('12:00', '2027-03-09'), NOW)).toBeNull()
    expect(scheduleProblem(at('12:00', '2027-03-12'), NOW)?.code).toBe('too_far')
  })
  it('acepta cualquier hora del día, también de madrugada', () => {
    for (const t of ['00:00', '03:00', '07:59', '22:00', '23:59']) expect(scheduleProblem(at(t), NOW)).toBeNull()
  })
  it('la vigencia no puede terminar antes del envío', () => {
    expect(scheduleProblem(at('18:30'), NOW, at('18:30'))?.code).toBe('expires_before')
    expect(scheduleProblem(at('18:30'), NOW, at('19:00'))).toBeNull()
  })
  it('fecha inválida', () => { expect(scheduleProblem(new Date('x'), NOW)?.code).toBe('invalid') })
})

describe('campañas programadas: separación, retraso y estado', () => {
  it('menos de una hora entre dos ofertas del mismo programa choca', () => {
    const a = new Date('2026-12-12T20:00:00Z')
    expect(campaignsTooClose(a, new Date('2026-12-12T20:59:00Z'))).toBe(true)
    expect(campaignsTooClose(a, new Date('2026-12-12T19:01:00Z'))).toBe(true)
    expect(campaignsTooClose(a, new Date('2026-12-12T21:00:00Z'))).toBe(false)
  })
  it('hasta 2 horas tarde todavía se envía; después no', () => {
    const s = new Date('2026-12-12T20:00:00Z')
    expect(campaignTooLate(s, new Date('2026-12-12T22:00:00Z'))).toBe(false)
    expect(campaignTooLate(s, new Date('2026-12-12T22:00:01Z'))).toBe(true)
  })
  it('solo una campaña programada se puede editar o cancelar', () => {
    expect(campaignChangeable('scheduled')).toBe(true)
    for (const st of ['pending', 'sending', 'sent', 'failed', 'cancelled']) expect(campaignChangeable(st)).toBe(false)
  })
})

describe('campañas programadas: cuerpos de la API', () => {
  it('el envío inmediato sigue igual (sin scheduledAt)', () => {
    expect(loyaltyCampaignSchema.safeParse({ message: 'Hola' }).success).toBe(true)
  })
  it('scheduledAt debe ser una fecha ISO', () => {
    expect(loyaltyCampaignSchema.safeParse({ message: 'Hola', scheduledAt: '2026-12-12T20:00:00Z' }).success).toBe(true)
    expect(loyaltyCampaignSchema.safeParse({ message: 'Hola', scheduledAt: 'mañana' }).success).toBe(false)
  })
  it('editar exige al menos un cambio', () => {
    expect(loyaltyCampaignUpdateSchema.safeParse({}).success).toBe(false)
    expect(loyaltyCampaignUpdateSchema.safeParse({ message: '' }).success).toBe(false)
    expect(loyaltyCampaignUpdateSchema.safeParse({ expiresAt: null }).success).toBe(true)
  })
})
