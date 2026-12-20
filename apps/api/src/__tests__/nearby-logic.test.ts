import { describe, it, expect } from 'vitest'
import {
  nearbyLocationProblem, nearbyLocationBodySchema, nearbyEligible, defaultNearbyText, nearbyText, nearbyForPass, resolveNearby,
  nearbyMessageProblem, parseCoordinate, nearbyInputSchema, loyaltyProgramSchema, NEARBY_MESSAGE_MAX, resolveNotifications,
  type NearbyCardState, type NearbySettings,
} from '@storehub/schemas'
import { mergeNearby, nearbyPassChanged } from '../lib/loyalty/nearby-store.js'

const NOW = new Date('2026-12-10T12:00:00Z')
const past = new Date('2026-12-01T00:00:00Z')
const future = new Date('2027-03-01T00:00:00Z')
const card = (o: Partial<NearbyCardState> = {}): NearbyCardState => ({
  cardType: 'stamps', status: 'active', points: 2, rewardThreshold: 5, balanceCents: 0, expiresAt: null, usesLeft: null, isDemo: false, now: NOW, ...o,
})
const loc = { lat: 19.4326, lng: -99.1332, confirmedAt: '2026-12-10T00:00:00Z', address: 'Calle 1' }
const on: NearbySettings = { enabled: true, message: '', location: loc }
const ctx = { customerName: 'Ana López', businessName: 'Café', points: 2, rewardThreshold: 5, rewardDescription: 'Café gratis' }

describe('validación del punto del local', () => {
  it('acepta un punto de México', () => {
    expect(nearbyLocationProblem(19.4326, -99.1332)).toBeNull()
    expect(nearbyLocationProblem(32.5, -117)).toBeNull()
  })
  it('rechaza (0, 0), NaN, infinitos, textos y fuera de rango', () => {
    expect(nearbyLocationProblem(0, 0)).toMatch(/0, 0/)
    for (const [a, b] of [[NaN, 1], [1, Infinity], [-Infinity, -99], ['19.4', -99], [null, null], [undefined, -99]] as const) {
      expect(nearbyLocationProblem(a, b)).toMatch(/números/)
    }
    expect(nearbyLocationProblem(91, -99)).toMatch(/latitud/)
    expect(nearbyLocationProblem(19, -181)).toMatch(/longitud/)
  })
  it('rechaza puntos fuera de México (longitud con el signo cambiado, lat/lng invertidas, otro país)', () => {
    expect(nearbyLocationProblem(19.4326, 99.1332)).toMatch(/México/)
    expect(nearbyLocationProblem(-99.1332, 19.4326)).toMatch(/latitud/)
    expect(nearbyLocationProblem(-19.4, -99.1)).toMatch(/México/)
    expect(nearbyLocationProblem(40.4, -3.7)).toMatch(/México/)
  })
  it('el cuerpo exige la confirmación explícita', () => {
    expect(nearbyLocationBodySchema.safeParse({ lat: 19.4, lng: -99.1 }).success).toBe(false)
    expect(nearbyLocationBodySchema.safeParse({ lat: 19.4, lng: -99.1, confirmed: false }).success).toBe(false)
    expect(nearbyLocationBodySchema.safeParse({ lat: 19.4, lng: -99.1, confirmed: 'true' }).success).toBe(false)
    expect(nearbyLocationBodySchema.safeParse({ lat: '19.4', lng: -99.1, confirmed: true }).success).toBe(false)
    expect(nearbyLocationBodySchema.safeParse({ lat: 0, lng: 0, confirmed: true }).success).toBe(false)
    expect(nearbyLocationBodySchema.safeParse({ lat: 19.4, lng: -99.1, confirmed: true }).success).toBe(true)
  })
})

describe('parseCoordinate', () => {
  it('acepta punto o coma; vacío y basura no son 0', () => {
    expect(parseCoordinate('19.4326')).toBe(19.4326)
    expect(parseCoordinate(' -99,1332 ')).toBe(-99.1332)
    for (const bad of ['', '   ', 'abc', 'NaN', 'Infinity', '1e999']) expect(parseCoordinate(bad)).toBeNull()
    expect(nearbyLocationProblem(parseCoordinate(''), parseCoordinate(''))).toMatch(/números/) // nunca se vuelve (0, 0) en silencio
  })
})

describe('elegibilidad por tipo y estado de la tarjeta', () => {
  it('sellos: cualquier tarjeta activa, también con 0 sellos o con premio pendiente', () => {
    expect(nearbyEligible(card({ points: 0 }))).toBe(true)
    expect(nearbyEligible(card({ points: 7 }))).toBe(true)
    expect(nearbyEligible(card({ cardType: undefined }))).toBe(true) // sin tipo = sellos
  })
  it('tarjetas bloqueadas o anuladas nunca', () => {
    for (const status of ['voided', 'blocked', undefined, null]) expect(nearbyEligible(card({ status }))).toBe(false)
  })
  it('descuento: vigente sí, vencido no', () => {
    expect(nearbyEligible(card({ cardType: 'discount' }))).toBe(true)
    expect(nearbyEligible(card({ cardType: 'discount', expiresAt: future }))).toBe(true)
    expect(nearbyEligible(card({ cardType: 'discount', expiresAt: past }))).toBe(false)
  })
  it('cupón: solo con usos y vigente', () => {
    expect(nearbyEligible(card({ cardType: 'coupon', usesLeft: 2 }))).toBe(true)
    expect(nearbyEligible(card({ cardType: 'coupon', usesLeft: 0 }))).toBe(false)
    expect(nearbyEligible(card({ cardType: 'coupon', usesLeft: null }))).toBe(false)
    expect(nearbyEligible(card({ cardType: 'coupon', usesLeft: 1, expiresAt: past }))).toBe(false)
    expect(nearbyEligible(card({ cardType: 'coupon', usesLeft: 1, expiresAt: future }))).toBe(true)
  })
  it('cashback: solo con saldo y sin vencer', () => {
    expect(nearbyEligible(card({ cardType: 'cashback', balanceCents: 100 }))).toBe(true)
    expect(nearbyEligible(card({ cardType: 'cashback', balanceCents: 0 }))).toBe(false)
    expect(nearbyEligible(card({ cardType: 'cashback', balanceCents: 100, expiresAt: past }))).toBe(false)
    expect(nearbyEligible(card({ cardType: 'cashback', balanceCents: 100, expiresAt: future }))).toBe(true)
  })
  it('tarjeta de regalo: nunca, ni con saldo', () => {
    expect(nearbyEligible(card({ cardType: 'gift', balanceCents: 50000 }))).toBe(false)
  })
  it('demo: nunca, aunque todo lo demás aplique', () => {
    expect(nearbyEligible(card({ isDemo: true }))).toBe(false)
  })
})

describe('texto del aviso', () => {
  it('por omisión no promete nada falso', () => {
    expect(defaultNearbyText({ cardType: 'stamps', points: 5, rewardThreshold: 5 })).toBe('Tienes un premio por canjear')
    expect(defaultNearbyText({ cardType: 'stamps', points: 4, rewardThreshold: 5 })).toBe('Te falta 1 sello para tu premio')
    expect(defaultNearbyText({ cardType: 'stamps', points: 0, rewardThreshold: 5 })).toBe('Aquí sumas sellos en tu tarjeta')
    expect(defaultNearbyText({ cardType: 'stamps', points: 3, rewardThreshold: null })).toBe('Aquí sumas puntos en tu tarjeta')
    expect(defaultNearbyText({ cardType: 'stamps', points: 3, rewardThreshold: 50 })).toBe('Aquí sumas puntos en tu tarjeta') // meta sin sellos dibujados
    expect(defaultNearbyText({ cardType: 'discount', points: 0, rewardThreshold: null })).toBe('Tu descuento aplica aquí')
    expect(defaultNearbyText({ cardType: 'coupon', points: 0, rewardThreshold: null })).toBe('Tienes un cupón disponible')
    expect(defaultNearbyText({ cardType: 'cashback', points: 0, rewardThreshold: null })).toBe('Aquí acumulas y usas tu saldo')
  })
  it('el texto por omisión no lleva importes, nombre del negocio ni instrucciones', () => {
    for (const t of ['stamps', 'discount', 'coupon', 'cashback']) {
      const txt = defaultNearbyText({ cardType: t, points: 4, rewardThreshold: 5 })
      expect(txt).not.toMatch(/\$|\{|—/)
      expect(txt.length).toBeLessThanOrEqual(NEARBY_MESSAGE_MAX)
    }
  })
  it('texto propio con variables, mismo render de los avisos', () => {
    expect(nearbyText('Te faltan {faltan} para {premio}', ctx, { cardType: 'stamps', points: 2, rewardThreshold: 5 })).toBe('Te faltan 3 sellos para Café gratis')
  })
  it('variable que la tarjeta no puede llenar → texto por omisión (nunca un hueco)', () => {
    const noGoal = { ...ctx, rewardThreshold: null }
    expect(nearbyText('Te faltan {faltan}', noGoal, { cardType: 'stamps', points: 2, rewardThreshold: null })).toBe('Aquí sumas puntos en tu tarjeta')
    expect(nearbyText('Vence {vence}', ctx, { cardType: 'stamps', points: 2, rewardThreshold: 5 })).toBe('Aquí sumas sellos en tu tarjeta') // {vence} no es de sellos
    expect(nearbyText('Tu cupón vence {vence}', { ...ctx, cardType: 'coupon', usesLeft: 1, expiresText: null }, { cardType: 'coupon', points: 0, rewardThreshold: null, hasExpiry: false })).toBe('Tienes un cupón disponible')
    expect(nearbyText('Vence {vence}', { ...ctx, cardType: 'coupon', usesLeft: 1, expiresText: '31 dic 2026' }, { cardType: 'coupon', points: 0, rewardThreshold: null, hasExpiry: true })).toBe('Vence 31 dic 2026')
  })
  it('no deja pasar el nombre del cliente ni el negocio aunque se escriban a mano', () => {
    expect(nearbyText('Hola {nombre}', ctx, { cardType: 'stamps', points: 2, rewardThreshold: 5 })).toBe('Aquí sumas sellos en tu tarjeta')
    expect(nearbyText('En {negocio}', ctx, { cardType: 'stamps', points: 2, rewardThreshold: 5 })).toBe('Aquí sumas sellos en tu tarjeta')
    expect(nearbyMessageProblem('Hola {nombre}', 'stamps')).toMatch(/\{nombre\}/)
    expect(nearbyMessageProblem('Saldo {saldo}', 'cashback')).toMatch(/no admite variables/)
    expect(nearbyMessageProblem('Te faltan {faltan}', 'stamps')).toBeNull()
    expect(nearbyMessageProblem('Texto sin variables', 'cashback')).toBeNull()
  })
  it('un texto que ya renderizado pasa de 60 caracteres usa el de omisión', () => {
    const long = { ...ctx, rewardDescription: 'Un premio con un nombre larguísimo que no cabe en la pantalla de bloqueo' }
    expect(nearbyText('Te faltan {faltan} para {premio}', long, { cardType: 'stamps', points: 2, rewardThreshold: 5 })).toBe('Aquí sumas sellos en tu tarjeta')
  })
  it('el límite de 60 caracteres se valida', () => {
    expect(nearbyInputSchema.safeParse({ enabled: true, message: 'x'.repeat(60) }).success).toBe(true)
    expect(nearbyInputSchema.safeParse({ enabled: true, message: 'x'.repeat(61) }).success).toBe(false)
    expect(loyaltyProgramSchema.safeParse({ name: 'P', notifications: { nearby: { enabled: true, message: 'x'.repeat(61) } } }).success).toBe(false)
  })
})

describe('qué lleva el pase', () => {
  it('apagado, sin punto o tarjeta no elegible → sin ubicación (y "configurada" solo si hay punto)', () => {
    expect(nearbyForPass({ enabled: false, message: '', location: null }, card(), ctx)).toEqual({ configured: false, location: null })
    expect(nearbyForPass({ ...on, enabled: false }, card(), ctx)).toEqual({ configured: true, location: null })
    expect(nearbyForPass(on, card({ status: 'voided' }), ctx)).toEqual({ configured: true, location: null })
    expect(nearbyForPass(on, card({ cardType: 'gift', balanceCents: 900 }), ctx)).toEqual({ configured: true, location: null })
  })
  it('encendido y elegible → punto y texto', () => {
    expect(nearbyForPass(on, card(), ctx)).toEqual({ configured: true, location: { latitude: 19.4326, longitude: -99.1332, text: 'Aquí sumas sellos en tu tarjeta' } })
  })
  it('la tienda demo o una tarjeta demo nunca llevan ubicación aunque esté configurada y encendida', () => {
    expect(nearbyForPass(on, card({ isDemo: true }), ctx)).toEqual({ configured: false, location: null })
  })
  it('un pase que deja de ser elegible la pierde en la siguiente emisión', () => {
    const coupon = (usesLeft: number) => nearbyForPass(on, card({ cardType: 'coupon', usesLeft }), { ...ctx, cardType: 'coupon', usesLeft }).location
    expect(coupon(1)).not.toBeNull()
    expect(coupon(0)).toBeNull()
    const cash = (balanceCents: number) => nearbyForPass(on, card({ cardType: 'cashback', balanceCents }), { ...ctx, cardType: 'cashback', balanceCents }).location
    expect(cash(500)).not.toBeNull()
    expect(cash(0)).toBeNull()
  })
})

describe('resolveNearby / guardado en el servidor', () => {
  it('sin punto confirmado nunca está encendido', () => {
    expect(resolveNearby({ nearby: { enabled: true, message: 'x' } }).enabled).toBe(false)
    expect(resolveNearby({ nearby: { enabled: true, location: { lat: 0, lng: 0 } } }).enabled).toBe(false)
    expect(resolveNearby({ nearby: { enabled: true, location: { lat: 19.4, lng: -99.1 } } }).enabled).toBe(true)
    expect(resolveNearby(null)).toEqual({ enabled: false, message: '', location: null })
  })
  it('resolveNotifications no se rompe con el campo nuevo', () => {
    expect(resolveNotifications({ nearby: { enabled: true, message: 'x' } }).earn.enabled).toBe(true)
  })
  it('encender sin ubicación se rechaza; con ubicación la conserva del servidor, no del formulario', () => {
    expect(mergeNearby({}, { enabled: true, message: '' }, 'stamps')).toEqual({ ok: false, error: expect.stringMatching(/ubicación/) })
    const stored = { nearby: { enabled: false, message: '', location: loc } }
    const r = mergeNearby(stored, { enabled: true, message: ' Aquí estamos ', location: { lat: 1, lng: 1 } } as any, 'stamps')
    expect(r).toEqual({ ok: true, nearby: { enabled: true, message: 'Aquí estamos', location: loc } })
  })
  it('apagar sin ubicación sí se puede; un formulario viejo (sin el campo) no toca lo guardado', () => {
    expect(mergeNearby({}, { enabled: false, message: '' }, 'stamps')).toEqual({ ok: true, nearby: { enabled: false, message: '' } })
    const stored = { nearby: { enabled: true, message: 'x', location: loc } }
    expect(mergeNearby(stored, undefined, 'stamps')).toEqual({ ok: true, nearby: stored.nearby })
    expect(mergeNearby({}, undefined, 'stamps')).toEqual({ ok: true, nearby: undefined })
  })
  it('programa nuevo hereda el punto de la tienda, apagado', () => {
    expect(mergeNearby(null, undefined, 'stamps', loc)).toEqual({ ok: true, nearby: { enabled: false, message: '', location: loc } })
  })
  it('regalo no se puede encender; variables no permitidas se rechazan', () => {
    expect(mergeNearby({ nearby: { location: loc } }, { enabled: true, message: '' }, 'gift')).toEqual({ ok: false, error: expect.stringMatching(/regalo/) })
    expect(mergeNearby({ nearby: { location: loc } }, { enabled: true, message: 'Hola {nombre}' }, 'stamps')).toEqual({ ok: false, error: expect.stringMatching(/\{nombre\}/) })
  })
  it('qué cambios obligan a reemitir', () => {
    const a = { nearby: { enabled: true, message: 'x', location: loc } }
    expect(nearbyPassChanged(a, a)).toBe(false)
    expect(nearbyPassChanged(a, { nearby: { ...a.nearby, enabled: false } })).toBe(true)
    expect(nearbyPassChanged(a, { nearby: { ...a.nearby, message: 'y' } })).toBe(true)
    expect(nearbyPassChanged(a, { nearby: { ...a.nearby, location: { ...loc, lat: 19.5 } } })).toBe(true)
    // apagado antes y después: cambiar el texto no toca ningún pase
    const off = { nearby: { enabled: false, message: 'x', location: loc } }
    expect(nearbyPassChanged(off, { nearby: { ...off.nearby, message: 'z' } })).toBe(false)
    expect(nearbyPassChanged({}, off)).toBe(false)
  })
})
