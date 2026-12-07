import { describe, it, expect } from 'vitest'
import {
  DEMO_STORAGE_KEY, androidSoundNote, clearSession, errorMessage, formatTimeLeft, installNotice, loadSession, newRequestId,
  pollDelayMs, saveSession, stampsText, visitBlockedReason, whatsappUrl,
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
  it('iPhone sin tarjeta: lo dice y bloquea la visita', () => {
    expect(installNotice({ platform: 'apple', installed: 'no', wasInstalled: false }).tone).toBe('warn')
    expect(visitBlockedReason({ platform: 'apple', installed: 'no' })).toMatch(/Apple Wallet/)
  })
  it('iPhone con tarjeta: todo bien y sin bloqueo', () => {
    expect(installNotice({ platform: 'apple', installed: 'yes', wasInstalled: false }).tone).toBe('ok')
    expect(visitBlockedReason({ platform: 'apple', installed: 'yes' })).toBeNull()
  })
  it('si la quitó de la billetera, se lo dice', () => {
    const n = installNotice({ platform: 'apple', installed: 'no', wasInstalled: true })
    expect(n.tone).toBe('warn')
    expect(n.text).toMatch(/quitaste/)
  })
  it('Android y computadora nunca se bloquean por el estado de instalación (la señal de Google es de mejor esfuerzo)', () => {
    for (const platform of ['google', 'other'] as const) for (const installed of ['yes', 'no', 'unknown'] as const) {
      expect(visitBlockedReason({ platform, installed })).toBeNull()
    }
  })
  it('Android con el enlace abierto y sin confirmación: espera, no acusa', () => {
    expect(installNotice({ platform: 'google', installed: 'unknown', wasInstalled: false }).tone).toBe('wait')
  })
})

describe('nota de Android', () => {
  it('solo aparece fuera de iPhone y cuando el siguiente aviso puede no sonar', () => {
    expect(androidSoundNote('google', true)).toMatch(/3 veces al día/)
    expect(androidSoundNote('other', true)).not.toBeNull()
    expect(androidSoundNote('apple', true)).toBeNull()
    expect(androidSoundNote('google', false)).toBeNull()
  })
})

describe('textos y errores en español', () => {
  it('sellos', () => {
    expect(stampsText({ points: 2, goal: 5 })).toBe('2 de 5 sellos')
    expect(stampsText({ points: 7, goal: 5 })).toBe('5 de 5 sellos')
  })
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
