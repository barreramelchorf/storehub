import { describe, it, expect, vi } from 'vitest'
vi.mock('@storehub/db', () => ({ db: {} }))
const { publicTenantConfig } = await import('../routes/public.js')

describe('/api/public/info no expone credenciales de pago', () => {
  const config = {
    meta: { title: 'Xalli' }, contact: { phone: '5512345678' }, modules: { pos: true },
    payments: { pointTerminalId: 'NEWLAND_N950__X', pointAccessToken: 'APP_USR-secreto', mercadoPagoAccessToken: 'APP_USR-online' },
  }
  it('quita los tokens y el id de terminal; Point conserva su disponibilidad y checkout sigue contenido', () => {
    const pub = publicTenantConfig(config)
    expect(JSON.stringify(pub)).not.toContain('APP_USR')
    expect(JSON.stringify(pub)).not.toContain('NEWLAND')
    expect(pub.payments).toEqual({ pointEnabled: true, mercadoPagoEnabled: false })
    expect(pub.meta).toEqual({ title: 'Xalli' })
    expect(pub.contact).toEqual({ phone: '5512345678' })
  })
  it('Point requiere token y terminal; sin payments o con config vacía no falla', () => {
    expect(publicTenantConfig({ payments: { pointTerminalId: 'terminal', pointAccessToken: '' } }).payments).toEqual({ pointEnabled: false, mercadoPagoEnabled: false })
    expect(publicTenantConfig({ payments: { pointTerminalId: ' ', pointAccessToken: 'token' } }).payments).toEqual({ pointEnabled: false, mercadoPagoEnabled: false })
    expect(publicTenantConfig({}).payments).toEqual({ pointEnabled: false, mercadoPagoEnabled: false })
    expect(publicTenantConfig(null).payments).toEqual({ pointEnabled: false, mercadoPagoEnabled: false })
  })
})
