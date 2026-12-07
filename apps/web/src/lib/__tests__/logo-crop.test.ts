import { describe, it, expect } from 'vitest'
import { toOriginalCrop, isWholeImage, isTooSmall, assertCropApplied, MSG_CROP_NOT_APPLIED } from '../logo-crop'

describe('recorte del logo: de la copia reducida a la imagen original', () => {
  const original = { width: 6000, height: 4000 } // foto de 24 MP
  const copy = { width: 1600, height: 1067 }       // lo que muestra el recortador

  it('escala el rectángulo al tamaño real y lo deja en enteros', () => {
    const c = toOriginalCrop({ x: 100, y: 50, width: 800, height: 534 }, copy, original)
    expect(c).toEqual({ x: 375, y: 187, width: 3000, height: 2002 })
    for (const v of Object.values(c)) expect(Number.isInteger(v)).toBe(true)
  })
  it('nunca se sale de la imagen aunque el redondeo se pase por un pixel', () => {
    const c = toOriginalCrop({ x: 800, y: 0, width: 800.4, height: 1067 }, copy, original)
    expect(c.x + c.width).toBeLessThanOrEqual(original.width)
    expect(c.y + c.height).toBeLessThanOrEqual(original.height)
  })
  it('valores negativos o enormes del recortador se acotan', () => {
    const c = toOriginalCrop({ x: -3, y: -2, width: 99999, height: 99999 }, copy, original)
    expect(c).toEqual({ x: 0, y: 0, width: 6000, height: 4000 })
  })
  it('imagen que no se redujo (copia = original): mismos números', () => {
    const size = { width: 1000, height: 800 }
    expect(toOriginalCrop({ x: 10, y: 20, width: 700, height: 600 }, size, size)).toEqual({ x: 10, y: 20, width: 700, height: 600 })
  })
  it('toda la imagen (con 1-2 px de redondeo) cuenta como sin recorte', () => {
    expect(isWholeImage({ x: 0, y: 0, width: 6000, height: 4000 }, original)).toBe(true)
    expect(isWholeImage({ x: 1, y: 0, width: 5998, height: 3999 }, original)).toBe(true)
    expect(isWholeImage({ x: 10, y: 0, width: 5990, height: 4000 }, original)).toBe(false)
  })
  it('menos de 660 px por el lado largo es muy chico; un recorte ancho de 700x200 sí sirve', () => {
    expect(isTooSmall({ x: 0, y: 0, width: 659, height: 659 })).toBe(true)
    expect(isTooSmall({ x: 0, y: 0, width: 700, height: 200 })).toBe(false)
  })
  it('pantalla nueva con servidor viejo: si mandó recorte y no vuelve cropped:true, no se usa el archivo', () => {
    expect(() => assertCropApplied(true, { cropped: false })).toThrow(MSG_CROP_NOT_APPLIED)
    expect(() => assertCropApplied(true, {})).toThrow(MSG_CROP_NOT_APPLIED)
    expect(() => assertCropApplied(true, { cropped: true })).not.toThrow()
    // sin recorte (imagen completa) no se exige nada: funciona con servidores viejos
    expect(() => assertCropApplied(false, {})).not.toThrow()
  })
})
