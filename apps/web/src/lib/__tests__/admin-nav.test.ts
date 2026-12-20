import { describe, it, expect } from 'vitest'
import { canAccessNav } from '../admin-nav'

const loyalty = { permission: 'loyalty.manage', alsoPermissions: ['loyalty.scan'], module: 'loyalty' }
const cash = { permission: 'cash.view', pos: true, module: 'cashSessions' }
const sales = { permission: 'sales.delete', pos: true }
const users = { permission: 'users.manage' }
const admin = ['loyalty.manage', 'loyalty.scan', 'cash.view', 'sales.delete', 'users.manage']

describe('canAccessNav (M-6: abrir una sección por URL)', () => {
  it('Lealtad exige que la tienda la tenga: ausente, apagada, texto "true" o sin modules la cierran', () => {
    for (const config of [{}, null, { modules: {} }, { modules: { pos: true } }, { modules: { loyalty: false } }, { modules: { loyalty: 'true' } }]) {
      expect(canAccessNav(loyalty, admin, config, true), JSON.stringify(config)).toBe(false)
    }
    expect(canAccessNav(loyalty, admin, { modules: { loyalty: true } }, true)).toBe(true)
  })
  it('Lealtad apagada pero con datos (el servidor dice loyaltyReadOnly): la sección abre; una tienda que nunca la tuvo, no', () => {
    const off = { modules: { pos: true, loyalty: false } }
    expect(canAccessNav(loyalty, admin, off, true, true)).toBe(true)
    expect(canAccessNav(loyalty, ['loyalty.scan'], off, true, true)).toBe(true)
    expect(canAccessNav(loyalty, admin, off, true, false)).toBe(false)
    expect(canAccessNav(loyalty, admin, { modules: { pos: true } }, true)).toBe(false)
    // The read-only flag opens Loyalty only; it does not open other sections nor skip the permission.
    expect(canAccessNav(loyalty, ['sales.delete'], off, true, true)).toBe(false)
    expect(canAccessNav(sales, admin, { modules: { pos: false, loyalty: false } }, true, true)).toBe(false)
  })
  it('un cajero con solo loyalty.scan entra a Lealtad si la tienda la tiene, y no si no', () => {
    expect(canAccessNav(loyalty, ['loyalty.scan'], { modules: { loyalty: true } }, true)).toBe(true)
    expect(canAccessNav(loyalty, ['loyalty.scan'], { modules: { pos: true } }, true)).toBe(false)
  })
  it('sin permiso no entra aunque la tienda tenga el producto', () => {
    expect(canAccessNav(loyalty, ['sales.delete'], { modules: { loyalty: true } }, true)).toBe(false)
  })
  it('mientras la configuración no ha llegado no se esconde nada por producto (recargar no rebota)', () => {
    expect(canAccessNav(loyalty, admin, undefined, false)).toBe(true)
    expect(canAccessNav(loyalty, ['sales.delete'], undefined, false)).toBe(false)
  })
  it('POS: una tienda de solo Lealtad no entra a secciones de POS; sin la clave pos (tienda antigua) sí', () => {
    expect(canAccessNav(sales, admin, { modules: { pos: false, loyalty: true } }, true)).toBe(false)
    expect(canAccessNav(sales, admin, {}, true)).toBe(true)
  })
  it('las secciones generales no dependen del producto', () => {
    for (const config of [{}, { modules: { pos: false, loyalty: true } }, { modules: { pos: true } }]) expect(canAccessNav(users, admin, config, true)).toBe(true)
  })
  it('Caja sigue el interruptor propio de la tienda, como ya hacía el menú', () => {
    expect(canAccessNav(cash, admin, { modules: { pos: true, cashSessions: true } }, true)).toBe(true)
    expect(canAccessNav(cash, admin, { modules: { pos: true } }, true)).toBe(false)
  })
})
