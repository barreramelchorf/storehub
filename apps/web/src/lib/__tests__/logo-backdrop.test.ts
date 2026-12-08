import { describe, it, expect } from 'vitest'
import { logoBackdropHex } from '@storehub/schemas/logo-backdrop'

// Same rule as the server (apps/api .../logo-images.ts): what Google Wallet shows behind the logo.
const px = (...p: number[][]) => Uint8ClampedArray.from(p.flat())

describe('fondo del logo en el círculo de Google', () => {
  it('logo opaco (JPG con fondo blanco): el color de su esquina, no el de la tarjeta', () => {
    expect(logoBackdropHex(px([255, 255, 255, 255], [175, 29, 163, 255]), '#7c4a2d')).toBe('#ffffff')
    expect(logoBackdropHex(px([10, 20, 30, 255]), '#7c4a2d')).toBe('#0a141e')
  })
  it('con cualquier transparencia: el color de la tarjeta', () => {
    expect(logoBackdropHex(px([255, 255, 255, 255], [0, 0, 0, 0]), '#7c4a2d')).toBe('#7c4a2d')
    expect(logoBackdropHex(px([255, 255, 255, 254]), '#7c4a2d')).toBe('#7c4a2d')
  })
  it('sin píxeles: el color de la tarjeta', () => {
    expect(logoBackdropHex([], '#112233')).toBe('#112233')
  })
})
