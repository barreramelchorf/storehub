import { describe, it, expect, vi } from 'vitest'

// campaigns.ts imports the database module; nothing here queries it (the URL points nowhere).
vi.hoisted(() => { process.env.DATABASE_URL = 'postgres://nobody:nobody@127.0.0.1:1/none' })
import {
  DEMO_MAX_NOTICES_PER_CARD, DEMO_MAX_OFFERS, DEMO_MIN_GAP_MS, DEMO_OFFERS, GOOGLE_SOUNDS_PER_DAY,
  canSendNotice, canWin, demoMaxEarned, offerVariant, soundsLeft, winAmount, androidMaySkipSound,
} from '../lib/loyalty/demo-logic.js'
import { renderCampaignMessage } from '../lib/loyalty/campaigns.js'
import { renderNotification, resolveNotifications } from '@storehub/schemas'

const now = new Date('2026-12-07T12:00:00Z')
const idle = { earned: 0, noticesTotal: 0, lastNoticeAt: null as Date | null }
const none = { ...idle, birthday: 0, inactive: 0, offer: 0 }

describe('"Ganar mi premio": llena hasta la meta, no N de más', () => {
  it('suma lo que falta para la siguiente meta (2 de 5 → 3, 0 de 5 → 5, 4 de 5 → 1)', () => {
    expect(winAmount(2, 5)).toBe(3)
    expect(winAmount(0, 5)).toBe(5)
    expect(winAmount(4, 5)).toBe(1)
  })
  it('con un premio sin canjear llena otra ronda (5 → 10; 7 → 10)', () => {
    expect(winAmount(5, 5)).toBe(5)
    expect(winAmount(7, 5)).toBe(3)
    expect(winAmount(10, 5)).toBe(5)
  })
  it('funciona con otra meta del programa', () => {
    expect(winAmount(0, 8)).toBe(8)
    expect(winAmount(3, 8)).toBe(5)
    expect(winAmount(1, 1)).toBe(1)
  })
  it('permite hasta 3 premios en total y se detiene al cuarto', () => {
    expect(canWin({ ...idle, points: 0, goal: 5 })).toEqual({ ok: true, add: 5 })
    expect(canWin({ ...idle, points: 5, goal: 5, earned: 5 })).toEqual({ ok: true, add: 5 })
    expect(canWin({ ...idle, points: 10, goal: 5, earned: 10 })).toEqual({ ok: true, add: 5 }) // the third prize
    expect(canWin({ ...idle, points: 15, goal: 5, earned: 15 })).toEqual({ ok: false, reason: 'max_points' })
    // After redeeming everything the card is at 0 points but already earned 15: no fourth prize.
    expect(canWin({ ...idle, points: 0, goal: 5, earned: 15 })).toEqual({ ok: false, reason: 'max_points' })
  })
  it('con visitas sueltas antes, no se pasa del tope (12 ganados y 2 de 5: sumar 3 llega a 15, justo)', () => {
    expect(canWin({ ...idle, points: 2, goal: 5, earned: 12 })).toEqual({ ok: true, add: 3 })
    expect(canWin({ ...idle, points: 1, goal: 5, earned: 13 })).toEqual({ ok: false, reason: 'max_points' })
  })
  it('el tope por tarjeta sigue existiendo y sigue el tamaño del programa', () => {
    expect(demoMaxEarned(5)).toBe(15)
    expect(demoMaxEarned(8)).toBe(24)
  })
  it('respeta la separación de 3 s y el máximo de avisos en total', () => {
    expect(canWin({ ...idle, points: 0, goal: 5, lastNoticeAt: new Date(now.getTime() - 500), now })).toEqual({ ok: false, reason: 'too_fast', retryAfterMs: DEMO_MIN_GAP_MS - 500 })
    expect(canWin({ ...idle, points: 0, goal: 5, noticesTotal: DEMO_MAX_NOTICES_PER_CARD })).toEqual({ ok: false, reason: 'max_notices' })
  })
})

describe('avisos simulados: topes y rotación', () => {
  it('cumpleaños y "Te extrañamos": una vez por tarjeta', () => {
    expect(canSendNotice('birthday', none, now)).toEqual({ ok: true })
    expect(canSendNotice('birthday', { ...none, birthday: 1 }, now)).toEqual({ ok: false, reason: 'already' })
    expect(canSendNotice('inactive', { ...none, inactive: 1 }, now)).toEqual({ ok: false, reason: 'already' })
    // One does not use up the other.
    expect(canSendNotice('inactive', { ...none, birthday: 1 }, now).ok).toBe(true)
  })
  it('la oferta rota entre los textos y nunca repite el mismo dos veces seguidas', () => {
    expect(DEMO_OFFERS.length).toBeGreaterThanOrEqual(3)
    let prev = ''
    for (let sent = 0; sent < DEMO_MAX_OFFERS; sent++) {
      const d = canSendNotice('offer', { ...none, offer: sent }, now)
      expect(d.ok).toBe(true)
      const text = DEMO_OFFERS[(d as { variant: number }).variant]
      expect(text).not.toBe(prev)
      prev = text
    }
    expect(offerVariant(0)).toBe(0)
    expect(offerVariant(DEMO_OFFERS.length)).toBe(0)
  })
  it('hasta 6 ofertas por tarjeta', () => {
    expect(canSendNotice('offer', { ...none, offer: DEMO_MAX_OFFERS - 1 }, now).ok).toBe(true)
    expect(canSendNotice('offer', { ...none, offer: DEMO_MAX_OFFERS }, now)).toEqual({ ok: false, reason: 'max_offers' })
  })
  it('30 avisos en total y 3 s entre dos avisos', () => {
    expect(canSendNotice('offer', { ...none, noticesTotal: DEMO_MAX_NOTICES_PER_CARD }, now)).toEqual({ ok: false, reason: 'max_notices' })
    expect(canSendNotice('birthday', { ...none, lastNoticeAt: new Date(now.getTime() - 1000) }, now)).toEqual({ ok: false, reason: 'too_fast', retryAfterMs: DEMO_MIN_GAP_MS - 1000 })
  })
  it('el máximo natural de avisos cabe en el tope total (15 visitas + 3 premios por ronda + 3 canjes + 8 simulados ≤ 30)', () => {
    expect(15 + 3 + 3 + 1 + 1 + DEMO_MAX_OFFERS).toBeLessThanOrEqual(DEMO_MAX_NOTICES_PER_CARD)
  })
})

describe('textos: se reutilizan los del programa y el render de campañas', () => {
  const ctx = { customerName: 'ANA', businessName: 'Café Demo StoreHub', points: 2, rewardThreshold: 5, rewardDescription: 'Café de cortesía' }
  it('cumpleaños y "Te extrañamos" salen de la configuración del programa (valores por defecto si no hay)', () => {
    const settings = resolveNotifications({})
    const birthday = renderNotification(settings.birthday.message, ctx)
    const inactive = renderNotification(settings.inactive.message, ctx)
    expect(birthday).toBe('¡Feliz cumpleaños, Ana! En Café Demo StoreHub te esperamos para celebrarte.')
    expect(inactive).toBe('Ana, ¡te extrañamos! Te faltan 3 sellos para Café de cortesía.')
    expect(settings.inactive.days).toBe(30)
  })
  it('si el programa personaliza el texto, se usa ese (aunque el aviso esté apagado)', () => {
    const s = resolveNotifications({ birthday: { enabled: false, message: 'Feliz día, {nombre}' }, inactive: { enabled: false, days: 45, message: '{nombre}, vuelve' } })
    expect(renderNotification(s.birthday.message, ctx)).toBe('Feliz día, Ana')
    expect(renderNotification(s.inactive.message, ctx)).toBe('Ana, vuelve')
    expect(s.inactive.days).toBe(45)
  })
  it('las ofertas de ejemplo se llenan con el mismo render de una campaña real, sin variables sueltas y sin hablar del POS', () => {
    for (const offer of DEMO_OFFERS) {
      const text = renderCampaignMessage(offer, ctx)
      expect(text).not.toMatch(/[{}]/)
      expect(text).toContain('Ana')
      expect(text.length).toBeLessThanOrEqual(200)
      expect(text).not.toMatch(/punto de venta|\bPOS\b|\bventa\b|\bcobr/i)
    }
    expect(renderCampaignMessage(DEMO_OFFERS[2], ctx)).toBe('¡Hola Ana! Llevas 2 de 5 sellos. Ven hoy y te acercas a tu Café de cortesía.')
  })
})

describe('Google: 3 avisos con sonido por tarjeta en 24 h', () => {
  it('cuenta los avisos enviados (visita, premio, canje y los simulados) y avisa cuántos quedan', () => {
    expect(GOOGLE_SOUNDS_PER_DAY).toBe(3)
    expect(soundsLeft(0)).toBe(3)
    expect(soundsLeft(1)).toBe(2)
    expect(soundsLeft(3)).toBe(0)
    expect(soundsLeft(11)).toBe(0)
    expect(soundsLeft(-2)).toBe(3)
  })
  it('al llegar a 0 se marca que el siguiente puede llegar sin sonido (solo una pista, nunca bloquea)', () => {
    expect(androidMaySkipSound(2)).toBe(false)
    expect(androidMaySkipSound(3)).toBe(true)
  })
})
