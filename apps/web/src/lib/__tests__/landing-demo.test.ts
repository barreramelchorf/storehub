import { describe, it, expect } from 'vitest'
import {
  DEMO_STORAGE_KEY, JOURNEY, NOT_INSTALLED_REASON, actionBlockedReason, soundLine, stepState, clearSession, errorMessage, formatTimeLeft, installNotice, loadSession, newRequestId,
  pollDelayMs, saveSession, whatsappUrl, demoCardProps,
} from '../landing-demo'

function memory() {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v) }, removeItem: (k: string) => { m.delete(k) } }
}

describe('sesión guardada en el navegador', () => {
  it('guarda y recupera la tarjeta', () => {
    const s = memory()
    expect(saveSession(s, { cardId: 'c1', token: 't1', appleUrl: 'a', googleUrl: null })).toBe(true)
    expect(loadSession(s)).toEqual({ cardId: 'c1', token: 't1', appleUrl: 'a', googleUrl: null })
    clearSession(s)
    expect(loadSession(s)).toBeNull()
  })
  it('un valor dañado se trata como si no hubiera tarjeta', () => {
    const s = memory(); s.setItem(DEMO_STORAGE_KEY, '{no es json')
    expect(loadSession(s)).toBeNull()
    s.setItem(DEMO_STORAGE_KEY, JSON.stringify({ cardId: 1 }))
    expect(loadSession(s)).toBeNull()
  })
  it('sin almacenamiento (modo privado) no truena y avisa que no se guardó', () => {
    expect(loadSession(null)).toBeNull()
    expect(saveSession(null, { cardId: 'c', token: 't', appleUrl: null, googleUrl: null })).toBe(false)
    const broken = { getItem: () => { throw new Error('x') }, setItem: () => { throw new Error('x') }, removeItem: () => { throw new Error('x') } }
    expect(loadSession(broken)).toBeNull()
    expect(saveSession(broken, { cardId: 'c', token: 't', appleUrl: null, googleUrl: null })).toBe(false)
    expect(() => clearSession(broken)).not.toThrow()
  })
})

describe('tiempo restante', () => {
  it('formatea horas y minutos', () => {
    expect(formatTimeLeft(24 * 60)).toBe('24 h')
    expect(formatTimeLeft(23 * 60 + 41)).toBe('23 h 41 min')
    expect(formatTimeLeft(45)).toBe('45 min')
    expect(formatTimeLeft(0)).toBe('menos de 1 min')
    expect(formatTimeLeft(-5)).toBe('menos de 1 min')
  })
})

describe('consulta del estado', () => {
  it('rápida mientras instala, lenta después, y espaciada cuando ya está instalada', () => {
    expect(pollDelayMs('no', 0)).toBe(4000)
    expect(pollDelayMs('unknown', 119_000)).toBe(4000)
    expect(pollDelayMs('no', 121_000)).toBe(10_000)
    expect(pollDelayMs('yes', 0)).toBe(30_000)
  })
  it('no rebasa el límite de lecturas por hora (600) en ningún caso', () => {
    // Worst case in one hour: 2 minutes at 4 s, then every 10 s (installed cards poll even less).
    const firstTwoMinutes = 120_000 / 4000
    const rest = (3600_000 - 120_000) / 10_000
    expect(firstTwoMinutes + rest).toBeLessThan(600)
  })
})

describe('mensajes de instalación', () => {
  it('iPhone sin la tarjeta instalada: lo dice y apaga los botones con el texto pedido', () => {
    expect(installNotice({ platform: 'apple', installed: 'no', wasInstalled: false }).tone).toBe('warn')
    expect(actionBlockedReason({ installed: 'no' })).toBe('Agrega la tarjeta a tu celular primero.')
    expect(NOT_INSTALLED_REASON).toBe('Agrega la tarjeta a tu celular primero.')
  })
  it('instalada (yes) o sin confirmar (unknown, abrió el enlace de Google): no se apaga nada', () => {
    expect(actionBlockedReason({ installed: 'yes' })).toBeNull()
    expect(actionBlockedReason({ installed: 'unknown' })).toBeNull()
  })
  it('si la quitó de la billetera, se lo dice', () => {
    const n = installNotice({ platform: 'apple', installed: 'no', wasInstalled: true })
    expect(n.tone).toBe('warn')
    expect(n.text).toMatch(/quitaste/)
  })
  it('Android con el enlace abierto y sin confirmación: espera, no acusa', () => {
    expect(installNotice({ platform: 'google', installed: 'unknown', wasInstalled: false }).tone).toBe('wait')
  })
})

describe('línea de avisos con sonido (solo Android)', () => {
  it('Android muestra cuántos quedan, en singular y plural', () => {
    expect(soundLine('google', 3)).toBe('Te quedan 3 avisos con sonido hoy.')
    expect(soundLine('google', 1)).toBe('Te quedan 1 aviso con sonido hoy.')
  })
  it('al pasar el límite lo explica sin tecnicismos y dice que igual llegan a la tarjeta', () => {
    const t = soundLine('google', 0)!
    expect(t).toMatch(/Ya usaste los 3 avisos con sonido de hoy/)
    expect(t).toMatch(/llegan a tu tarjeta sin sonido/)
    expect(t).not.toMatch(/API|PATCH|cuota|quota|callback/i)
  })
  it('iPhone y computadora no ven nada (no hay ese límite en Apple)', () => {
    expect(soundLine('apple', 3)).toBeNull()
    expect(soundLine('apple', 0)).toBeNull()
    expect(soundLine('other', 2)).toBeNull()
  })
})

describe('tarjeta de la demo (PassPreview, la misma del panel)', () => {
  const cfg = { available: true, businessName: 'Café Demo StoreHub', goal: 5, rewardDescription: 'Café de cortesía', programName: 'Tarjeta de sellos',
    programBranding: { bgColor: '#7C4A2D' }, tenantBranding: { primaryColor: '#7C4A2D' } }
  it('usa el programa y los colores de la tienda demo y los puntos de la tarjeta', () => {
    expect(demoCardProps(cfg, 7)).toEqual({ businessName: 'Café Demo StoreHub', programName: 'Tarjeta de sellos', programBranding: { bgColor: '#7C4A2D' },
      tenantBranding: { primaryColor: '#7C4A2D' }, samplePoints: 7, rewardThreshold: 5, rewardDescription: 'Café de cortesía' })
  })
  it('sin configuración (API caída) usa valores neutros y no falla', () => {
    expect(demoCardProps(null, 0)).toMatchObject({ businessName: 'Tu negocio', programBranding: {}, tenantBranding: {}, rewardThreshold: 5 })
  })
})

describe('recorrido de 6 pasos (solo Lealtad)', () => {
  const base = {
    cardId: 'c', points: 0, goal: 5, prizeReady: false, prizes: 0, rewardDescription: 'Café', canVisit: true, winAdd: 5, canWin: true, canRedeem: false,
    stampsLeft: 15, prizesLeft: 3, redeemsLeft: 3, installed: 'yes' as const, iphone: true, android: false,
    notices: { birthday: { used: false, canSend: true }, inactive: { used: false, canSend: true, days: 30 }, offer: { sent: 0, left: 6, canSend: true } },
    noticesLast24h: 0, soundsLeft: 3, androidMaySkipSound: false, expiresAt: '', minutesLeft: 1440, appleUrl: null, googleUrl: null,
  }
  it('el orden y los botones son los pedidos', () => {
    expect(JOURNEY.map((s) => s.title)).toEqual(['Suma una visita', 'Gana tu premio', 'Canjéalo', 'Recibe una oferta', 'Tu cumpleaños', 'Te extrañamos'])
    expect(JOURNEY.map((s) => s.button)).toEqual(['Simular una visita', '🎁 Ganar mi premio', 'Canjear premio', 'Mandar una oferta', 'Mandar aviso de cumpleaños', 'Mandar aviso de "Te extrañamos"'])
  })
  it('debajo de cada uno, cómo funciona en un negocio real, con los días del programa', () => {
    const how = Object.fromEntries(JOURNEY.map((s) => [s.key, s.how(45)]))
    expect(how.offer).toBe('Tú escribes la oferta y la mandas a todos tus clientes desde tu panel.')
    expect(how.birthday).toBe('En tu negocio llega solo, el día de su cumpleaños, a la hora que elijas.')
    expect(how.inactive).toBe('Llega solo cuando un cliente lleva 45 días sin venir.')
  })
  it('nada del recorrido menciona ni depende del punto de venta', () => {
    const all = JOURNEY.map((s) => `${s.title} ${s.button} ${s.how(30)}`).join(' ')
    expect(all).not.toMatch(/punto de venta|\bPOS\b|\bventa|\bcobr|\bcaja\b|ticket/i)
  })
  it('sin instalar: todos los botones apagados con la misma razón', () => {
    for (const s of JOURNEY) expect(stepState(s.key, { ...base, installed: 'no' })).toEqual({ disabled: true, reason: 'Agrega la tarjeta a tu celular primero.' })
  })
  it('instalada y recién creada: todo encendido menos canjear (primero hay que ganar el premio)', () => {
    for (const s of JOURNEY) {
      const st = stepState(s.key, base)
      expect(st.disabled, s.key).toBe(s.key === 'redeem')
    }
    expect(stepState('redeem', base).reason).toBe('Gana tu premio primero.')
  })
  it('con premio sin canjear: canjear y ganar otra ronda encendidos, visita apagada con explicación', () => {
    const c = { ...base, points: 5, prizeReady: true, prizes: 1, canVisit: false, canRedeem: true }
    expect(stepState('redeem', c).disabled).toBe(false)
    expect(stepState('win', c).disabled).toBe(false)
    expect(stepState('visit', c).disabled).toBe(true)
  })
  it('cumpleaños y "Te extrañamos" ya enviados: apagados con "Ya lo probaste."', () => {
    const c = { ...base, notices: { ...base.notices, birthday: { used: true, canSend: false }, inactive: { used: true, canSend: false, days: 30 } } }
    expect(stepState('birthday', c)).toEqual({ disabled: true, reason: 'Ya lo probaste.' })
    expect(stepState('inactive', c)).toEqual({ disabled: true, reason: 'Ya lo probaste.' })
    expect(stepState('offer', c).disabled).toBe(false)
  })
  it('sin ofertas de ejemplo por mandar: apagada', () => {
    expect(stepState('offer', { ...base, notices: { ...base.notices, offer: { sent: 6, left: 0, canSend: false } } }).disabled).toBe(true)
  })
  it('con 3 premios ganados, "Ganar mi premio" se apaga (sigue habiendo tope)', () => {
    expect(stepState('win', { ...base, canWin: false }).disabled).toBe(true)
  })
})

describe('textos y errores en español', () => {
  it('cada error tiene un mensaje claro, sin códigos', () => {
    expect(errorMessage(0, null)).toMatch(/conectar/)
    expect(errorMessage(410, null)).toMatch(/caducó/)
    expect(errorMessage(404, null)).toMatch(/No encontramos/)
    expect(errorMessage(503, null)).toMatch(/no está disponible/)
    expect(errorMessage(429, { message: 'Demasiadas solicitudes. Intenta de nuevo en 5 minutos.' })).toMatch(/5 minutos/)
    expect(errorMessage(429, null)).toMatch(/Espera/)
    expect(errorMessage(409, { error: 'Aún no completas tus sellos.' })).toBe('Aún no completas tus sellos.')
    expect(errorMessage(500, null)).toMatch(/Algo salió mal/)
  })
})

describe('requestId', () => {
  it('es un UUID v4 distinto cada vez', () => {
    const a = newRequestId(); const b = newRequestId()
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(a).not.toBe(b)
  })
})

describe('whatsappUrl', () => {
  it('acepta 10 dígitos, con 52 y con 521, con espacios y guiones', () => {
    expect(whatsappUrl('55 1234 5678', 'Hola')).toBe('https://wa.me/525512345678?text=Hola')
    expect(whatsappUrl('+52 55-1234-5678', 'Hola')).toBe('https://wa.me/525512345678?text=Hola')
    expect(whatsappUrl('5215512345678', 'Hola')).toBe('https://wa.me/525512345678?text=Hola')
  })
  it('codifica el mensaje', () => {
    expect(whatsappUrl('5512345678', 'Hola, quiero más información')).toContain('text=Hola%2C%20quiero%20m%C3%A1s%20informaci%C3%B3n')
  })
  it('sin número válido no hay botón', () => {
    expect(whatsappUrl(undefined, 'x')).toBeNull()
    expect(whatsappUrl('', 'x')).toBeNull()
    expect(whatsappUrl('123', 'x')).toBeNull()
    expect(whatsappUrl('abc', 'x')).toBeNull()
  })
})

describe('paso de la computadora al celular (QR)', () => {
  const id = '3f1c2d4e-1111-4222-8333-444455556666'
  const token = 'abcdefghijklmnopqrstuvwxyzABCDEF0123456789_-'
  it('ida y vuelta del fragmento', async () => {
    const { handoffHash, parseHandoff } = await import('../landing-demo')
    expect(parseHandoff(handoffHash({ cardId: id, token }))).toEqual({ cardId: id, token })
  })
  it('rechaza fragmentos mal formados', async () => {
    const { parseHandoff } = await import('../landing-demo')
    for (const h of ['', '#demo', '#demo=', '#demo=x.y', `#demo=${id}.corto`, `#other=${id}.${token}`, `#demo=${id}.${token}<script>`]) expect(parseHandoff(h)).toBeNull()
  })
})

describe('textos de privacidad (exactos)', () => {
  it('dicen que se borra de nuestros sistemas y que en el celular queda como vencida hasta que la quite el visitante', async () => {
    const { PRIVACY_FORM, PRIVACY_FOOTER, EXPIRY_NOTE } = await import('../landing-demo')
    for (const t of [PRIVACY_FORM(24), PRIVACY_FOOTER, EXPIRY_NOTE]) {
      expect(t).toMatch(/nuestros sistemas/)
      expect(t).toMatch(/vencida hasta que la quites/)
      expect(t).not.toMatch(/se borra sola|borra solo/)
    }
    expect(PRIVACY_FORM(24)).toMatch(/solo tu nombre/)
    expect(PRIVACY_FORM(24)).toMatch(/24 horas/)
  })
  it('la página no promete un borrado que no controlamos', () => {
    const fs = require('node:fs') as typeof import('node:fs')
    for (const f of ['../../components/landing/LandingDemo.tsx', '../../components/landing/LandingPage.tsx']) {
      const src = fs.readFileSync(new URL(f, `file://${__dirname}/`), 'utf8')
      expect(src).not.toMatch(/se borra sola|borra sola/)
    }
  })
})
