import { describe, it, expect } from 'vitest'
import { localNow, isBirthdayToday, birthdayMonthDaysToday, isSendTime, lastVisitOf, isInactiveDue, birthdayPeriod, isLeapYear } from '../lib/loyalty/scheduled-notices-logic.js'
import { resolveNoticeSendHour, DEFAULT_NOTICE_SEND_HOUR, loyaltyProgramSchema } from '@storehub/schemas'

const TZ = 'America/Mexico_City'

describe('avisos programados: hora local de la tienda', () => {
  it('convierte a la zona de la tienda (CDMX = UTC-6)', () => {
    expect(localNow(new Date('2026-12-04T15:30:00Z'), TZ)).toEqual({ date: '2026-12-04', year: 2026, month: 12, day: 4, hour: 9 })
    // 03:00 UTC del 5 = 21:00 del 4 en CDMX
    expect(localNow(new Date('2026-12-05T03:00:00Z'), TZ).date).toBe('2026-12-04')
  })
  it('manda a partir de la hora configurada', () => {
    expect(isSendTime({ hour: 9 }, 10)).toBe(false)
    expect(isSendTime({ hour: 10 }, 10)).toBe(true)
    expect(isSendTime({ hour: 23 }, 10)).toBe(true)
  })
  it('hora de envío: 10 por defecto, valida 0..23', () => {
    expect(resolveNoticeSendHour({})).toBe(DEFAULT_NOTICE_SEND_HOUR)
    expect(resolveNoticeSendHour({ sendHour: 8 })).toBe(8)
    expect(resolveNoticeSendHour({ sendHour: 25 })).toBe(10)
    expect(resolveNoticeSendHour(null)).toBe(10)
    expect(loyaltyProgramSchema.safeParse({ name: 'P', notifications: { sendHour: 24 } }).success).toBe(false)
    expect(loyaltyProgramSchema.parse({ name: 'P', notifications: { sendHour: 7 } }).notifications.sendHour).toBe(7)
  })
})

describe('avisos programados: cumpleaños', () => {
  const today = { year: 2027, month: 3, day: 16 }
  it('coincide por mes y día, con o sin año real', () => {
    expect(isBirthdayToday('1990-03-16', today)).toBe(true)
    expect(isBirthdayToday('2000-03-16', today)).toBe(true) // año de relleno (migrados)
    expect(isBirthdayToday('1990-03-17', today)).toBe(false)
    expect(isBirthdayToday(null, today)).toBe(false)
  })
  it('29 de febrero: el 28 en años no bisiestos, el 29 en bisiestos', () => {
    expect(isLeapYear(2028)).toBe(true); expect(isLeapYear(2100)).toBe(false); expect(isLeapYear(2000)).toBe(true)
    expect(isBirthdayToday('1996-02-29', { year: 2027, month: 2, day: 28 })).toBe(true)
    expect(isBirthdayToday('1996-02-29', { year: 2028, month: 2, day: 28 })).toBe(false)
    expect(isBirthdayToday('1996-02-29', { year: 2028, month: 2, day: 29 })).toBe(true)
    expect(birthdayMonthDaysToday({ year: 2027, month: 2, day: 28 })).toEqual([{ month: 2, day: 28 }, { month: 2, day: 29 }])
  })
  it('un aviso por año', () => {
    expect(birthdayPeriod(2027)).toBe('2027')
  })
})

describe('avisos programados: última visita', () => {
  const now = new Date('2027-03-16T18:00:00Z')
  it('cuenta desde la última visita, o desde el alta si nunca vino', () => {
    const created = new Date('2027-01-01T00:00:00Z')
    expect(lastVisitOf({ lastScanAt: null, createdAt: created })).toBe(created)
    const scan = new Date('2027-02-10T00:00:00Z')
    expect(lastVisitOf({ lastScanAt: scan, createdAt: created })).toBe(scan)
  })
  it('vence al cumplir N días sin venir', () => {
    expect(isInactiveDue(new Date('2027-02-14T18:00:00Z'), now, 30)).toBe(true)
    expect(isInactiveDue(new Date('2027-02-15T18:00:01Z'), now, 30)).toBe(false)
  })
})
