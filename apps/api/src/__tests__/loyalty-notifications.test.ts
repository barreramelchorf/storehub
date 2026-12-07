import { describe, it, expect } from 'vitest'
import { resolveNotifications, renderNotification, nextNoticeValue, DEFAULT_NOTIFICATIONS, loyaltyProgramSchema, displayFirstName } from '@storehub/schemas'

const ctx = { customerName: 'Ana López', businessName: 'Café Demo', points: 3, rewardThreshold: 10, rewardDescription: 'Café gratis' }

describe('avisos de lealtad', () => {
  it('sin configuración: compra, premio y canje encendidos; cumpleaños y última visita apagados', () => {
    const n = resolveNotifications({})
    expect([n.earn.enabled, n.prize.enabled, n.redeem.enabled, n.birthday.enabled, n.inactive.enabled]).toEqual([true, true, true, false, false])
    // Programs saved before the redeem notice existed get it on with the default text.
    expect(resolveNotifications({ earn: { enabled: false, message: 'x' } }).redeem).toEqual(DEFAULT_NOTIFICATIONS.redeem)
    expect(renderNotification(n.redeem.message, { ...ctx, points: 6 })).toBe('¡Disfruta tu Café gratis! Llevas 6 de 10 sellos para el siguiente.')
    expect(n.inactive.days).toBe(30)
    expect(resolveNotifications(null)).toEqual(DEFAULT_NOTIFICATIONS)
  })
  it('mensaje vacío usa el predeterminado; lo demás se respeta', () => {
    const n = resolveNotifications({ earn: { enabled: false, message: '  ' }, inactive: { enabled: true, days: 45, message: 'Hola {nombre}' } })
    expect(n.earn).toEqual({ enabled: false, message: DEFAULT_NOTIFICATIONS.earn.message })
    expect(n.inactive).toEqual({ enabled: true, days: 45, message: 'Hola {nombre}' })
  })
  it('variables: nombre (solo el primero), negocio, progreso, faltan, premio', () => {
    expect(renderNotification('{nombre} en {negocio}: {progreso}, faltan {faltan} para {premio}', ctx))
      .toBe('Ana en Café Demo: 3 de 10 sellos, faltan 7 sellos para Café gratis')
    expect(renderNotification('{faltan}', { ...ctx, points: 9 })).toBe('1 sello')
    expect(renderNotification('{progreso}', { ...ctx, rewardThreshold: 50, points: 12 })).toBe('12 de 50 puntos')
    expect(renderNotification('{progreso} {premio}', { ...ctx, rewardThreshold: null, rewardDescription: null, points: 12 })).toBe('12 puntos tu premio')
    expect(renderNotification('Hola {desconocida}', ctx)).toBe('Hola {desconocida}')
  })
  it('el programa valida los avisos (días 7..365, mensaje máx. 150)', () => {
    const base = { name: 'P' }
    expect(loyaltyProgramSchema.safeParse({ ...base, notifications: { inactive: { enabled: true, days: 3, message: 'x' } } }).success).toBe(false)
    expect(loyaltyProgramSchema.safeParse({ ...base, notifications: { earn: { enabled: true, message: 'x'.repeat(151) } } }).success).toBe(false)
    expect(loyaltyProgramSchema.parse(base).notifications).toEqual({})
  })
  it('el valor guardado siempre cambia entre visitas (iOS solo avisa si el valor cambia)', () => {
    expect(nextNoticeValue(null, 'Gracias')).toBe('Gracias')
    const second = nextNoticeValue('Gracias', 'Gracias')
    expect(second).not.toBe('Gracias')
    expect(second.trim()).toBe('Gracias\u200B'.trim())
    expect(nextNoticeValue(second, 'Gracias')).toBe('Gracias')
    expect(nextNoticeValue('Llevas 3', 'Llevas 4')).toBe('Llevas 4')
  })
  it('{nombre}: ANA y ana salen como Ana; un nombre con mayúsculas mezcladas se respeta', () => {
    expect(displayFirstName('ANA LÓPEZ')).toBe('Ana')
    expect(displayFirstName('ana lópez')).toBe('Ana')
    expect(displayFirstName('ÁNGEL')).toBe('Ángel')
    expect(displayFirstName('éRIKA')).toBe('éRIKA') // mixed case: left as typed
    expect(displayFirstName('McDonald Ruiz')).toBe('McDonald')
    expect(displayFirstName('ana-maría paz')).toBe('Ana-María')
    expect(displayFirstName('Fernando Barrera Melchor')).toBe('Fernando')
    expect(displayFirstName('  ñoño ')).toBe('Ñoño')
    expect(renderNotification('¡Hola, {nombre}!', { ...ctx, customerName: 'JOSÉ PÉREZ' })).toBe('¡Hola, José!')
  })
})
