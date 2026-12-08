import { describe, it, expect } from 'vitest'
import { call } from './client'
import { world } from './helpers'

// The landing demo store is managed only by seed-demo-store.ts: the platform panel cannot change it by mistake,
// nor create a real store that would be taken for it (routes/platform.ts).
const PLATFORM_KEY = process.env.E2E_PLATFORM_KEY ?? 'dev-platform-key-not-a-secret'
const platform = (method: string, path: string, body?: unknown) => call(method, path, { headers: { 'x-platform-key': PLATFORM_KEY }, body })
const DEMO_SLUG = process.env.E2E_DEMO_TENANT_SLUG ?? 'demo-storehub'

describe('panel de plataforma: la tienda de la demo de la landing es de solo lectura', () => {
  it('la lista la marca como demo (y solo a ella)', async () => {
    const r = await platform('GET', '/api/platform/tenants')
    expect(r.status).toBe(200)
    const demo = r.body.filter((t: any) => t.demo)
    expect(demo.map((t: any) => t.slug)).toEqual([DEMO_SLUG])
    expect(r.body.find((t: any) => t.id === world().a.id)?.demo).toBe(false)
  })

  it('editarla responde 409 y no cambia nada (ni apagar lealtad ni renombrar)', async () => {
    const list = (await platform('GET', '/api/platform/tenants')).body
    const demo = list.find((t: any) => t.demo)
    for (const body of [{ loyaltyEnabled: false }, { name: 'Otra' }, { customDomain: 'demo.example.com' }, { cardTypesEnabled: true }]) {
      const r = await platform('PUT', `/api/platform/tenants/${demo.id}`, body)
      expect(r.status, JSON.stringify(body)).toBe(409)
      expect(r.body.error).toMatch(/demo de la landing/)
    }
    const after = (await platform('GET', '/api/platform/tenants')).body.find((t: any) => t.id === demo.id)
    expect(after.name).toBe(demo.name)
    expect(after.customDomain).toBe(demo.customDomain)
    expect(after.config.modules).toEqual(demo.config.modules)
    // The demo keeps working.
    expect((await call('GET', '/api/public/demo/config')).body.available).toBe(true)
  })

  it('no se puede crear una tienda con el slug de la demo ni con config.demo', async () => {
    const base = { name: 'Intento', giro: 'other', adminEmail: `guard-${Date.now()}@loyalty-test.invalid`, adminPassword: 'Guard-Test-123!' }
    const bySlug = await platform('POST', '/api/platform/tenants', { ...base, slug: DEMO_SLUG })
    expect(bySlug.status).toBe(400)
    const byConfig = await platform('POST', '/api/platform/tenants', { ...base, slug: `guard-${Date.now()}`, config: { demo: true, modules: { loyalty: true } } })
    expect(byConfig.status).toBe(400)
    const slugs = (await platform('GET', '/api/platform/tenants')).body.map((t: any) => t.slug)
    expect(slugs.filter((s: string) => s.startsWith('guard-'))).toEqual([])
  })

  it('una tienda normal se sigue editando', async () => {
    const a = (await platform('GET', '/api/platform/tenants')).body.find((t: any) => t.id === world().a.id)
    const r = await platform('PUT', `/api/platform/tenants/${a.id}`, { name: a.name })
    expect(r.status).toBe(200)
    expect(r.body.name).toBe(a.name)
  })
})
