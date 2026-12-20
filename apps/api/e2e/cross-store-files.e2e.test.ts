import { describe, it, expect, beforeAll } from 'vitest'
import sharp from 'sharp'
import { API_URL, as, world } from './helpers'

// AI-1 (security batch L08): the administrator of store B must not delete, replace or reference the photos, logo or
// PDFs of store A. Every attack is made with B's token; afterwards the object of A must still be served by the API
// (GET /api/public/storage/<key> streams from Garage, so a 200 means the object exists).

const tag = Date.now().toString(36)
const png = (color: number) => sharp({ create: { width: 64, height: 64, channels: 3, background: { r: color, g: 80, b: 80 } } }).png().toBuffer()
const logoPng = () => sharp({ create: { width: 900, height: 900, channels: 4, background: { r: 200, g: 30, b: 30, alpha: 0.6 } } }).png().toBuffer()
const pdf = (text: string) => Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0/Kids[]>>endobj\n% ${text}\ntrailer<</Root 1 0 R>>\n%%EOF\n`)

async function send(method: string, path: string, token: string, slug: string, file?: { bytes: Buffer; type: string; name: string }, fields: Record<string, string> = {}) {
  const form = new FormData()
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  if (file) form.append('file', new Blob([file.bytes], { type: file.type }), file.name)
  const res = await fetch(`${API_URL}${path}`, { method, body: file ? form : undefined, headers: { authorization: `Bearer ${token}`, 'x-tenant-slug': slug } })
  const text = await res.text()
  let body: any = text
  try { body = JSON.parse(text) } catch { /* text */ }
  return { status: res.status, body }
}
const served = async (url: string) => (await fetch(`${API_URL}${new URL(url, 'http://x').pathname}`)).status

describe('archivos de otra tienda: no se pueden borrar ni referenciar', () => {
  const { a, b } = world()
  const A = () => as(a)
  const B = () => as(b)
  let aProduct = '', bProduct = ''
  let aPhoto = '', aLogo = '', aPdfUrl = '', aDocId = ''
  const aDocSlug = `menu-a-${tag}`

  beforeAll(async () => {
    aProduct = (await A().post('/api/admin/products', { categoryId: a.categoryId, name: `Foto A ${tag}`, price: 10 })).body.id
    bProduct = (await B().post('/api/admin/products', { categoryId: b.categoryId, name: `Foto B ${tag}`, price: 10 })).body.id
    const up = await send('POST', `/api/admin/products/${aProduct}/image`, a.adminToken, a.slug, { bytes: await png(200), type: 'image/png', name: 'a.png' })
    expect(up.status).toBe(200)
    aPhoto = up.body.url
    const logo = await send('POST', '/api/admin/branding/logo', a.adminToken, a.slug, { bytes: await logoPng(), type: 'image/png', name: 'logo.png' })
    expect(logo.status).toBe(200)
    aLogo = logo.body.url
    const doc = await send('POST', '/api/admin/documents', a.adminToken, a.slug, { bytes: pdf('A'), type: 'application/pdf', name: 'a.pdf' }, { name: 'Menú A', slug: aDocSlug })
    expect(doc.status).toBe(201)
    aDocId = doc.body.id
    aPdfUrl = doc.body.filePath
    expect(await served(aPhoto)).toBe(200)
    expect(await served(aLogo)).toBe(200)
    expect(await served(aPdfUrl)).toBe(200)
  })

  it('B no puede poner la foto de A en su producto (400, mensaje en español) ni al crearlo', async () => {
    const put = await B().put(`/api/admin/products/${bProduct}`, { images: [aPhoto] })
    expect(put.status).toBe(400)
    expect(put.body.error).toMatch(/no es de tu tienda/)
    const post = await B().post('/api/admin/products', { categoryId: b.categoryId, name: 'Robo', price: 5, images: [`https://externo.example${aPhoto}`] })
    expect(post.status).toBe(400)
    expect((await B().put(`/api/admin/products/${bProduct}`, { images: ['https://externo.example/x.png'] })).status).toBe(400)
    expect((await B().get(`/api/admin/products/${bProduct}`)).body.images).toEqual([])
  })

  it('B no puede borrar ni reemplazar la foto de A con las rutas de A', async () => {
    const del = await B().del(`/api/admin/products/${aProduct}/image`)
    expect(del.status).toBe(404)
    const rep = await send('POST', `/api/admin/products/${aProduct}/image`, b.adminToken, b.slug, { bytes: await png(10), type: 'image/png', name: 'x.png' })
    expect(rep.status).toBe(404)
    expect((await B().del(`/api/admin/products/${aProduct}`)).status).toBe(404)
    expect(await served(aPhoto)).toBe(200)
  })

  it('un producto de B con una foto de A ya guardada (dato viejo) no borra la foto de A al borrar la imagen o el producto', async () => {
    // Simula el ataque anterior al arreglo: la dirección de A quedó guardada en un producto de B.
    const postgres = (await import('postgres')).default
    const sql = postgres(process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub', { max: 1 })
    try {
      await sql`update products set images = ${sql.json([aPhoto, `http://garage:3900/storehub${aPhoto.replace('/api/public/storage', '')}`])} where id = ${bProduct}`
      expect((await B().del(`/api/admin/products/${bProduct}/image`)).status).toBe(200)
      expect(await served(aPhoto)).toBe(200)
      await sql`update products set images = ${sql.json([aPhoto])} where id = ${bProduct}`
      // Guardar otra vez el mismo valor no falla (V-13: datos viejos), pero cambiarlo por otro ajeno sí.
      expect((await B().put(`/api/admin/products/${bProduct}`, { images: [aPhoto], name: `Foto B ${tag}` })).status).toBe(200)
      expect((await B().put(`/api/admin/products/${bProduct}`, { images: [] })).status).toBe(200)
      expect(await served(aPhoto)).toBe(200)
      await sql`update products set images = ${sql.json([aPhoto])} where id = ${bProduct}`
      expect((await B().del(`/api/admin/products/${bProduct}`)).status).toBe(200)
      expect(await served(aPhoto)).toBe(200)
    } finally { await sql.end() }
  })

  it('B no puede usar el logo de A ni una foto o PDF de A como logo', async () => {
    const cur = await B().get('/api/admin/settings')
    for (const url of [aLogo, aPhoto, aPdfUrl]) {
      const r = await B().put('/api/admin/settings', { name: cur.body.name, config: { ...cur.body.config, branding: { primaryColor: '#112233', secondaryColor: '#445566', logoUrl: url } } })
      expect(r.status, url).toBe(400)
    }
    expect(await served(aLogo)).toBe(200)
  })

  it('B no puede borrar ni cambiar el PDF de A', async () => {
    expect((await B().del(`/api/admin/documents/${aDocId}`)).status).toBe(404)
    expect((await send('PUT', `/api/admin/documents/${aDocId}/file`, b.adminToken, b.slug, { bytes: pdf('B'), type: 'application/pdf', name: 'b.pdf' })).status).toBe(404)
    // El PDF de B con el mismo nombre es otro archivo: borrarlo no toca el de A.
    const own = await send('POST', '/api/admin/documents', b.adminToken, b.slug, { bytes: pdf('B'), type: 'application/pdf', name: 'b.pdf' }, { name: 'Menú B', slug: aDocSlug })
    expect(own.status).toBe(201)
    expect((await B().del(`/api/admin/documents/${own.body.id}`)).status).toBe(200)
    expect(await served(aPdfUrl)).toBe(200)
  })

  it('A sí puede reemplazar y borrar su propia foto, y guardar su lista de imágenes', async () => {
    const first = await send('POST', `/api/admin/products/${aProduct}/image`, a.adminToken, a.slug, { bytes: await png(30), type: 'image/png', name: 'a2.png' })
    expect(first.status).toBe(200)
    expect(first.body.url).not.toBe(aPhoto)
    expect(await served(first.body.url)).toBe(200)
    expect(await served(aPhoto)).toBe(404) // la anterior se borró
    // Guardar su propia foto por la ruta del producto (absoluta o relativa) funciona y queda relativa.
    const save = await A().put(`/api/admin/products/${aProduct}`, { images: [`https://x.example${first.body.url}`] })
    expect(save.status).toBe(200)
    expect(save.body.images).toEqual([first.body.url])
    // Quitar la foto con PUT borra el archivo.
    expect((await A().put(`/api/admin/products/${aProduct}`, { images: [] })).status).toBe(200)
    expect(await served(first.body.url)).toBe(404)
    const again = await send('POST', `/api/admin/products/${aProduct}/image`, a.adminToken, a.slug, { bytes: await png(60), type: 'image/png', name: 'a3.png' })
    expect(again.status).toBe(200)
    expect((await A().del(`/api/admin/products/${aProduct}/image`)).status).toBe(200)
    expect(await served(again.body.url)).toBe(404)
    // Y al borrar el producto con foto, se borra el archivo.
    const third = await send('POST', `/api/admin/products/${aProduct}/image`, a.adminToken, a.slug, { bytes: await png(90), type: 'image/png', name: 'a4.png' })
    expect((await A().del(`/api/admin/products/${aProduct}`)).status).toBe(200)
    expect(await served(third.body.url)).toBe(404)
    expect(await served(aLogo)).toBe(200)
    expect(await served(aPdfUrl)).toBe(200)
  })

  it('A conserva su logo y su PDF, y puede borrar su PDF', async () => {
    expect((await A().del(`/api/admin/documents/${aDocId}`)).status).toBe(200)
    expect(await served(aPdfUrl)).toBe(404)
  })
})
