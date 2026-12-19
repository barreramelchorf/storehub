import { describe, it, expect } from 'vitest'
import { localNow, isBirthdayToday, birthdayMonthDaysToday, isSendTime, lastVisitOf, localDateOf, isInactiveDue, birthdayPeriod, isLeapYear } from '../lib/loyalty/scheduled-notices-logic.js'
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

describe('avisos programados: última visita (días de calendario en la hora de la tienda)', () => {
  const day = (iso: string, days = 7) => (today: string) => isInactiveDue(new Date(iso), today, days, TZ)
  it('cuenta desde la última visita, o desde el alta si nunca vino', () => {
    const created = new Date('2027-01-01T00:00:00Z')
    expect(lastVisitOf({ lastScanAt: null, createdAt: created })).toBe(created)
    const scan = new Date('2027-02-10T00:00:00Z')
    expect(lastVisitOf({ lastScanAt: scan, createdAt: created })).toBe(scan)
  })
  it('no depende de la hora de la visita: 09:00 y 21:00 locales vencen el mismo día', () => {
    // 2027-03-01 09:00 y 21:00 en CDMX (UTC-6, sin horario de verano en 2027)
    for (const iso of ['2027-03-01T15:00:00Z', '2027-03-02T03:00:00Z']) {
      expect(day(iso)('2027-03-07')).toBe(false)
      expect(day(iso)('2027-03-08')).toBe(true)
    }
  })
  it('UTC contra hora local: una visita a las 21:00 locales cuenta como ese día, no como el siguiente', () => {
    // 2027-03-02T03:00Z es el 2 en UTC pero el 1 en la tienda
    expect(localDateOf(new Date('2027-03-02T03:00:00Z'), TZ)).toBe('2027-03-01')
    expect(day('2027-03-02T03:00:00Z')('2027-03-08')).toBe(true)
  })
  it('23:59 y 00:01 locales caen en días distintos', () => {
    const late = '2027-03-02T05:59:00Z' // 23:59 del 1
    const early = '2027-03-02T06:01:00Z' // 00:01 del 2
    expect(day(late)('2027-03-08')).toBe(true)
    expect(day(early)('2027-03-08')).toBe(false)
    expect(day(early)('2027-03-09')).toBe(true)
  })
  it('cruza fin de mes, fin de año y febrero bisiesto', () => {
    expect(day('2027-12-28T18:00:00Z')('2028-01-03')).toBe(false)
    expect(day('2027-12-28T18:00:00Z')('2028-01-04')).toBe(true)
    expect(day('2028-02-25T18:00:00Z')('2028-03-03')).toBe(true) // 2028 es bisiesto: 25 feb + 7 = 3 mar
    expect(day('2028-02-25T18:00:00Z')('2028-03-02')).toBe(false)
    expect(day('2027-02-25T18:00:00Z')('2027-03-04')).toBe(true) // 2027 no: 25 feb + 7 = 4 mar
  })
  it('otra zona horaria (Tijuana, UTC-8) usa su propio día', () => {
    // 2027-03-02T05:00Z: 23:00 del 1 en CDMX... y 21:00 del 1 en Tijuana; 2027-03-02T07:00Z: 01:00 del 2 en CDMX, 23:00 del 1 en Tijuana
    expect(localDateOf(new Date('2027-03-02T07:00:00Z'), 'America/Mexico_City')).toBe('2027-03-02')
    expect(localDateOf(new Date('2027-03-02T07:00:00Z'), 'America/Tijuana')).toBe('2027-03-01')
  })
  it('N = 1: toca al día siguiente en calendario, aunque hayan pasado pocas horas', () => {
    expect(isInactiveDue(new Date('2027-03-02T05:59:00Z'), '2027-03-02', 1, TZ)).toBe(true) // 23:59 → 00:30
    expect(isInactiveDue(new Date('2027-03-02T05:59:00Z'), '2027-03-01', 1, TZ)).toBe(false)
  })
})

describe('avisos programados: hora de envío en los extremos', () => {
  it('sendHour 0 manda desde medianoche y 23 solo en la última hora', () => {
    expect(isSendTime({ hour: 0 }, 0)).toBe(true)
    expect(isSendTime({ hour: 22 }, 23)).toBe(false)
    expect(isSendTime({ hour: 23 }, 23)).toBe(true)
  })
})
