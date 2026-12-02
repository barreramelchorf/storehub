import { describe, it, expect } from 'vitest'
import sharp from 'sharp'
import {
  stampState, stampGrid, buildStampsSvg, resolveStampColors, stampImageVersion, DEFAULT_STAMP_COLORS,
  normalizeMemberCode, MEMBER_CODE_ALPHABET, loyaltyScanSchema, rewardProgress, earnedPrizeNow,
} from '@storehub/schemas'
import { generateMemberCode, renderAppleStrips, renderAppleIcons, renderAppleLogos, renderStampsPng, GOOGLE_HERO } from '../lib/loyalty/card-visuals.js'
import { buildPassIconSvg } from '@storehub/schemas'

const colors = { background: '#E6A9A9', ...DEFAULT_STAMP_COLORS }

describe('stampState', () => {
  it('cada punto es un sello (meta 1..10)', () => {
    expect(stampState(4, 10)).toEqual({ mode: 'stamps', filled: 4, total: 10, rewardsReady: 0, remaining: 6 })
    expect(stampState(0, 5)).toEqual({ mode: 'stamps', filled: 0, total: 5, rewardsReady: 0, remaining: 5 })
  })
  it('al completar, la recompensa queda lista y el contador se reinicia', () => {
    expect(stampState(10, 10)).toMatchObject({ filled: 0, rewardsReady: 1, remaining: 10 })
    expect(stampState(13, 10)).toMatchObject({ filled: 3, rewardsReady: 1 })
    expect(stampState(21, 10)).toMatchObject({ filled: 1, rewardsReady: 2 })
  })
  it('sin meta o meta mayor a 10: solo número', () => {
    expect(stampState(4, null)).toEqual({ mode: 'number', points: 4 })
    expect(stampState(4, 0)).toEqual({ mode: 'number', points: 4 })
    expect(stampState(4, 11)).toEqual({ mode: 'number', points: 4 })
  })
  it('puntos negativos (ajuste) no rompen el conteo', () => {
    expect(stampState(-2, 10)).toMatchObject({ filled: 0, rewardsReady: 0 })
  })
})

describe('stampGrid y SVG', () => {
  it('hasta 5 en una fila; 6..10 en dos filas', () => {
    expect(stampGrid(4)).toEqual({ rows: 1, cols: 4 })
    expect(stampGrid(10)).toEqual({ rows: 2, cols: 5 })
    expect(stampGrid(7)).toEqual({ rows: 2, cols: 4 })
  })
  it('dibuja un círculo y una estrella por sello, con los colores correctos', () => {
    const svg = buildStampsSvg({ filled: 4, total: 10, width: 375, height: 123, colors })
    expect(svg.match(/<circle /g)).toHaveLength(10)
    expect(svg.match(new RegExp(`fill="${colors.filled}"`, 'g'))).toHaveLength(4)
    expect(svg.match(new RegExp(`fill="${colors.empty}"`, 'g'))).toHaveLength(6)
    expect(svg).toContain(`fill="${colors.background}"`)
  })
  it('colores: programa > fondo del pase; valores inválidos usan el default', () => {
    expect(resolveStampColors({}, '#112233')).toEqual({ background: '#112233', ...DEFAULT_STAMP_COLORS, icon: 'star' })
    expect(resolveStampColors({ bgColor: '#aa0000', stampFilledColor: '#00ff00', stampEmptyColor: 'rojo' }, '#112233'))
      .toEqual({ background: '#aa0000', circle: DEFAULT_STAMP_COLORS.circle, filled: '#00ff00', empty: DEFAULT_STAMP_COLORS.empty, icon: 'star' })
  })
  it('la versión de la imagen cambia con los colores o la meta', () => {
    expect(stampImageVersion(10, colors)).toBe(stampImageVersion(10, { ...colors }))
    expect(stampImageVersion(10, colors)).not.toBe(stampImageVersion(8, colors))
    expect(stampImageVersion(10, colors)).not.toBe(stampImageVersion(10, { ...colors, filled: '#000000' }))
  })
})

describe('render PNG (sharp)', () => {
  it('Apple: strip 1x/2x/3x a 375x144 pt', async () => {
    const s = await renderAppleStrips(4, 10, colors)
    for (const [name, k] of [['strip.png', 1], ['strip@2x.png', 2], ['strip@3x.png', 3]] as const) {
      const m = await sharp(s[name]).metadata()
      expect([m.format, m.width, m.height]).toEqual(['png', 375 * k, 144 * k])
    }
  })
  it('Google: imagen hero del tamaño definido', async () => {
    const png = await renderStampsPng({ filled: 4, total: 10, colors, ...GOOGLE_HERO })
    const m = await sharp(png).metadata()
    expect([m.width, m.height]).toEqual([GOOGLE_HERO.width, GOOGLE_HERO.height])
  })
})

describe('código de miembro', () => {
  it('8 caracteres del alfabeto Crockford y normalizable', () => {
    for (let i = 0; i < 200; i++) {
      const c = generateMemberCode()
      expect(c).toMatch(new RegExp(`^[${MEMBER_CODE_ALPHABET}]{8}$`))
      expect(normalizeMemberCode(c)).toBe(c)
    }
  })
  it('normaliza lo que teclea el cajero (minúsculas, guiones, O/I/L)', () => {
    expect(normalizeMemberCode(' xa7k-9q2m ')).toBe('XA7K9Q2M')
    expect(normalizeMemberCode('OIL00000')).toBe('01100000')
    expect(normalizeMemberCode('XA7K9Q2')).toBeNull()
    expect(normalizeMemberCode('XA7K9Q2U')).toBeNull()
  })
  it('el escaneo acepta código corto o el UUID de pases anteriores', () => {
    expect(loyaltyScanSchema.safeParse({ cardId: 'XA7K9Q2M' }).success).toBe(true)
    expect(loyaltyScanSchema.safeParse({ cardId: 'e2cc205a-06f9-4c8f-aed7-108ad76ae123' }).success).toBe(true)
    expect(loyaltyScanSchema.safeParse({ cardId: 'hola' }).success).toBe(false)
  })
})

describe('premios (misma regla con o sin sellos)', () => {
  it('progreso hacia el próximo premio y premios acumulados', () => {
    expect(rewardProgress(4, 10)).toEqual({ current: 4, threshold: 10, prizes: 0 })
    expect(rewardProgress(32, 20)).toEqual({ current: 12, threshold: 20, prizes: 1 })
    expect(rewardProgress(4, null)).toBeNull()
  })
  it('"ganaste un premio" solo al cruzar la meta subiendo', () => {
    expect(earnedPrizeNow(9, 10, 10)).toBe(true)
    expect(earnedPrizeNow(8, 10, 10)).toBe(true) // 2 puntos por visita
    expect(earnedPrizeNow(3, 4, 10)).toBe(false)
    expect(earnedPrizeNow(10, 0, 10)).toBe(false) // canje
    expect(earnedPrizeNow(11, 1, 10)).toBe(false)
    expect(earnedPrizeNow(9, 10, null)).toBe(false)
  })
})

describe('ícono de los sellos', () => {
  it('33 íconos, sin contenido activo, y el default es la estrella', async () => {
    const { STAMP_ICONS, getStampIcon } = await import('@storehub/schemas')
    expect(STAMP_ICONS).toHaveLength(33)
    for (const i of STAMP_ICONS) expect(i.body).not.toMatch(/<script|<image|<foreignObject|on[a-z]+=|href/i)
    expect(getStampIcon(undefined).id).toBe('star')
    expect(getStampIcon('no-existe').id).toBe('star')
  })
  it('el SVG usa el ícono elegido (relleno o de línea) y la versión cambia con el ícono', async () => {
    const { getStampIcon } = await import('@storehub/schemas')
    const coffee = buildStampsSvg({ filled: 1, total: 2, width: 375, height: 123, colors: { ...colors, icon: 'coffee' } })
    expect(coffee).toContain(getStampIcon('coffee').body)
    const boba = buildStampsSvg({ filled: 1, total: 2, width: 375, height: 123, colors: { ...colors, icon: 'cup-soda' } })
    expect(boba).toContain(`stroke="${colors.filled}"`)
    expect(stampImageVersion(10, { ...colors, icon: 'coffee' })).not.toBe(stampImageVersion(10, { ...colors, icon: 'pizza' }))
    expect(resolveStampColors({ stampIcon: 'pizza' }, '#000000').icon).toBe('pizza')
  })
  it('el schema del programa acepta solo íconos de la lista', async () => {
    const { loyaltyProgramSchema } = await import('@storehub/schemas')
    const base = { name: 'P', pointsPerVisit: 1 }
    expect(loyaltyProgramSchema.safeParse({ ...base, branding: { stampIcon: 'coffee' } }).success).toBe(true)
    expect(loyaltyProgramSchema.safeParse({ ...base, branding: { stampIcon: '<svg onload=x>' } }).success).toBe(false)
  })
})

describe('icono del pase (notificaciones) cuando no hay logo', () => {
  const colors = resolveStampColors({ stampIcon: 'coffee-bean', stampCircleColor: '#A87A00', stampFilledColor: '#553A00', stampEmptyColor: '#F2D9A8' }, '#96D35F')
  it('dibuja un sello pendiente: fondo del sello, círculo y el icono en color pendiente', () => {
    const svg = buildPassIconSvg(colors, 38)
    expect(svg).toContain('<rect width="38" height="38" fill="#96D35F"/>')
    expect(svg).toContain('fill="#A87A00"/>')
    expect(svg).toContain('fill="#F2D9A8"')
    expect(svg).not.toContain('#553A00')
  })
  it('Apple: icon 1x/2x/3x a 38x38 pt', async () => {
    const icons = await renderAppleIcons(colors)
    for (const [name, k] of [['icon.png', 1], ['icon@2x.png', 2], ['icon@3x.png', 3]] as const) {
      const m = await sharp(icons[name]).metadata()
      expect([m.format, m.width, m.height]).toEqual(['png', 38 * k, 38 * k])
    }
  })
})

describe('logo de la tarjeta cuando no hay logo', () => {
  const colors = resolveStampColors({ stampIcon: 'coffee-bean' }, '#96D35F')
  it('el sello pendiente sin fondo (transparente)', () => {
    const svg = buildPassIconSvg(colors, 34, { transparent: true })
    expect(svg).not.toContain('<rect')
    expect(svg).toContain('<circle')
  })
  it('Apple: logo 1x/2x/3x a 34x34 pt con transparencia', async () => {
    const logos = await renderAppleLogos(colors)
    for (const [name, k] of [['logo.png', 1], ['logo@2x.png', 2], ['logo@3x.png', 3]] as const) {
      const m = await sharp(logos[name]).metadata()
      expect([m.format, m.width, m.height, m.hasAlpha]).toEqual(['png', 34 * k, 34 * k, true])
    }
  })
})
