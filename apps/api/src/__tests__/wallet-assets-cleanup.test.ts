import { describe, it, expect } from 'vitest'
import { pickDeletable, keyFromAssetUrl, cleanupWalletAssets } from '../lib/loyalty/wallet-assets-cleanup.js'

const K = (c: string) => `loyalty-assets/${c.repeat(32)}.png`
const DAY = 24 * 3600 * 1000
const now = new Date('2026-12-10T12:00:00Z')
const ago = (d: number) => new Date(now.getTime() - d * DAY)

describe('limpieza de imágenes de Google sin uso', () => {
  it('borra solo lo que no se usa y tiene la antigüedad mínima', () => {
    const objects = [
      { key: K('a'), lastModified: ago(30) }, // en uso → se queda
      { key: K('b'), lastModified: ago(30) }, // sin uso, viejo → se borra
      { key: K('c'), lastModified: ago(2) },  // sin uso, reciente → se queda (periodo de gracia)
      { key: 'tenants/x/products/p.webp', lastModified: ago(90) }, // fuera de loyalty-assets → nunca
    ]
    expect(pickDeletable(objects, new Set([K('a')]), now, 7 * DAY)).toEqual([K('b')])
  })
  it('reconoce solo URLs de loyalty-assets (no el logo subido por la tienda)', () => {
    expect(keyFromAssetUrl(`https://h/api/public/storage/${K('d')}`)).toBe(K('d'))
    expect(keyFromAssetUrl('https://h/api/public/storage/tenants/t/logo.png')).toBeNull()
    expect(keyFromAssetUrl(`https://h/api/public/storage/loyalty-assets/${'d'.repeat(32)}Xpng`)).toBeNull()
    expect(keyFromAssetUrl(null)).toBeNull()
  })
  it('en prueba no borra nada; en real borra lo elegido', async () => {
    const removed: string[] = []
    const store = {
      exists: async () => true, put: async () => {},
      list: async () => [{ key: K('a'), lastModified: ago(30) }, { key: K('b'), lastModified: ago(30) }],
      remove: async (k: string) => { removed.push(k) },
    }
    const dry = await cleanupWalletAssets({ dryRun: true, now, store, referenced: new Set([K('a')]) })
    expect([dry.total, dry.deleted, removed]).toEqual([2, [K('b')], []])
    await cleanupWalletAssets({ dryRun: false, now, store, referenced: new Set([K('a')]) })
    expect(removed).toEqual([K('b')])
  })
})
