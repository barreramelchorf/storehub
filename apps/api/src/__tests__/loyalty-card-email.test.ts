import { describe, it, expect } from 'vitest'
import { buildLoyaltyCardEmail } from '../lib/email.js'

const params = { to: 'ana@example.com', customerName: 'Ana López', tenantName: 'Xalli', recoveryUrl: 'https://h/t/xalli/loyalty/recover/abc' }

describe('correo con el enlace de la tarjeta', () => {
  it('sale con el nombre del negocio y la dirección configurada', () => {
    const m = buildLoyaltyCardEmail(params, 'StoreHub <notificaciones@barreramelchorf.top>')
    expect(m.from).toBe('Xalli <notificaciones@barreramelchorf.top>')
    expect(m.subject).toBe('Tu enlace para obtener tu tarjeta de Xalli')
    expect(buildLoyaltyCardEmail(params, 'notificaciones@x.top').from).toBe('Xalli <notificaciones@x.top>')
  })
  it('trae versión en texto plano con el enlace y el mismo mensaje', () => {
    const m = buildLoyaltyCardEmail(params, 'a@b.c')
    expect(m.text).toContain('Hola Ana, recibimos tu solicitud de tu tarjeta de Xalli.')
    expect(m.text).toContain('Recibes este correo porque pediste tu tarjeta en Xalli.')
    expect(m.text).toContain(params.recoveryUrl)
    expect(m.html).toContain('Obtener mi tarjeta')
    expect(m.html).not.toContain('StoreHub')
  })
  it('un nombre con caracteres raros no rompe el remitente ni el HTML', () => {
    const m = buildLoyaltyCardEmail({ ...params, tenantName: 'Café "La <Esquina>"\r\nBcc: x@y.z', customerName: '<b>Eve</b>' }, 'a@b.c')
    expect(m.from).toBe('Café La EsquinaBcc: x@y.z <a@b.c>')
    expect(m.from).not.toMatch(/[\r\n]/)
    expect(m.html).toContain('&lt;b&gt;Eve&lt;/b&gt;')
    expect(m.html).not.toContain('<b>Eve</b>')
  })
})
