import { describe, it, expect } from 'vitest'
import { ownStorageKey, storageOwnerOf } from '@storehub/schemas'
import { checkProductImages } from '../lib/product-images.js'

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const mine = `tenants/${A}/products/11111111-1111-4111-8111-111111111111.webp`

describe('ownStorageKey', () => {
  it('acepta las formas de dirección de archivos propios', () => {
    expect(ownStorageKey(A, mine)).toBe(mine)
    expect(ownStorageKey(A, `/api/public/storage/${mine}`)).toBe(mine)
    expect(ownStorageKey(A, `https://storehub.example/api/public/storage/${mine}?v=2`)).toBe(mine)
    expect(ownStorageKey(A, `http://garage:3900/storehub/${mine}`)).toBe(mine) // formato antiguo con el nombre del bucket
    expect(ownStorageKey(A, `/api/public/storage/${mine}`, 'products')).toBe(mine)
  })
  it('rechaza archivos de otra tienda, rutas fuera de la carpeta y trucos de ruta', () => {
    const theirs = mine.replace(A, B)
    expect(ownStorageKey(A, theirs)).toBeNull()
    expect(ownStorageKey(A, `/api/public/storage/${theirs}`)).toBeNull()
    expect(ownStorageKey(A, `/api/public/storage/tenants/${A}/products/../../${B}/products/x.webp`)).toBeNull()
    expect(ownStorageKey(A, `/api/public/storage/tenants/${A}/products/%2e%2e/%2e%2e/${B}/products/x.webp`)).toBeNull()
    expect(ownStorageKey(A, `/api/public/storage/tenants/${A}/products/..%2F..%2F${B}/x.webp`)).toBeNull()
    expect(ownStorageKey(A, `tenants/${A}/products/..\\..\\x.webp`)).toBeNull()
    expect(ownStorageKey(A, `tenants/${A}/products/../../${B}/products/x.webp`)).toBeNull()
    expect(ownStorageKey(A, `tenants/${A}//x.webp`)).toBeNull()
    expect(ownStorageKey(A, `tenants/${A}`)).toBeNull()
    expect(ownStorageKey(A, `tenants/${A}/`)).toBeNull()
    expect(ownStorageKey(A, 'https://otro.example/foto.png')).toBeNull()
    expect(ownStorageKey(A, '/api/public/storage/logo.png')).toBeNull()
    expect(ownStorageKey(A, '')).toBeNull()
    expect(ownStorageKey(A, null)).toBeNull()
    expect(ownStorageKey('', mine)).toBeNull()
  })
  it('con carpeta, solo acepta esa carpeta', () => {
    expect(ownStorageKey(A, mine, 'logo')).toBeNull()
    expect(ownStorageKey(A, `tenants/${A}/docs/menu.pdf`, 'products')).toBeNull()
    expect(ownStorageKey(A, `tenants/${A}/docs/menu.pdf`, 'docs')).toBe(`tenants/${A}/docs/menu.pdf`)
  })
  it('storageOwnerOf devuelve la tienda dueña de la ruta', () => {
    expect(storageOwnerOf(`/api/public/storage/tenants/${B}/docs/x.pdf`)).toBe(B)
    expect(storageOwnerOf('https://otro.example/x.png')).toBeNull()
    expect(storageOwnerOf('/api/public/storage/logo.png')).toBeNull()
  })
})

describe('checkProductImages', () => {
  it('acepta fotos propias y las normaliza a la dirección relativa', () => {
    expect(checkProductImages(A, [`https://x.example/api/public/storage/${mine}`, mine])).toEqual({ images: [`/api/public/storage/${mine}`] })
    expect(checkProductImages(A, [])).toEqual({ images: [] })
  })
  it('rechaza una foto de otra tienda o un enlace externo con mensaje en español', () => {
    for (const bad of [`/api/public/storage/${mine.replace(A, B)}`, 'https://otro.example/x.png', `tenants/${A}/docs/menu.pdf`]) {
      const r = checkProductImages(A, [bad]) as { error: string }
      expect(r.error).toMatch(/no es de tu tienda/)
    }
  })
  it('un valor que el producto ya tenía se conserva aunque sea de formato antiguo', () => {
    expect(checkProductImages(A, ['https://cdn.example/a.png'], ['https://cdn.example/a.png'])).toEqual({ images: ['https://cdn.example/a.png'] })
    expect(checkProductImages(A, ['https://cdn.example/b.png'], ['https://cdn.example/a.png'])).toHaveProperty('error')
  })
})
