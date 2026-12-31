import { describe, it, expect } from 'vitest'
import { publicTenantConfig, redactTenantConfig, redactTenant, mergePaymentsConfig, SECRET_KEY_PATTERN } from '../lib/tenant-config.js'

const TOKEN = 'APP_USR-1234567890-abcdef-SECRETTAIL'
const config = {
  meta: { title: 'Xalli', description: 'Café', ogImage: 'https://x/y.png', internalNote: 'no' },
  branding: { primaryColor: '#111111', secondaryColor: '#222222', logoUrl: '/api/x.png', apiKey: 'k' },
  contact: { phone: '5512345678', whatsapp: '55', address: 'Calle 1', hours: '9-5', email: 'a@b.invalid', secretPhone: 'x' },
  social: { instagram: 'xalli', facebook: 'https://facebook.com/x', tiktok: 't', website: 'https://x.invalid' },
  modules: { pos: true, loyalty: true, cashSessions: false, weirdObject: { a: 1 }, text: 'no' },
  weekStart: 1,
  cashierDiscountMaxPercent: 20,
  payments: { pointTerminalId: 'NEWLAND_N950__X', pointAccessToken: TOKEN, mercadoPagoAccessToken: 'APP_USR-online-0000-1111' },
  demo: true, futureSecret: 'future-secret-0000-CANARY-9012', webhookSecret: 'whsec_1', nested: { password: 'p', ok: 1 },
}

describe('publicTenantConfig: lista blanca', () => {
  const pub = publicTenantConfig(config)
  it('solo salen las claves conocidas y nada que parezca credencial', () => {
    expect(Object.keys(pub).sort()).toEqual(['branding', 'contact', 'meta', 'modules', 'payments', 'social', 'weekStart'])
    const text = JSON.stringify(pub)
    for (const leak of ['APP_USR', 'NEWLAND', 'SECRETTAIL', 'future-secret-0000-CANARY-9012', 'whsec_1', 'internalNote', 'weirdObject', '"demo"', 'apiKey', 'secretPhone', 'password']) expect(text).not.toContain(leak)
    expect(pub.modules).toEqual({ pos: true, loyalty: true, cashSessions: false })
    expect(pub.payments).toEqual({ pointEnabled: true, mercadoPagoEnabled: false })
    // The cashier discount limit is for the logged-in POS (GET /api/admin/profile), never for public pages.
    expect(text).not.toContain('cashierDiscountMaxPercent')
  })
  it('conserva lo que usa la web pública y el POS', () => {
    expect(pub.meta).toEqual({ title: 'Xalli', description: 'Café', ogImage: 'https://x/y.png' })
    expect(pub.branding).toEqual({ primaryColor: '#111111', secondaryColor: '#222222', logoUrl: '/api/x.png' })
    expect((pub.contact as any).whatsapp).toBe('55')
    expect((pub.social as any).facebook).toBe('https://facebook.com/x')
    expect(pub.weekStart).toBe(1)
  })
  it('Point requiere token y terminal; tienda sin payments o config inválida no falla', () => {
    expect(publicTenantConfig({ payments: { pointTerminalId: 'terminal', pointAccessToken: '' } }).payments).toEqual({ pointEnabled: false, mercadoPagoEnabled: false })
    expect(publicTenantConfig({ payments: { pointTerminalId: ' ', pointAccessToken: 'token' } }).payments).toEqual({ pointEnabled: false, mercadoPagoEnabled: false })
    for (const bad of [{}, null, undefined, 'x', [], { payments: 'x', modules: [], meta: 3 }]) {
      const r = publicTenantConfig(bad)
      expect(r.payments).toEqual({ pointEnabled: false, mercadoPagoEnabled: false })
      expect(r.modules).toEqual({})
    }
  })
  it('ninguna clave de la respuesta pública coincide con el patrón de secretos', () => {
    const keys: string[] = []
    const walk = (v: unknown) => { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { keys.push(k); walk(x) } }
    walk(pub)
    expect(keys.filter((k) => SECRET_KEY_PATTERN.test(k))).toEqual([])
  })
})

describe('redactTenantConfig', () => {
  const out = redactTenantConfig(config)
  it('no devuelve ningún token ni valor con forma de credencial', () => {
    const text = JSON.stringify(out)
    for (const leak of [TOKEN, 'APP_USR-online', 'future-secret-0000-CANARY-9012', 'whsec_1', '"k"', '"p"']) expect(text).not.toContain(leak)
  })
  it('dice si hay token y sus últimos 4 caracteres', () => {
    expect(out.payments).toEqual({
      hasMercadoPagoAccessToken: true, mercadoPagoAccessTokenHint: '1111',
      hasPointAccessToken: true, pointAccessTokenHint: 'TAIL', pointTerminalId: 'NEWLAND_N950__X',
    })
  })
  it('un token corto no da pista; sin payments todo es falso', () => {
    expect(redactTenantConfig({ payments: { pointAccessToken: 'abc' } }).payments).toMatchObject({ hasPointAccessToken: true, pointAccessTokenHint: null })
    expect(redactTenantConfig({}).payments).toEqual({ hasMercadoPagoAccessToken: false, mercadoPagoAccessTokenHint: null, hasPointAccessToken: false, pointAccessTokenHint: null, pointTerminalId: '' })
    expect(redactTenantConfig(null).payments).toBeDefined()
  })
  it('conserva el resto de la configuración', () => {
    expect((out.branding as any).primaryColor).toBe('#111111')
    expect(out.modules).toEqual(config.modules)
    expect((out.nested as any).ok).toBe(1)
  })
  it('redactTenant devuelve columnas explícitas', () => {
    const r = redactTenant({ id: '1', slug: 's', customDomain: null, name: 'n', giro: 'other', config, createdAt: new Date(0), extra: 'x' } as any)
    expect(Object.keys(r).sort()).toEqual(['config', 'createdAt', 'customDomain', 'giro', 'id', 'name', 'slug'])
  })
})

describe('mergePaymentsConfig: guardar sin token conserva el guardado', () => {
  const stored = { pointAccessToken: 'OLD-POINT', mercadoPagoAccessToken: 'OLD-MP', pointTerminalId: 'T1', other: 'kept' }
  it('sin payments, o payments vacío o sin tokens: no cambia nada', () => {
    for (const inc of [undefined, null, 'x', {}, { pointAccessToken: undefined, mercadoPagoAccessToken: '' }, { pointAccessToken: '   ' }]) expect(mergePaymentsConfig(stored, inc)).toEqual(stored)
  })
  it('un token nuevo reemplaza solo ese token', () => {
    expect(mergePaymentsConfig(stored, { pointAccessToken: ' NEW ' })).toEqual({ ...stored, pointAccessToken: 'NEW' })
  })
  it('null quita el token; terminal vacía la quita; terminal nueva reemplaza', () => {
    expect(mergePaymentsConfig(stored, { pointAccessToken: null })).toEqual({ mercadoPagoAccessToken: 'OLD-MP', pointTerminalId: 'T1', other: 'kept' })
    expect(mergePaymentsConfig(stored, { pointTerminalId: '' })).not.toHaveProperty('pointTerminalId')
    expect(mergePaymentsConfig(stored, { pointTerminalId: 'T2' })).toMatchObject({ pointTerminalId: 'T2', pointAccessToken: 'OLD-POINT' })
  })
  it('tipos raros se ignoran; tienda sin payments y sin datos nuevos queda sin payments', () => {
    expect(mergePaymentsConfig(stored, { pointAccessToken: 123, pointTerminalId: {} })).toEqual(stored)
    expect(mergePaymentsConfig(undefined, {})).toBeUndefined()
    expect(mergePaymentsConfig(undefined, { pointAccessToken: 'N' })).toEqual({ pointAccessToken: 'N' })
  })
})
