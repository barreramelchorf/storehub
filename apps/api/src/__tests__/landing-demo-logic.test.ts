import { describe, it, expect } from 'vitest'
import {
  DEMO_MAX_REDEEMS, DEMO_MAX_STAMPS, DEMO_MIN_GAP_MS, DEMO_TTL_MS,
  androidMaySkipSound, demoTenantSlug, isDemoTenant, demoMaxActionsPerMinute, demoOverloaded, canRedeem, canStamp, cleanDemoName, demoInstallState, demoTokenMatches, hashDemoToken,
  isDemoExpired, minutesLeft, newDemoToken,
} from '../lib/loyalty/demo-logic.js'

describe('cleanDemoName', () => {
  it('accepts a normal name and collapses whitespace', () => {
    expect(cleanDemoName('  Ana   María ')).toBe('Ana María')
  })
  it('removes control characters and line breaks', () => {
    expect(cleanDemoName('Ana\n\tLópez\u0000')).toBe('Ana López')
  })
  it('rejects empty, blank, too long and non-string values', () => {
    expect(cleanDemoName('')).toBeNull()
    expect(cleanDemoName('   \n ')).toBeNull()
    expect(cleanDemoName('a'.repeat(41))).toBeNull()
    expect(cleanDemoName(undefined)).toBeNull()
    expect(cleanDemoName({ toString: () => 'x' })).toBeNull()
    expect(cleanDemoName(42)).toBeNull()
  })
  it('accepts exactly 40 characters', () => {
    expect(cleanDemoName('a'.repeat(40))).toHaveLength(40)
  })
})

describe('demo token', () => {
  it('matches its own hash and nothing else', () => {
    const t = newDemoToken()
    const h = hashDemoToken(t)
    expect(demoTokenMatches(t, h)).toBe(true)
    expect(demoTokenMatches(newDemoToken(), h)).toBe(false)
    expect(demoTokenMatches(t + 'x', h)).toBe(false)
  })
  it('never matches when something is missing or malformed', () => {
    const h = hashDemoToken(newDemoToken())
    expect(demoTokenMatches(undefined, h)).toBe(false)
    expect(demoTokenMatches('', h)).toBe(false)
    expect(demoTokenMatches('short', h)).toBe(false)
    expect(demoTokenMatches(newDemoToken(), null)).toBe(false)
    expect(demoTokenMatches(newDemoToken(), '')).toBe(false)
    expect(demoTokenMatches(newDemoToken(), 'not-hex')).toBe(false)
    expect(demoTokenMatches(['a'.repeat(30)], h)).toBe(false)
    expect(demoTokenMatches('a'.repeat(101), h)).toBe(false)
  })
  it('tokens are unique and long enough', () => {
    const set = new Set(Array.from({ length: 200 }, () => newDemoToken()))
    expect(set.size).toBe(200)
    expect(newDemoToken().length).toBeGreaterThanOrEqual(40)
  })
})

describe('expiry', () => {
  const now = new Date('2026-12-05T12:00:00Z')
  it('expired at or after the deadline, and with no deadline (not a demo card)', () => {
    expect(isDemoExpired(new Date(now.getTime() + 1000), now)).toBe(false)
    expect(isDemoExpired(now, now)).toBe(true)
    expect(isDemoExpired(new Date(now.getTime() - 1), now)).toBe(true)
    expect(isDemoExpired(null, now)).toBe(true)
  })
  it('minutes left rounds up and never goes negative', () => {
    expect(minutesLeft(new Date(now.getTime() + DEMO_TTL_MS), now)).toBe(24 * 60)
    expect(minutesLeft(new Date(now.getTime() + 61_000), now)).toBe(2)
    expect(minutesLeft(new Date(now.getTime() - 5000), now)).toBe(0)
  })
})

describe('canStamp', () => {
  const now = new Date('2026-12-05T12:00:00Z')
  it('allows the first stamp and one after the gap', () => {
    expect(canStamp({ stamps: 0, lastVisitAt: null, now })).toEqual({ ok: true })
    expect(canStamp({ stamps: 3, lastVisitAt: new Date(now.getTime() - DEMO_MIN_GAP_MS), now })).toEqual({ ok: true })
  })
  it('refuses a visit too soon, saying how long to wait', () => {
    const r = canStamp({ stamps: 3, lastVisitAt: new Date(now.getTime() - 1000), now })
    expect(r).toEqual({ ok: false, reason: 'too_fast', retryAfterMs: DEMO_MIN_GAP_MS - 1000 })
  })
  it('refuses past the lifetime cap, even if the gap passed', () => {
    expect(canStamp({ stamps: DEMO_MAX_STAMPS, lastVisitAt: null, now })).toEqual({ ok: false, reason: 'max_stamps' })
    expect(canStamp({ stamps: DEMO_MAX_STAMPS - 1, lastVisitAt: null, now }).ok).toBe(true)
  })
  it('does NOT apply the one-stamp-per-day rule: several stamps on the same day are fine', () => {
    let last: Date | null = null
    let t = now.getTime()
    for (let i = 0; i < DEMO_MAX_STAMPS; i++) {
      expect(canStamp({ stamps: i, lastVisitAt: last, now: new Date(t) }).ok).toBe(true)
      last = new Date(t); t += DEMO_MIN_GAP_MS
    }
  })
})

describe('canRedeem / android hint', () => {
  it('caps redemptions per card', () => {
    expect(canRedeem(DEMO_MAX_REDEEMS - 1)).toBe(true)
    expect(canRedeem(DEMO_MAX_REDEEMS)).toBe(false)
  })
  it('warns from the 4th notification of the day (3 sound)', () => {
    expect(androidMaySkipSound(0)).toBe(false)
    expect(androidMaySkipSound(2)).toBe(false)
    expect(androidMaySkipSound(3)).toBe(true)
  })
})

describe('demoInstallState', () => {
  it('iPhone registered = installed (certain)', () => {
    expect(demoInstallState({ appleDevices: 1, googleLinkOpened: false, googleHasUsers: null })).toMatchObject({ installed: 'yes', iphone: true })
  })
  it('Android only counts as installed when Google says it has users', () => {
    expect(demoInstallState({ appleDevices: 0, googleLinkOpened: true, googleHasUsers: true })).toMatchObject({ installed: 'yes', android: true })
  })
  it('link opened but no confirmation yet is unknown, never "no" (Google callbacks are best-effort)', () => {
    expect(demoInstallState({ appleDevices: 0, googleLinkOpened: true, googleHasUsers: false }).installed).toBe('unknown')
  })
  it('nothing opened = not installed', () => {
    expect(demoInstallState({ appleDevices: 0, googleLinkOpened: false, googleHasUsers: false }).installed).toBe('no')
  })
})

describe('carga global de la demo', () => {
  it('300 acciones por minuto por defecto, ajustable, y valores inválidos vuelven al defecto', () => {
    expect(demoMaxActionsPerMinute(undefined)).toBe(300)
    expect(demoMaxActionsPerMinute('50')).toBe(50)
    for (const bad of ['', '0', '-3', 'abc', '1.5']) expect(demoMaxActionsPerMinute(bad)).toBe(300)
  })
  it('se considera saturada al llegar al tope, no antes', () => {
    expect(demoOverloaded(299, 300)).toBe(false)
    expect(demoOverloaded(300, 300)).toBe(true)
  })
})

describe('isDemoTenant: la tienda demo no se usa como tienda normal', () => {
  it('por slug configurado o por la marca config.demo (cualquiera basta)', () => {
    expect(isDemoTenant({ slug: 'demo-storehub', config: {} }, 'demo-storehub')).toBe(true)
    expect(isDemoTenant({ slug: 'otro', config: { demo: true } }, 'demo-storehub')).toBe(true)
    expect(isDemoTenant({ slug: 'demo-storehub', config: { demo: false } }, 'demo-storehub')).toBe(true)
  })
  it('una tienda real no lo es', () => {
    expect(isDemoTenant({ slug: 'xalli', config: { modules: { loyalty: true } } }, 'demo-storehub')).toBe(false)
    expect(isDemoTenant({ slug: 'xalli', config: null }, 'demo-storehub')).toBe(false)
    expect(isDemoTenant(null)).toBe(false)
    expect(isDemoTenant(undefined)).toBe(false)
  })
  it('con slug vacío en la configuración solo cuenta la marca', () => {
    expect(isDemoTenant({ slug: '', config: {} }, '')).toBe(false)
    expect(isDemoTenant({ slug: 'x', config: { demo: true } }, '')).toBe(true)
  })
  it('el slug por defecto es demo-storehub y se recorta', () => {
    expect(demoTenantSlug(undefined)).toBe('demo-storehub')
    expect(demoTenantSlug('  mi-demo ')).toBe('mi-demo')
  })
})
