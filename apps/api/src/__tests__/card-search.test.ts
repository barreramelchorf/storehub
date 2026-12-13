import { describe, it, expect } from 'vitest'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { parseCardQuery, escapeLike, cardMatchSql, phoneLast4, searchResultView } from '../lib/loyalty/card-search.js'
import { logSafeUrl } from '../lib/rate-limits.js'

const render = (q: string) => {
  const parsed = parseCardQuery(q)
  if (parsed.kind === 'error') throw new Error(parsed.message)
  return new PgDialect().sqlToQuery(cardMatchSql(parsed, { customerName: sql.raw('name_col'), customerPhone: sql.raw('phone_col') }))
}

describe('parseCardQuery: nombre', () => {
  it('acentos y mayúsculas: se normalizan en SQL en los dos lados, no en JS', () => {
    for (const q of ['jose', 'JOSE', 'José', 'jOsÉ']) expect(parseCardQuery(q)).toMatchObject({ kind: 'name' })
    const r = render('José')
    expect(r.sql).toContain('lower(unaccent(')
    expect(r.params).toEqual(['%José%'])
  })
  it('espacios repetidos y en los bordes', () => {
    expect(parseCardQuery('  maria   lopez ')).toEqual({ kind: 'name', words: ['maria', 'lopez'] })
  })
  it('cada palabra filtra (AND), en cualquier orden', () => {
    const r = render('ruiz maria')
    expect(r.params).toEqual(['%ruiz%', '%maria%'])
    expect(r.sql.match(/ and /g)?.length).toBe(1)
  })
  it('ñ cuenta como letra', () => {
    expect(parseCardQuery('niño')).toMatchObject({ kind: 'name' })
    expect(parseCardQuery('ñu')).toMatchObject({ kind: 'error' })
  })
  it('mínimo: una palabra con 3 letras; las cortas solas no bastan', () => {
    expect(parseCardQuery('ma')).toMatchObject({ kind: 'error' })
    expect(parseCardQuery('ma lu')).toMatchObject({ kind: 'error' })
    expect(parseCardQuery('mar')).toMatchObject({ kind: 'name' })
    expect(parseCardQuery('maria l')).toEqual({ kind: 'name', words: ['maria', 'l'] })
  })
  it('comodines de LIKE se escapan: no se pueden usar para listar todo', () => {
    expect(escapeLike('a%b_c\\d')).toBe('a\\%b\\_c\\\\d')
    expect(render('mar%').params).toEqual(['%mar\\%%'])
    expect(parseCardQuery('%%%')).toMatchObject({ kind: 'error' })
    expect(parseCardQuery('_ _ _')).toMatchObject({ kind: 'error' })
    expect(parseCardQuery('a%b')).toMatchObject({ kind: 'error' })
  })
  it('texto demasiado largo o vacío', () => {
    expect(parseCardQuery('a'.repeat(61))).toMatchObject({ kind: 'error' })
    expect(parseCardQuery(undefined)).toMatchObject({ kind: 'error' })
    expect(parseCardQuery('   ')).toMatchObject({ kind: 'error' })
    expect(parseCardQuery(['maria'] as any)).toMatchObject({ kind: 'error' })
  })
})

describe('parseCardQuery: celular', () => {
  it.each([
    '55 4578 3005', '55-4578-3005', '+52 55 4578 3005', '+521 55 4578 3005', '(55) 4578-3005', '5545783005', '525545783005',
  ])('formato %s = número completo', (q) => {
    expect(parseCardQuery(q)).toEqual({ kind: 'phone', digits: '5545783005', whole: true })
  })
  it('de 4 a 9 dígitos son los últimos dígitos', () => {
    expect(parseCardQuery('3005')).toEqual({ kind: 'phone', digits: '3005', whole: false })
    expect(parseCardQuery('578 3005')).toEqual({ kind: 'phone', digits: '5783005', whole: false })
    expect(render('3005').sql).toContain("right(regexp_replace(coalesce(phone_col, ''), '[^0-9]', '', 'g'), $1) = $2")
  })
  it('menos de 4 dígitos o un número de 11 dígitos que no es +52: error', () => {
    expect(parseCardQuery('123')).toMatchObject({ kind: 'error' })
    expect(parseCardQuery('12345678901')).toMatchObject({ kind: 'error', message: expect.stringContaining('Celular inválido') })
    expect(parseCardQuery('+-- ()')).toMatchObject({ kind: 'error' })
  })
  it('letras y dígitos juntos: búsqueda por nombre (los dígitos no activan la búsqueda por celular)', () => {
    expect(parseCardQuery('maria 5545')).toEqual({ kind: 'name', words: ['maria', '5545'] })
  })
})

describe('respuesta del cajero', () => {
  it('solo los últimos 4 dígitos; sin correo ni celular completo', () => {
    expect(phoneLast4('55 4578 3005')).toBe('3005')
    expect(phoneLast4('+52 55 4578 3005')).toBe('3005')
    expect(phoneLast4('123')).toBeNull()
    expect(phoneLast4(null)).toBeNull()
    const v = searchResultView({
      id: 'x', customerName: 'Ana', customerPhone: '5545783005', status: 'active', points: 3, balanceCents: null,
      usesLeft: null, expiresAt: null, program: { id: 'p', name: 'P', cardType: 'stamps', active: true },
      customerEmail: 'a@loyalty-test.invalid', birthDate: '2000-01-01', authToken: 'secret',
    } as any)
    expect(JSON.stringify(v)).not.toMatch(/5545783005|loyalty-test|2000-01-01|secret/)
    expect(v.phoneLast4).toBe('3005')
    expect(v.delivery).toBeNull()
  })
  it('delivery usa cardDeliveryProblem (bloqueada, cupón usado)', () => {
    const base = { id: 'x', customerName: 'Ana', customerPhone: null, points: 0, balanceCents: null, expiresAt: null }
    expect(searchResultView({ ...base, status: 'blocked', usesLeft: null, program: { id: 'p', name: 'P', cardType: 'stamps', active: true } }).delivery).toBe('Bloqueada')
    expect(searchResultView({ ...base, status: 'active', usesLeft: 0, program: { id: 'p', name: 'P', cardType: 'coupon', active: true } }).delivery).toBe('Cupón usado')
  })
})

describe('saldo de regalo y cashback (revisión de 7bfaeb4)', () => {
  const base = { id: 'x', customerName: 'Ana', customerPhone: null, status: 'active', points: 0, usesLeft: null, expiresAt: null }
  const prog = (cardType: string) => ({ id: 'p', name: 'P', cardType, active: true })
  it('sin loyalty.manage: regalo y cashback salen con balanceCents null; sellos, cupón y descuento no cambian', () => {
    for (const t of ['gift', 'cashback']) expect(searchResultView({ ...base, balanceCents: 5000, program: prog(t) }, undefined, { hideBalance: true }).balanceCents, t).toBeNull()
    for (const t of ['stamps', 'coupon', 'discount']) expect(searchResultView({ ...base, balanceCents: 0, program: prog(t) }, undefined, { hideBalance: true }).balanceCents, t).toBe(0)
  })
  it('con loyalty.manage (hideBalance apagado) el saldo se ve', () => {
    for (const t of ['gift', 'cashback']) {
      expect(searchResultView({ ...base, balanceCents: 5000, program: prog(t) }).balanceCents).toBe(5000)
      expect(searchResultView({ ...base, balanceCents: 5000, program: prog(t) }, undefined, { hideBalance: false }).balanceCents).toBe(5000)
    }
  })
})

describe('logSafeUrl: el texto buscado no llega a los logs', () => {
  it('oculta q, search y phone', () => {
    expect(logSafeUrl('/api/admin/loyalty/cards/search?q=maria%20lopez&inactive=1')).toBe('/api/admin/loyalty/cards/search?q=[redacted]&inactive=1')
    expect(logSafeUrl('/api/admin/loyalty/cards?search=5545783005&page=2')).toBe('/api/admin/loyalty/cards?search=[redacted]&page=2')
    expect(logSafeUrl('/api/admin/loyalty/cards/by-phone?phone=5545783005')).toBe('/api/admin/loyalty/cards/by-phone?phone=[redacted]')
    expect(logSafeUrl('/api/health')).toBe('/api/health')
  })
})
