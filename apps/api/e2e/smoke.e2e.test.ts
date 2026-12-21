import { describe, it, expect } from 'vitest'
import { API_URL, WEB_URL, as, call, world } from './helpers'

// 1x1 transparent PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

describe('stack', () => {
  it('the API is healthy and connected to the database', async () => {
    const r = await call('GET', '/health')
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ status: 'ok', db: 'connected' })
  })

  it('the web app answers', async () => {
    const res = await fetch(WEB_URL)
    expect(res.status).toBe(200)
  })

  it('Point simulator is on (POINT_MOCK=true)', async () => {
    const r = await as(world().a).get('/api/admin/point/mock-status')
    expect(r.body).toEqual({ mockEnabled: true, serverOrder: false })
  })

  it('product image: sharp converts it, Garage stores it, the public URL serves it', async () => {
    const { a } = world()
    const form = new FormData()
    form.append('file', new Blob([PNG], { type: 'image/png' }), 'pixel.png')
    const res = await fetch(`${API_URL}/api/admin/products/${a.plainProductId}/image`, {
      method: 'POST',
      headers: { 'x-tenant-slug': a.slug, authorization: `Bearer ${a.adminToken}` },
      body: form,
    })
    expect(res.status).toBe(200)
    const { url } = (await res.json()) as { url: string }
    expect(url).toMatch(/\/api\/public\/storage\/tenants\/.+\.webp$/)

    const path = new URL(url, API_URL).pathname
    const img = await fetch(`${API_URL}${path}`)
    expect(img.status).toBe(200)
    expect(img.headers.get('content-type')).toBe('image/webp')
    // WebP files start with "RIFF....WEBP"
    const bytes = Buffer.from(await img.arrayBuffer())
    expect(bytes.subarray(0, 4).toString()).toBe('RIFF')
    expect(bytes.subarray(8, 12).toString()).toBe('WEBP')
  })
})
