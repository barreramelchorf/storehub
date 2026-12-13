import { describe, it, expect } from 'vitest'
import Fastify from 'fastify'
import rateLimit from '@fastify/rate-limit'
import { CASH_MOVEMENT_LIMIT, cashMovementRateKey } from '../lib/rate-limits.js'
import {
  checkMovement, parsePesosToCents, expectedCashFrom, exitExceedsExpected, closedWithoutMovements,
  CASH_MOVEMENT_CATEGORIES, CASH_MOVEMENT_MAX_CENTS, shownDifference, closeSummaryRows, isCalendarYmd, EXCEEDS_PROBE_THRESHOLD,
} from '@storehub/schemas'

// The real functions the API and the POS use (not copies): spec .kiro/specs/cash-sessions.md, Fase 2A.
const ok = { direction: 'out', category: 'supplies', amountCents: 15050, reason: 'Hielo y vasos' }

describe('checkMovement', () => {
  it('acepta una salida y una entrada válidas', () => {
    expect(checkMovement(ok)).toEqual({ ok: true })
    expect(checkMovement({ direction: 'in', category: 'extra_float', amountCents: 100, reason: 'Cambio' })).toEqual({ ok: true })
  })
  it('cada categoría solo va con su dirección', () => {
    for (const c of CASH_MOVEMENT_CATEGORIES.out) expect(checkMovement({ ...ok, category: c }).ok).toBe(true)
    expect(checkMovement({ ...ok, direction: 'in', category: 'supplies' }).ok).toBe(false)
    expect(checkMovement({ ...ok, direction: 'out', category: 'extra_float' }).ok).toBe(false)
    expect(checkMovement({ ...ok, direction: 'in', category: 'other' }).ok).toBe(true)
    expect(checkMovement({ ...ok, category: 'inventada' }).ok).toBe(false)
    expect(checkMovement({ ...ok, direction: 'sideways' }).ok).toBe(false)
  })
  it.each([0, -1, -500, 12.5, 0.1 + 0.2, NaN, Infinity, 1e21, '100', null, undefined, CASH_MOVEMENT_MAX_CENTS + 1, 2 ** 53])('rechaza el monto %s', (amountCents) => {
    expect(checkMovement({ ...ok, amountCents }).ok).toBe(false)
  })
  it('el tope exacto de $100,000 sí pasa', () => {
    expect(checkMovement({ ...ok, amountCents: CASH_MOVEMENT_MAX_CENTS }).ok).toBe(true)
  })
  it('motivo: 3 a 200 letras sin contar espacios sobrantes', () => {
    expect(checkMovement({ ...ok, reason: '' }).ok).toBe(false)
    expect(checkMovement({ ...ok, reason: '   ' }).ok).toBe(false)
    expect(checkMovement({ ...ok, reason: ' ab ' }).ok).toBe(false)
    expect(checkMovement({ ...ok, reason: 'abc' }).ok).toBe(true)
    expect(checkMovement({ ...ok, reason: 'a'.repeat(200) }).ok).toBe(true)
    expect(checkMovement({ ...ok, reason: 'a'.repeat(201) }).ok).toBe(false)
    expect(checkMovement({ ...ok, reason: 123 }).ok).toBe(false)
  })
})

describe('parsePesosToCents (lo que escribe el cajero)', () => {
  it.each([['12', 1200], ['12.5', 1250], ['12.50', 1250], ['0.05', 5], ['$1,250.50', 125050], [' 150 ', 15000], ['100000', 10_000_000], ['0.29', 29], ['19.99', 1999]])('%s → %s centavos', (input, cents) => {
    expect(parsePesosToCents(input)).toEqual({ ok: true, cents })
  })
  it.each(['', '  ', '0', '0.00', '-5', '12.345', '1e3', 'abc', '12,5', '1.2.3', '100000.01', '99999999999', '$', '.5'])('rechaza "%s"', (input) => {
    expect(parsePesosToCents(input).ok).toBe(false)
  })
})

describe('esperado del cierre (una sola fórmula)', () => {
  it('sin movimientos da lo mismo que antes: fondo + ventas en efectivo', () => {
    expect(expectedCashFrom(2700, 1300)).toBe(4000)
    expect(expectedCashFrom(500, 0, 0, 0)).toBe(500)
  })
  it('suma entradas y resta salidas', () => {
    expect(expectedCashFrom(1000, 500, 20000, 35050)).toBe(1000 + 500 + 200 - 350.5)
  })
  it('no acumula error de flotantes', () => {
    expect(expectedCashFrom(0.1, 0.2, 0, 0)).toBe(0.3)
    expect(expectedCashFrom(100, 0, 0, 1999)).toBe(80.01)
  })
  it('la diferencia del ejemplo del dueño: salida registrada ya no es faltante', () => {
    const expected = expectedCashFrom(1000, 2000, 0, 30000) // gastó $300
    expect(expected).toBe(2700)
  })
})

describe('aviso de salida mayor al efectivo esperado', () => {
  it('avisa solo si la salida es mayor (igual no avisa) y nunca en entradas', () => {
    expect(exitExceedsExpected('out', 100001, 1000)).toBe(true)
    expect(exitExceedsExpected('out', 100000, 1000)).toBe(false)
    expect(exitExceedsExpected('out', 5000, 1000)).toBe(false)
    expect(exitExceedsExpected('in', 999999999, 1000)).toBe(false)
  })
  it('con esperado en 0 cualquier salida avisa', () => {
    expect(exitExceedsExpected('out', 1, 0)).toBe(true)
  })
})

describe('cierre hecho por una versión anterior (despliegue gradual)', () => {
  const base = { openingFloat: 1000, cashSales: 500, expectedCash: 1500, closingCount: 1300 }
  it('lo detecta y corrige el esperado y la diferencia', () => {
    expect(closedWithoutMovements(base, 0, 20000)).toEqual({ expectedCashWithMovements: 1300, differenceWithMovements: 0 })
  })
  it('no marca un cierre normal (esperado ya con movimientos)', () => {
    expect(closedWithoutMovements({ ...base, expectedCash: 1300 }, 0, 20000)).toBeNull()
  })
  it('no marca si no hay movimientos netos', () => {
    expect(closedWithoutMovements(base, 0, 0)).toBeNull()
    expect(closedWithoutMovements(base, 5000, 5000)).toBeNull()
  })
  it('no marca sesiones abiertas (sin snapshot)', () => {
    expect(closedWithoutMovements({ ...base, expectedCash: null, cashSales: null, closingCount: null }, 0, 100)).toBeNull()
  })
})

describe('límite de registros por usuario (sondeo del esperado por bisección)', () => {
  it('la política es de 10 por minuto', () => {
    expect(CASH_MOVEMENT_LIMIT).toMatchObject({ max: 10, timeWindow: '1 minute' })
    expect(EXCEEDS_PROBE_THRESHOLD).toBe(3)
  })
  it('la llave es tienda + usuario, nunca solo la IP', () => {
    expect(cashMovementRateKey({ tenant: { id: 't1' }, user: { id: 'u1' }, ip: '1.1.1.1' })).toBe('cash-movement:t1:u1')
    expect(cashMovementRateKey({ tenant: { id: 't1' }, user: { id: 'u1' }, ip: '2.2.2.2' })).toBe('cash-movement:t1:u1')
    expect(cashMovementRateKey({ tenant: { id: 't1' }, user: { id: 'u2' }, ip: '1.1.1.1' })).not.toBe('cash-movement:t1:u1')
    expect(cashMovementRateKey({ tenant: { id: 't2' }, user: { id: 'u1' }, ip: '1.1.1.1' })).not.toBe('cash-movement:t1:u1')
  })
  it('con el plugin real: el 11 en un minuto da 429, por usuario y sin mezclar tiendas', async () => {
    const app = Fastify()
    await app.register(rateLimit, { global: false })
    app.decorateRequest('tenant', null as any); app.decorateRequest('user', null as any)
    app.addHook('preHandler', async (req: any) => { req.tenant = { id: String(req.headers['x-t']) }; req.user = { id: String(req.headers['x-u']) } })
    app.post('/m', { config: { rateLimit: { ...CASH_MOVEMENT_LIMIT, hook: 'preHandler' as const, keyGenerator: cashMovementRateKey } } }, async () => ({ ok: true }))
    const hit = async (t: string, u: string) => (await app.inject({ method: 'POST', url: '/m', headers: { 'x-t': t, 'x-u': u } })).statusCode
    const first = []
    for (let i = 0; i < 11; i++) first.push(await hit('t1', 'u1'))
    expect(first.slice(0, 10)).toEqual(Array(10).fill(200))
    expect(first[10]).toBe(429)
    expect(await hit('t1', 'u2')).toBe(200)
    expect(await hit('t2', 'u1')).toBe(200)
    await app.close()
  })
})

describe('historial: diferencia de un cierre hecho por una versión anterior', () => {
  it('muestra la corregida, no la guardada', () => {
    expect(shownDifference({ difference: '-120.00', closedWithoutMovements: { differenceWithMovements: 0 } })).toBe(0)
    expect(shownDifference({ difference: '-120.00', closedWithoutMovements: { differenceWithMovements: 5.5 } })).toBe(5.5)
  })
  it('un cierre normal muestra la guardada; sin diferencia, nada', () => {
    expect(shownDifference({ difference: '-120.00', closedWithoutMovements: null })).toBe(-120)
    expect(shownDifference({ difference: '0.00' })).toBe(0)
    expect(shownDifference({ difference: null })).toBeNull()
  })
})

describe('resumen del cierre: renglones de entradas y salidas', () => {
  it('con todos los movimientos anulados (totales en 0) no se muestran renglones en $0', () => {
    expect(closeSummaryRows({ inCents: 0, outCents: 0 })).toEqual({ showIn: false, showOut: false })
  })
  it('solo se muestra el lado que tiene dinero', () => {
    expect(closeSummaryRows({ inCents: 5000, outCents: 0 })).toEqual({ showIn: true, showOut: false })
    expect(closeSummaryRows({ inCents: 0, outCents: 1 })).toEqual({ showIn: false, showOut: true })
    expect(closeSummaryRows(undefined)).toEqual({ showIn: false, showOut: false })
  })
})

describe('fechas de los filtros', () => {
  it('rechaza días imposibles que Date acomodaría', () => {
    for (const d of ['2026-02-31', '2026-13-01', '2026-00-10', '2026-04-31', '2026-2-3', 'ayer']) expect(isCalendarYmd(d), d).toBe(false)
    for (const d of ['2026-02-28', '2028-02-29', '2026-12-31']) expect(isCalendarYmd(d), d).toBe(true)
  })
})
