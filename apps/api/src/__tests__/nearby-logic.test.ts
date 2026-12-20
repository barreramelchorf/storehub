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
  const stamps = (points: number, rewardThreshold: number | null, businessName?: string) => defaultNearbyText({ cardType: 'stamps', points, rewardThreshold, businessName })
  it('por omisión dice que está cerca del negocio y no promete nada falso', () => {
    expect(stamps(0, 5, 'Café Luna')).toBe('Estás cerca de Café Luna. ¡Pasa por tu sello!')
    expect(stamps(5, 5, 'Café Luna')).toBe('Estás cerca de Café Luna. ¡Pasa por tu premio!')
    expect(stamps(4, 5, 'Café Luna')).toBe('Estás cerca de Café Luna. ¡Te falta 1 sello!')
    expect(stamps(3, null, 'Café Luna')).toBe('Estás cerca de Café Luna. ¡Pasa a sumar puntos!')
    expect(stamps(3, 50, 'Café Luna')).toBe('Estás cerca de Café Luna. ¡Pasa a sumar puntos!') // meta sin sellos dibujados
    expect(defaultNearbyText({ cardType: 'coupon', points: 0, rewardThreshold: null, businessName: 'Café Luna' })).toBe('Estás cerca de Café Luna. Tu cupón sigue vigente')
    expect(defaultNearbyText({ cardType: 'cashback', points: 0, rewardThreshold: null, businessName: 'Café Luna' })).toBe('Estás cerca de Café Luna. Tienes saldo para usar')
    expect(defaultNearbyText({ cardType: 'discount', points: 0, rewardThreshold: null, businessName: 'Café Luna', discountText: '10 % de descuento' })).toBe('Estás cerca de Café Luna. Tu 10 % de descuento te espera')
    expect(defaultNearbyText({ cardType: 'discount', points: 0, rewardThreshold: null, businessName: 'Café Luna' })).toBe('Estás cerca de Café Luna. Tu descuento te espera')
    expect(defaultNearbyText({ cardType: 'gift', points: 0, rewardThreshold: null, businessName: 'Café Luna' })).toBe('') // regalo sigue fuera
  })
  it('sin nombre del negocio usa la versión sin nombre', () => {
    for (const name of [undefined, null, '', '   ', 'Con {llaves}']) expect(stamps(0, 5, name as any)).toBe('Estás muy cerca. ¡Pasa por tu sello!')
  })
  it('nombres largos, con acentos o emoji: nunca pasa de 60 ni corta una palabra', () => {
    const names = ['A'.repeat(21), 'A'.repeat(22), 'Panadería y Pastelería La Esperanza de Tlalpan', 'Ñandú Café ☕️🥐 Especialidad', '🥐'.repeat(30), 'Abarrotes “El Güero” de la Colonia Álamos Segunda Sección']
    for (const type of ['stamps', 'coupon', 'cashback', 'discount']) {
      for (const [points, thr] of [[0, 5], [4, 5], [5, 5], [2, null]] as const) {
        for (const name of names) {
          const t = defaultNearbyText({ cardType: type, points, rewardThreshold: thr, businessName: name, discountText: '10 % de descuento en bebidas calientes y frías' })
          expect(t.length, `${type}/${name}: ${t}`).toBeLessThanOrEqual(NEARBY_MESSAGE_MAX)
          expect(t.startsWith('Estás cerca de ') || t.startsWith('Estás muy cerca.')).toBe(true)
          expect(t).not.toMatch(/[{}]/)
        }
      }
    }
    expect(stamps(0, 5, 'Panadería y Pastelería La Esperanza de Tlalpan')).toBe('Estás muy cerca. ¡Pasa por tu sello!')
    expect(stamps(0, 5, 'A'.repeat(24))).toBe(`Estás cerca de ${'A'.repeat(24)}. ¡Pasa por tu sello!`) // 60 exactos caben
    expect(stamps(0, 5, 'A'.repeat(25))).toBe('Estás muy cerca. ¡Pasa por tu sello!')
  })
  it('descuento con texto largo: baja a "descuento", luego quita el nombre', () => {
    const long = '10 % de descuento en bebidas calientes y frías todo el día'
    expect(defaultNearbyText({ cardType: 'discount', points: 0, rewardThreshold: null, businessName: 'Café Luna', discountText: long })).toBe('Estás cerca de Café Luna. Tu descuento te espera')
    // el texto del descuento tiene prioridad sobre el nombre: sin nombre pero fiel al descuento
    expect(defaultNearbyText({ cardType: 'discount', points: 0, rewardThreshold: null, businessName: 'Café Luna', discountText: '15 % de descuento en todo' })).toBe('Estás muy cerca. Tu 15 % de descuento en todo te espera')
  })
  it('texto propio con variables, mismo render de los avisos', () => {
    expect(nearbyText('Te faltan {faltan} para {premio}', ctx, { cardType: 'stamps', points: 2, rewardThreshold: 5 })).toBe('Te faltan 3 sellos para Café gratis')
  })
  it('{negocio} en texto propio: se rellena con el nombre real', () => {
    expect(nearbyText('Te esperamos en {negocio}', { ...ctx, businessName: 'Café Luna' }, { cardType: 'stamps', points: 2, rewardThreshold: 5 })).toBe('Te esperamos en Café Luna')
    expect(nearbyText('Te esperamos en {negocio}', { ...ctx, cardType: 'cashback', businessName: 'Café Luna' }, { cardType: 'cashback', points: 0, rewardThreshold: null })).toBe('Te esperamos en Café Luna')
    expect(nearbyMessageProblem('Te esperamos en {negocio}', 'cashback')).toBeNull()
    expect(nearbyMessageProblem('Te esperamos en {negocio}', 'gift')).toMatch(/no admite/)
  })
  it('texto propio con {negocio} que pasa de 60 ya relleno: se avisa al dueño y en el pase va el de omisión (sin nombre)', () => {
    const big = { ...ctx, businessName: 'Panadería y Pastelería La Esperanza de Tlalpan' }
    const msg = 'Pasa hoy a {negocio} y llévate algo rico para ti'
    expect(msg.length).toBeLessThanOrEqual(60)
    expect(nearbyMessageProblem(msg, 'stamps', big)).toMatch(/nombre de tu negocio.*mide \d+ caracteres.*60/)
    expect(nearbyMessageProblem(msg, 'stamps', { ...big, businessName: 'Café Luna' })).toBeNull()
    expect(nearbyText(msg, big, { cardType: 'stamps', points: 0, rewardThreshold: 5 })).toBe('Estás muy cerca. ¡Pasa por tu sello!')
    expect(nearbyText(msg, { ...big, businessName: '' }, { cardType: 'stamps', points: 0, rewardThreshold: 5 })).toBe('Estás muy cerca. ¡Pasa por tu sello!') // negocio vacío: nunca un hueco
  })
  it('texto propio sin {negocio} que pasa de 60 al rellenarse: lo mismo', () => {
    const long = { ...ctx, rewardDescription: 'Un premio con un nombre larguísimo que no cabe en la pantalla de bloqueo' }
    expect(nearbyMessageProblem('Te faltan {faltan} para {premio}', 'stamps', long)).toMatch(/máximo es 60/)
    expect(nearbyText('Te faltan {faltan} para {premio}', long, { cardType: 'stamps', points: 2, rewardThreshold: 5 })).toBe('Estás cerca de Café. ¡Pasa por tu sello!')
    expect(nearbyMessageProblem('Texto sin variables', 'stamps', long)).toBeNull()
  })
  it('variable que la tarjeta no puede llenar → texto por omisión (nunca un hueco)', () => {
    const noGoal = { ...ctx, rewardThreshold: null }
    expect(nearbyText('Te faltan {faltan}', noGoal, { cardType: 'stamps', points: 2, rewardThreshold: null })).toBe('Estás cerca de Café. ¡Pasa a sumar puntos!')
    expect(nearbyText('Vence {vence}', ctx, { cardType: 'stamps', points: 2, rewardThreshold: 5 })).toBe('Estás cerca de Café. ¡Pasa por tu sello!') // {vence} no es de sellos
    expect(nearbyText('Tu cupón vence {vence}', { ...ctx, cardType: 'coupon', usesLeft: 1, expiresText: null }, { cardType: 'coupon', points: 0, rewardThreshold: null, hasExpiry: false })).toBe('Estás cerca de Café. Tu cupón sigue vigente')
    expect(nearbyText('Vence {vence}', { ...ctx, cardType: 'coupon', usesLeft: 1, expiresText: '31 dic 2026' }, { cardType: 'coupon', points: 0, rewardThreshold: null, hasExpiry: true })).toBe('Vence 31 dic 2026')
  })
  it('no deja pasar el nombre del cliente ni importes aunque se escriban a mano', () => {
    expect(nearbyText('Hola {nombre}', ctx, { cardType: 'stamps', points: 2, rewardThreshold: 5 })).toBe('Estás cerca de Café. ¡Pasa por tu sello!')
    expect(nearbyMessageProblem('Hola {nombre}', 'stamps')).toMatch(/\{nombre\}/)
    expect(nearbyMessageProblem('Saldo {saldo}', 'cashback')).toMatch(/\{saldo\}/)
    expect(nearbyMessageProblem('Te faltan {faltan}', 'stamps')).toBeNull()
    expect(nearbyMessageProblem('Texto sin variables', 'cashback')).toBeNull()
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
    expect(nearbyForPass(on, card(), ctx)).toEqual({ configured: true, location: { latitude: 19.4326, longitude: -99.1332, text: 'Estás cerca de Café. ¡Pasa por tu sello!' } })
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
