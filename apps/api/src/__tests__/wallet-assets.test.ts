import { describe, it, expect, beforeEach } from 'vitest'
import sharp from 'sharp'
import { publishPng, assetKey, googleHeroUrl, googleFallbackLogoUrl, setAssetStoreForTests } from '../lib/loyalty/wallet-assets.js'

// Fake object store that records uploads.
const stored = new Map<string, Buffer>()
let puts = 0
beforeEach(() => {
  stored.clear(); puts = 0
  setAssetStoreForTests({ exists: async (k) => stored.has(k), put: async (k, b) => { puts++; stored.set(k, b) }, list: async () => [], remove: async () => {} })
})

describe('imágenes para Google con nombre por contenido (wallet-assets)', () => {
  it('la llave es el hash del contenido: mismos bytes = misma llave, otros bytes = otra', () => {
    const a = Buffer.from('a'), b = Buffer.from('b')
    expect(assetKey(a)).toBe(assetKey(Buffer.from('a')))
    expect(assetKey(a)).not.toBe(assetKey(b))
    expect(assetKey(a)).toMatch(/^loyalty-assets\/[0-9a-f]{32}\.png$/)
  })
  it('sube el archivo ANTES de devolver la URL, y no lo vuelve a subir si ya existe', async () => {
    const png = Buffer.from('png-bytes')
    const url = await publishPng(png)
    expect(url).toMatch(/\/api\/public\/storage\/loyalty-assets\/[0-9a-f]{32}\.png$/)
    expect(stored.get(assetKey(png))).toEqual(png)
    await publishPng(png)
    expect(puts).toBe(1)
  })
  it('los sellos: un PNG real de 1032x516 por cantidad; sin sellos (meta > 10) no hay imagen', async () => {
    const url = await googleHeroUrl(3, 10, { bgColor: '#112233' })
    const png = stored.get(url!.split('/storage/')[1])!
    const m = await sharp(png).metadata()
    expect([m.format, m.width, m.height]).toEqual(['png', 1032, 516])
    expect(await googleHeroUrl(4, 10, { bgColor: '#112233' })).not.toBe(url)
    expect(await googleHeroUrl(13, 10, { bgColor: '#112233' })).toBe(url) // 13 = 1 premio + 3 de 10
    expect(await googleHeroUrl(3, 20, {})).toBeNull()
  })
  it('el logo de respaldo cambia de archivo si cambian los colores o el icono', async () => {
    const a = await googleFallbackLogoUrl({ bgColor: '#112233' })
    expect(await googleFallbackLogoUrl({ bgColor: '#112233' })).toBe(a)
    expect(await googleFallbackLogoUrl({ bgColor: '#112233', stampIcon: 'coffee-bean' })).not.toBe(a)
    const m = await sharp(stored.get(a.split('/storage/')[1])!).metadata()
    expect([m.width, m.height]).toEqual([660, 660])
  })
})
