import { describe, it, expect, vi } from 'vitest'
vi.mock('@storehub/db', () => ({ db: {} }))
const { publicTenantConfig } = await import('../routes/public.js')

describe('/api/public/info no expone credenciales de pago', () => {
  const config = {
    meta: { title: 'Xalli' }, contact: { phone: '5512345678' }, modules: { pos: true },
    payments: { pointTerminalId: 'NEWLAND_N950__X', pointAccessToken: 'APP_USR-secreto', mercadoPagoAccessToken: '' },
  }
  it('quita los tokens y el id de terminal; deja solo si cada método está configurado', () => {
    const pub = publicTenantConfig(config)
    expect(JSON.stringify(pub)).not.toContain('APP_USR')
    expect(JSON.stringify(pub)).not.toContain('NEWLAND')
    expect(pub.payments).toEqual({ pointEnabled: true, mercadoPagoEnabled: false })
    expect(pub.meta).toEqual({ title: 'Xalli' })
    expect(pub.contact).toEqual({ phone: '5512345678' })
  })
  it('sin payments o con config vacía no falla', () => {
    expect(publicTenantConfig({}).payments).toEqual({ pointEnabled: false, mercadoPagoEnabled: false })
    expect(publicTenantConfig(null).payments).toEqual({ pointEnabled: false, mercadoPagoEnabled: false })
  })
})
