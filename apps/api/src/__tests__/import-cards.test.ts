import { describe, it, expect } from 'vitest'
import { parseCsv, parseBirthday, parseImportRows, planImport } from '../lib/loyalty/import-cards.js'
import { isPlausibleBirthDate, missingCardData, loyaltyRecoverCompleteSchema } from '@storehub/schemas'

const today = new Date('2026-12-02T12:00:00Z')
const HEADER = '\uFEFFNombre,Correo,Cumpleanos (AAAA-MM-DD o MM-DD si no hay año),Puntos,Premios,Nota\n'

describe('importar tarjetas: CSV', () => {
  it('lee comillas, comas y saltos de línea dentro de comillas, CRLF y BOM', () => {
    expect(parseCsv('\uFEFFa,b\r\n"x, y","di ""hola""\nadiós"\r\n\r\n')).toEqual([['a', 'b'], ['x, y', 'di "hola"\nadiós']])
  })
})

describe('importar tarjetas: cumpleaños', () => {
  it('fecha completa se respeta; MM-DD y año 1900 quedan "sin año" con año 2000', () => {
    expect(parseBirthday('1990-03-16', 2000, today)).toEqual({ birthDate: '1990-03-16', birthYearUnknown: false })
    expect(parseBirthday('03-16', 2000, today)).toEqual({ birthDate: '2000-03-16', birthYearUnknown: true })
    expect(parseBirthday('1900-03-16', 2000, today)).toEqual({ birthDate: '2000-03-16', birthYearUnknown: true })
    expect(parseBirthday('02-29', 2000, today)).toEqual({ birthDate: '2000-02-29', birthYearUnknown: true })
    expect(parseBirthday('', 2000, today)).toEqual({ birthDate: null, birthYearUnknown: false })
  })
  it('rechaza fechas que no existen o futuras', () => {
    expect(parseBirthday('2001-02-29', 2000, today)).toBeNull()
    expect(parseBirthday('13-01', 2000, today)).toBeNull()
    expect(parseBirthday('2030-01-01', 2000, today)).toBeNull()
    expect(parseBirthday('16/03/1990', 2000, today)).toBeNull()
  })
})

describe('importar tarjetas: filas y plan', () => {
  const csv = HEADER + [
    'Ana López,ANA@Gmail.com ,1990-03-16,3,0,',
    'Beto Ruiz,beto@hotmail.com,05-01,1,1,"Canjeó; quedó en 1"',
    'Carla,carla@gmail.com,,0,0,',
  ].join('\n')
  it('normaliza correo, aplica premios × meta y marca cumpleaños sin año', () => {
    const { rows, problems } = parseImportRows(csv, { rewardThreshold: 10, today })
    expect(problems).toEqual([])
    expect(rows.map((r) => [r.line, r.email, r.points, r.birthDate, r.birthYearUnknown])).toEqual([
      [2, 'ana@gmail.com', 3, '1990-03-16', false],
      [3, 'beto@hotmail.com', 11, '2000-05-01', true],
      [4, 'carla@gmail.com', 0, null, false],
    ])
  })
  it('reporta por fila: correo inválido, repetido, puntos y cumpleaños inválidos, premios sin meta', () => {
    const bad = HEADER + [
      'A,a@gmail,1990-01-01,1,0,',
      'B,b@x.com,1990-01-01,1,0,',
      'B2,B@x.com,1990-01-01,1,0,',
      'C,c@x.com,1990-01-01,-1,0,',
      'D,d@x.com,31-02,1,0,',
      ',e@x.com,,1,0,',
    ].join('\n')
    expect(parseImportRows(bad, { rewardThreshold: 10, today }).problems.map((p) => [p.line, p.message])).toEqual([
      [2, 'Correo inválido'],
      [4, 'Correo repetido (también en la fila 3)'],
      [5, 'Puntos inválidos (entero de 0 en adelante)'],
      [6, 'Cumpleaños inválido (usa AAAA-MM-DD o MM-DD)'],
      [7, 'Falta el nombre'],
    ])
    expect(parseImportRows(HEADER + 'A,a@x.com,,1,2,', { rewardThreshold: null, today }).problems[0].message)
      .toBe('Trae premios pero el programa no tiene meta')
  })
  it('sin columnas obligatorias no importa nada', () => {
    expect(parseImportRows('Nombre,Teléfono\nA,1', { rewardThreshold: 10 }).problems.map((p) => p.message))
      .toEqual(['Falta la columna "correo"', 'Falta la columna "puntos"'])
  })
  it('omite correos que ya tienen tarjeta (conservan su saldo)', () => {
    const { rows } = parseImportRows(csv, { rewardThreshold: 10, today })
    const plan = planImport(rows, new Set(['ana@gmail.com']))
    expect([plan.create.map((r) => r.line), plan.skip.map((r) => r.line)]).toEqual([[3, 4], [2]])
  })
})

describe('recuperación: datos faltantes', () => {
  it('pide celular si no hay y fecha completa si el año es desconocido', () => {
    expect(missingCardData({ customerPhone: null, birthYearUnknown: true })).toEqual({ phone: true, birthDate: true })
    expect(missingCardData({ customerPhone: '5512345678', birthYearUnknown: false })).toEqual({ phone: false, birthDate: false })
  })
  it('valida fecha de nacimiento y normaliza el celular', () => {
    expect(isPlausibleBirthDate('1990-03-16', today)).toBe(true)
    expect(isPlausibleBirthDate('1899-12-31', today)).toBe(false)
    expect(isPlausibleBirthDate('2027-01-01', today)).toBe(false)
    expect(isPlausibleBirthDate('2001-02-29', today)).toBe(false)
    expect(loyaltyRecoverCompleteSchema.parse({ customerPhone: '+52 (55) 1234-5678' }).customerPhone).toBe('5512345678')
    expect(loyaltyRecoverCompleteSchema.safeParse({ customerPhone: '123' }).success).toBe(false)
    expect(loyaltyRecoverCompleteSchema.parse(undefined)).toEqual({})
  })
})
