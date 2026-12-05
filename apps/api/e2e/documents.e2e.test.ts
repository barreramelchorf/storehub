import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { world } from './helpers'
import { API_URL, WEB_URL } from './client'

// Public PDFs go browser → web (/t/:slug/:doc.pdf) → API → object storage. Replacing a file under the same
// slug must be visible right away (the web used to keep serving the old copy from Next's fetch cache until
// the pod restarted). Meaningful against the production web image (docker-compose.prod-image.yml): `next dev`
// does not cache fetches the same way.

const pdf = (text: string) => Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0/Kids[]>>endobj\n% ${text}\ntrailer<</Root 1 0 R>>\n%%EOF\n`)
const md5 = (b: Buffer | Uint8Array) => createHash('md5').update(b).digest('hex')

function upload(path: string, method: 'POST' | 'PUT', file: Buffer, token: string, slug: string, fields: Record<string, string> = {}) {
  const form = new FormData()
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  form.append('file', new Blob([file], { type: 'application/pdf' }), 'doc.pdf')
  return fetch(`${API_URL}${path}`, { method, body: form, headers: { authorization: `Bearer ${token}`, 'x-tenant-slug': slug } })
}

describe('PDFs públicos: versión nueva visible y revalidación', () => {
  const docSlug = `menu-${Date.now().toString(36)}`
  const v1 = pdf('versión uno')
  const v2 = pdf('versión dos, distinta')
  let docId = ''
  const web = (headers: Record<string, string> = {}) => fetch(`${WEB_URL}/t/${world().a.slug}/${docSlug}.pdf`, { headers })

  it('sube el documento y la web lo entrega con ETag y tamaño', async () => {
    const { a } = world()
    const r = await upload('/api/admin/documents', 'POST', v1, a.adminToken, a.slug, { name: 'Menú de prueba', slug: docSlug })
    expect(r.status).toBe(201)
    docId = (await r.json()).id
    const res = await web()
    expect(res.status).toBe(200)
    expect(res.headers.get('etag')).toBe(`"${md5(v1)}"`)
    expect(res.headers.get('content-length')).toBe(String(v1.length))
    expect(md5(new Uint8Array(await res.arrayBuffer()))).toBe(md5(v1))
  })

  it('con If-None-Match de la misma versión responde 304 sin cuerpo', async () => {
    const res = await web({ 'if-none-match': `"${md5(v1)}"` })
    expect(res.status).toBe(304)
    expect(res.headers.get('etag')).toBe(`"${md5(v1)}"`)
    expect((await res.arrayBuffer()).byteLength).toBe(0)
  })

  it('al reemplazar el archivo con el mismo nombre, la web entrega la versión nueva de inmediato', async () => {
    const { a } = world()
    const r = await upload(`/api/admin/documents/${docId}/file`, 'PUT', v2, a.adminToken, a.slug)
    expect(r.status).toBe(200)
    // Several requests: with more than one web pod, each one used to keep its own stale copy.
    for (let i = 0; i < 4; i++) {
      const res = await web()
      expect(res.status).toBe(200)
      expect(md5(new Uint8Array(await res.arrayBuffer()))).toBe(md5(v2))
    }
  })

  it('un navegador con la versión anterior recibe la nueva (no 304)', async () => {
    const res = await web({ 'if-none-match': `"${md5(v1)}"` })
    expect(res.status).toBe(200)
    expect(res.headers.get('etag')).toBe(`"${md5(v2)}"`)
  })

  it('un documento que no existe responde 404', async () => {
    const res = await fetch(`${WEB_URL}/t/${world().a.slug}/no-existe-${Date.now()}.pdf`)
    expect(res.status).toBe(404)
  })
})
