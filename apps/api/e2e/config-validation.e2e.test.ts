import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { call, API_URL, WEB_URL, settleUsers } from './helpers'

// SD-3 / SP-1 / SP-2: Configuración only writes what it edits, links are https only and colors are hex.
// Real API, real database, real web server (the public store page is fetched and checked as HTML).

const PLATFORM_KEY = process.env.E2E_PLATFORM_KEY ?? 'dev-platform-key-not-a-secret'
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PASSWORD = 'E2e-Test-Pass1!'
const sql = postgres(DATABASE_URL, { max: 1 })
const platform = (method: string, path: string, body?: unknown) => call(method, path, { headers: { 'x-platform-key': PLATFORM_KEY }, body })
const POINT = 'APP_USR-point-0000-CANARYPOINT-1234'

const slug = `e2e-val-${Date.now().toString(36)}`
let id = ''
let adminToken = ''
const put = (body: unknown) => call('PUT', '/api/admin/settings', { slug, token: adminToken, body })
const stored = async () => (await sql`select config, name from tenants where id = ${id}`)[0] as { config: any; name: string }
const form = (over: Record<string, any> = {}) => ({
  name: 'E2E Validación',
  config: {
    branding: { primaryColor: '#123456', secondaryColor: '#654321' },
    contact: { phone: '5512345678', email: 'a@b.invalid' },
    social: { instagram: '@xalli', facebook: 'facebook.com/xalli', tiktok: '', website: '' },
    meta: { title: 'E2E Validación', description: '' }, weekStart: 1,
    modules: { cashSessions: false },
    payments: { pointTerminalId: 'T-1' },
    ...over,
  },
})
const setStored = (patch: Record<string, unknown>) => sql`update tenants set config = config || ${sql.json(patch as any)} where id = ${id}`

beforeAll(async () => {
  const adminEmail = `admin@${slug}.invalid`
  const created = await platform('POST', '/api/platform/tenants', {
    name: 'E2E Validación', slug, adminEmail, adminPassword: PASSWORD, products: ['pos', 'loyalty'],
    config: { branding: { primaryColor: 'ABC', secondaryColor: '#222222' }, social: { facebook: 'facebook.com/inicial' }, payments: { pointAccessToken: POINT, pointTerminalId: 'T-1' }, junk: { a: 1 } },
  })
  expect(created.status).toBe(201)
  id = created.body.tenant.id
  // New stores' admins must change their password first (SE-3, enforced by the server): clear it as the other suites do.
  await settleUsers({ tenantId: id })
  const login = await call('POST', '/api/auth/login', { slug, body: { email: adminEmail, password: PASSWORD } })
  expect(login.status).toBe(200)
  adminToken = login.body.accessToken
})

afterAll(async () => {
  await sql`delete from tenants where id = ${id}`
  await sql.end()
})

describe('plataforma: alta de tienda', () => {
  it('normaliza lo seguro, descarta claves desconocidas y conserva Point', async () => {
    const { config } = await stored()
    expect(config.branding).toEqual({ primaryColor: '#aabbcc', secondaryColor: '#222222' })
    expect(config.social.facebook).toBe('https://facebook.com/inicial')
    expect(config.junk).toBeUndefined()
    expect(config.payments.pointAccessToken).toBe(POINT)
    expect(config.modules).toMatchObject({ pos: true, loyalty: true })
  })
  it('rechaza demo, enlaces y colores inválidos', async () => {
    const base = { name: 'X', adminEmail: `a@${slug}-x.invalid`, adminPassword: PASSWORD }
    for (const config of [{ demo: true }, { social: { facebook: 'javascript:alert(1)' } }, { branding: { primaryColor: 'red' } }]) {
      const r = await platform('POST', '/api/platform/tenants', { ...base, slug: `${slug}-x`, config })
      expect(r.status, JSON.stringify(config)).toBe(400)
    }
    expect((await sql`select 1 from tenants where slug = ${slug + '-x'}`).length).toBe(0)
  })
})

describe('SD-3: Configuración solo escribe lo que edita', () => {
  it('el guardado normal funciona y conserva el token de Point', async () => {
    const r = await put(form())
    expect(r.status).toBe(200)
    const s = await stored()
    expect(s.name).toBe('E2E Validación')
    expect(s.config.branding).toMatchObject({ primaryColor: '#123456', secondaryColor: '#654321' })
    expect(s.config.social.facebook).toBe('https://facebook.com/xalli')
    expect(s.config.contact.phone).toBe('5512345678')
    expect(s.config.weekStart).toBe(1)
    expect(s.config.payments.pointAccessToken).toBe(POINT)
    expect(s.config.modules).toMatchObject({ pos: true, loyalty: true, cashSessions: false })
  })
  it('demo:true se rechaza y la tienda sigue visible', async () => {
    const r = await put(form({ demo: true }))
    expect(r.status).toBe(400)
    expect((await stored()).config.demo).toBeUndefined()
    expect((await call('GET', '/api/public/info', { slug })).status).toBe(200)
  })
  it('los productos del plan no se cambian desde Configuración', async () => {
    for (const modules of [{ pos: false }, { loyaltyMultiProgram: true }, { loyalty: false, cashSessions: true }]) {
      expect((await put(form({ modules }))).status, JSON.stringify(modules)).toBe(400)
    }
    expect((await stored()).config.modules).toMatchObject({ pos: true, loyalty: true })
    // An older page that sends the plan keys with the same value as stored still saves.
    expect((await put(form({ modules: { pos: true, loyalty: true, cashSessions: true } }))).status).toBe(200)
  })
  it('claves desconocidas no se guardan; nombre de 101 caracteres da 400', async () => {
    expect((await put(form({ evil: { x: 1 }, payments: { pointTerminalId: 'T-1', other: 'x' } }))).status).toBe(200)
    const { config } = await stored()
    expect(config.evil).toBeUndefined()
    expect(config.payments.other).toBeUndefined()
    expect((await put({ ...form(), name: 'x'.repeat(101) })).status).toBe(400)
  })
  it('un guardado sin payments no los borra', async () => {
    const { payments: _p, ...noPayments } = form().config
    expect((await put({ name: 'E2E Validación', config: noPayments })).status).toBe(200)
    expect((await stored()).config.payments.pointAccessToken).toBe(POINT)
  })
})

describe('SP-1: enlaces', () => {
  it('javascript:, data: y vbscript: se rechazan al guardar', async () => {
    const before = (await stored()).config.social
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\nscript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)']) {
      for (const field of ['facebook', 'website']) {
        const r = await put(form({ social: { [field]: bad } }))
        expect(r.status, `${field} ${bad}`).toBe(400)
        expect(r.body.error).toMatch(/no es válido/)
      }
    }
    expect((await stored()).config.social).toEqual(before)
  })
  it('un dominio sin https se normaliza', async () => {
    expect((await put(form({ social: { facebook: 'www.facebook.com/otra', website: 'http://mitienda.mx' } }))).status).toBe(200)
    expect((await stored()).config.social).toMatchObject({ facebook: 'https://www.facebook.com/otra', website: 'https://mitienda.mx/' })
  })
  it('un valor malo que ya estaba guardado no se pinta ni bloquea guardar', async () => {
    await setStored({ social: { facebook: 'javascript:alert(document.domain)', instagram: 'xalli', website: 'data:text/html,x' } })
    const info = await call('GET', '/api/public/info', { slug })
    expect(JSON.stringify(info.body.config.social)).not.toContain('javascript')
    expect(info.body.config.social.facebook).toBeUndefined()
    expect(info.body.config.social.website).toBeUndefined()
    // The page as a browser gets it: no javascript: link anywhere.
    const html = await (await fetch(`${WEB_URL}/t/${slug}`)).text()
    expect(html).toContain('Redes')
    expect(html).not.toMatch(/href="javascript:/i)
    expect(html).not.toContain('document.domain')
    // The form sends the stored bad value back unchanged: the save works and the value is cleared.
    const r = await put(form({ social: { instagram: 'xalli', facebook: 'javascript:alert(document.domain)', tiktok: '', website: 'data:text/html,x' } }))
    expect(r.status).toBe(200)
    expect((await stored()).config.social.facebook).toBeUndefined()
  })
})

describe('SP-2: colores', () => {
  it('solo hexadecimales: lo demás se rechaza, #ABC y mayúsculas se normalizan', async () => {
    const before = (await stored()).config.branding
    for (const bad of ['red', 'rgb(1,2,3)', 'url(javascript:1)', '#12345', 'red;}</style><script>alert(1)</script>', '#fff" onload="x']) {
      for (const field of ['primaryColor', 'secondaryColor']) {
        const r = await put(form({ branding: { primaryColor: '#123456', secondaryColor: '#654321', [field]: bad } }))
        expect(r.status, `${field} ${bad}`).toBe(400)
      }
    }
    expect((await stored()).config.branding).toEqual(before)
    expect((await put(form({ branding: { primaryColor: '#ABC', secondaryColor: '0A2540' } }))).status).toBe(200)
    expect((await stored()).config.branding).toMatchObject({ primaryColor: '#aabbcc', secondaryColor: '#0a2540' })
  })
  it('un color malo ya guardado no llega a la página pública ni al pase', async () => {
    const evil = 'red;}</style><script>window.__x=1</script>'
    await setStored({ branding: { primaryColor: evil, secondaryColor: '"><img src=x onerror=alert(1)>' } })
    const info = await call('GET', '/api/public/info', { slug })
    expect(info.body.config.branding?.primaryColor).toBeUndefined()
    const html = await (await fetch(`${WEB_URL}/t/${slug}`)).text()
    expect(html).not.toContain('window.__x')
    expect(html).not.toContain('onerror=alert')
    expect(html).toContain('--color-primary:#635BFF')
    // Saving the form with those stored values cleans them.
    const r = await put(form({ branding: { primaryColor: evil, secondaryColor: '"><img src=x onerror=alert(1)>' } }))
    expect(r.status).toBe(200)
    expect((await stored()).config.branding.primaryColor).toBeUndefined()
  })
})

void API_URL
