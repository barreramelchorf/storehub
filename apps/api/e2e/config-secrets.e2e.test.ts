import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { call, API_URL, settleUsers } from './helpers'

// SD-1 / SD-2: no response shows a store's credentials, and saving Configuración without re-sending a token keeps it.
// Runs against the real API and database; the store is created through the platform API like the panel does.

const PLATFORM_KEY = process.env.E2E_PLATFORM_KEY ?? 'dev-platform-key-not-a-secret'
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PASSWORD = 'E2e-Test-Pass1!'
const sql = postgres(DATABASE_URL, { max: 1 })
const platform = (method: string, path: string, body?: unknown) => call(method, path, { headers: { 'x-platform-key': PLATFORM_KEY }, body })

const POINT = 'APP_USR-point-0000-CANARYPOINT-1234'
const MP = 'APP_USR-online-0000-CANARYMP-5678'
const FUTURE = 'future-secret-0000-CANARYFUTURE-9012'
const CANARIES = ['CANARYPOINT', 'CANARYMP', 'CANARYFUTURE', 'NEWLAND_CANARY']
const TOKENS = CANARIES.filter((x) => x !== 'NEWLAND_CANARY') // the terminal id is shown to the admin and the platform; it is not a credential
const ALLOWED_TOP = ['branding', 'contact', 'meta', 'modules', 'payments', 'social', 'weekStart']
const SECRET_KEY = /token|secret|password|passwd|api[-_]?key|private|credential|authorization/i

const slug = `e2e-cfg-${Date.now().toString(36)}`
let id = ''
let adminToken = ''
const admin = {
  get: (p: string) => call('GET', p, { slug, token: adminToken }),
  put: (p: string, body: unknown) => call('PUT', p, { slug, token: adminToken, body }),
  post: (p: string, body: unknown) => call('POST', p, { slug, token: adminToken, body }),
}
const stored = async () => (await sql`select config from tenants where id = ${id}`)[0].config as any
const has = (v: unknown, s: string) => JSON.stringify(v).includes(s)
/** Nothing outside the allow-list; empty sections are simply absent. */
function onlyAllowed(config: Record<string, unknown>) {
  expect(Object.keys(config).filter((k) => !ALLOWED_TOP.includes(k))).toEqual([])
  for (const k of ['branding', 'contact', 'meta', 'modules', 'payments']) expect(config, k).toHaveProperty(k)
}
function keysOf(v: unknown, out: string[] = []) { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); keysOf(x, out) } return out }

/** What Configuración sends when the admin saves without touching the tokens (the page never has them). */
const formSave = (over: Record<string, unknown> = {}, payments: Record<string, unknown> = { pointTerminalId: 'NEWLAND_CANARY' }) => ({
  name: 'E2E Config',
  config: {
    branding: { primaryColor: '#123456', secondaryColor: '#654321' },
    contact: { phone: '5512345678' }, social: {}, meta: { title: 'E2E Config' }, weekStart: 1,
    modules: { cashSessions: false },
    payments,
    ...over,
  },
})

beforeAll(async () => {
  const adminEmail = `admin@${slug}.invalid`
  const created = await platform('POST', '/api/platform/tenants', {
    name: 'E2E Config', slug, adminEmail, adminPassword: PASSWORD,
    config: {
      branding: { primaryColor: '#111111', secondaryColor: '#222222' }, contact: { phone: '5500000000' }, social: {}, meta: { title: 'E2E Config' },
      payments: { pointAccessToken: POINT, mercadoPagoAccessToken: MP, pointTerminalId: 'NEWLAND_CANARY' },
      futureSecret: FUTURE,
    },
  })
  expect(created.status).toBe(201)
  id = created.body.tenant.id
  await settleUsers({ tenantId: id })
  // The creation response itself must not carry the credentials.
  for (const c of TOKENS) expect(has(created.body, c), `POST platform muestra ${c}`).toBe(false)
  const login = await call('POST', '/api/auth/login', { slug, body: { email: adminEmail, password: PASSWORD } })
  expect(login.status).toBe(200)
  adminToken = login.body.accessToken
})

afterAll(async () => {
  await sql`delete from sales where tenant_id = ${id}`
  await sql`delete from tenants where id = ${id}`
  await sql.end()
})

describe('SD-1: las respuestas públicas solo traen la lista blanca', () => {
  it('/api/public/info: sin credenciales ni claves desconocidas, con lo que usa la web', async () => {
    const r = await call('GET', '/api/public/info', { slug })
    expect(r.status).toBe(200)
    onlyAllowed(r.body.config)
    for (const c of CANARIES) expect(has(r.body, c), c).toBe(false)
    expect(keysOf(r.body.config).filter((k) => SECRET_KEY.test(k))).toEqual([])
    expect(r.body.config.payments).toEqual({ pointEnabled: true, mercadoPagoEnabled: false })
    expect(r.body.config.branding.primaryColor).toBe('#111111')
    expect(r.body.config.modules.pos).toBe(true)
    expect(r.body.config.meta.title).toBe('E2E Config')
    expect(r.body.config.contact.phone).toBe('5500000000')
  })

  it('con un dominio propio responde igual de limpio', async () => {
    const domain = `${slug}.example.test`
    expect((await platform('PUT', `/api/platform/tenants/${id}`, { customDomain: domain })).status).toBe(200)
    const r = await fetch(`${API_URL}/api/public/info`, { headers: { 'x-forwarded-host': domain } })
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.slug).toBe(slug)
    for (const c of CANARIES) expect(JSON.stringify(body)).not.toContain(c)
    onlyAllowed(body.config)
    await platform('PUT', `/api/platform/tenants/${id}`, { customDomain: '' })
  })

  it('ninguna ruta pública de la tienda deja salir las credenciales de prueba', async () => {
    for (const path of ['/api/public/info', '/api/public/products', '/api/public/categories', '/api/public/campaigns', '/api/public/loyalty/programs']) {
      const r = await call('GET', path, { slug })
      for (const c of CANARIES) expect(JSON.stringify(r.body), `${path} muestra ${c}`).not.toContain(c)
    }
  })

  it('una clave nueva con secreto en config no sale a público (regresión de SEC-001)', async () => {
    await sql`update tenants set config = config || ${sql.json({ anotherSecret: 'CANARYFUTURE', branding: { primaryColor: '#111111', secondaryColor: '#222222', apiKey: 'CANARYFUTURE' } })} where id = ${id}`
    const r = await call('GET', '/api/public/info', { slug })
    onlyAllowed(r.body.config)
    expect(has(r.body, 'CANARYFUTURE')).toBe(false)
  })
})

describe('SD-2: plataforma y Configuración no devuelven tokens', () => {
  it('GET /api/platform/tenants no trae ninguna credencial de ninguna tienda', async () => {
    const r = await platform('GET', '/api/platform/tenants')
    expect(r.status).toBe(200)
    expect(r.body.length).toBeGreaterThan(0)
    for (const c of TOKENS) expect(has(r.body, c), c).toBe(false)
    const mine = r.body.find((t: any) => t.id === id)
    expect(mine.config.payments).toMatchObject({ hasPointAccessToken: true, pointAccessTokenHint: '1234', hasMercadoPagoAccessToken: true, mercadoPagoAccessTokenHint: '5678' })
    expect(mine.config.modules.pos).toBe(true)
    expect(Object.keys(mine).sort()).toEqual(['config', 'createdAt', 'customDomain', 'demo', 'giro', 'id', 'name', 'slug'])
  })

  it('PUT de plataforma no devuelve credenciales y no las toca', async () => {
    const r = await platform('PUT', `/api/platform/tenants/${id}`, { cardTypesEnabled: false, loyaltyEnabled: true })
    expect(r.status).toBe(200)
    for (const c of TOKENS) expect(has(r.body, c), c).toBe(false)
    expect((await stored()).payments.pointAccessToken).toBe(POINT)
  })

  it('GET /api/admin/settings: solo "hay token" y los últimos 4 caracteres', async () => {
    const r = await admin.get('/api/admin/settings')
    expect(r.status).toBe(200)
    for (const c of TOKENS) expect(has(r.body, c), c).toBe(false)
    expect(r.body.config.payments).toEqual({
      hasMercadoPagoAccessToken: true, mercadoPagoAccessTokenHint: '5678',
      hasPointAccessToken: true, pointAccessTokenHint: '1234', pointTerminalId: 'NEWLAND_CANARY',
    })
    expect(Object.keys(r.body).sort()).toEqual(['config', 'createdAt', 'customDomain', 'giro', 'id', 'name', 'slug'])
  })

  it('guardar Configuración sin tocar los tokens NO los borra (Point de Xalli)', async () => {
    const r = await admin.put('/api/admin/settings', formSave())
    expect(r.status).toBe(200)
    for (const c of TOKENS) expect(has(r.body, c), `PUT muestra ${c}`).toBe(false)
    const c = await stored()
    expect(c.payments).toEqual({ pointAccessToken: POINT, mercadoPagoAccessToken: MP, pointTerminalId: 'NEWLAND_CANARY' })
    // Point still counts as available for the POS.
    expect((await call('GET', '/api/public/info', { slug })).body.config.payments.pointEnabled).toBe(true)
    // The same when the browser sends empty strings, or a whole payments object that is empty, or none at all.
    for (const p of [{ pointAccessToken: '', mercadoPagoAccessToken: '', pointTerminalId: 'NEWLAND_CANARY' }, { pointTerminalId: 'NEWLAND_CANARY' }]) {
      expect((await admin.put('/api/admin/settings', formSave({}, p))).status).toBe(200)
      expect((await stored()).payments).toEqual({ pointAccessToken: POINT, mercadoPagoAccessToken: MP, pointTerminalId: 'NEWLAND_CANARY' })
    }
    const noPayments = formSave(); delete (noPayments.config as any).payments
    expect((await admin.put('/api/admin/settings', noPayments)).status).toBe(200)
    expect((await stored()).payments).toEqual({ pointAccessToken: POINT, mercadoPagoAccessToken: MP, pointTerminalId: 'NEWLAND_CANARY' })
  })

  it('el Point (simulador) cobra después de guardar Configuración', async () => {
    // Needs sales.create; the admin has it. The simulator is enabled in the local stack (POINT_MOCK=true).
    const r = await admin.post('/api/admin/point/charge', { amount: 10 })
    expect(r.status).toBe(200)
    expect(r.body.orderId).toBeTruthy()
  })

  it('enviar un token nuevo lo reemplaza; solo cambia ese', async () => {
    const r = await admin.put('/api/admin/settings', formSave({}, { pointAccessToken: ' APP_USR-new-0000-CANARYPOINT-9999 ', pointTerminalId: 'NEWLAND_CANARY' }))
    expect(r.status).toBe(200)
    expect((await stored()).payments).toEqual({ pointAccessToken: 'APP_USR-new-0000-CANARYPOINT-9999', mercadoPagoAccessToken: MP, pointTerminalId: 'NEWLAND_CANARY' })
    expect(r.body.config.payments.pointAccessTokenHint).toBe('9999')
  })

  it('null quita el token; la terminal vacía se borra; el otro token sigue', async () => {
    const r = await admin.put('/api/admin/settings', formSave({}, { pointAccessToken: null, pointTerminalId: '' }))
    expect(r.status).toBe(200)
    expect((await stored()).payments).toEqual({ mercadoPagoAccessToken: MP })
    expect((await call('GET', '/api/public/info', { slug })).body.config.payments.pointEnabled).toBe(false)
    expect(r.body.config.payments).toMatchObject({ hasPointAccessToken: false, hasMercadoPagoAccessToken: true, pointTerminalId: '' })
  })

  it('una tienda sin configuración de pagos responde bien y guardar no inventa tokens', async () => {
    const other = `e2e-cfg2-${Date.now().toString(36)}`
    const created = await platform('POST', '/api/platform/tenants', { name: 'E2E Sin Pagos', slug: other, adminEmail: `admin@${other}.invalid`, adminPassword: PASSWORD })
    expect(created.status).toBe(201)
    await settleUsers({ tenantId: created.body.tenant.id })
    try {
      const login = await call('POST', '/api/auth/login', { slug: other, body: { email: `admin@${other}.invalid`, password: PASSWORD } })
      const token = login.body.accessToken
      const g = await call('GET', '/api/admin/settings', { slug: other, token })
      expect(g.status).toBe(200)
      expect(g.body.config.payments).toEqual({ hasMercadoPagoAccessToken: false, mercadoPagoAccessTokenHint: null, hasPointAccessToken: false, pointAccessTokenHint: null, pointTerminalId: '' })
      const p = await call('PUT', '/api/admin/settings', { slug: other, token, body: formSave({}, { pointTerminalId: '' }) })
      expect(p.status).toBe(200)
      const row = (await sql`select config from tenants where id = ${created.body.tenant.id}`)[0].config as any
      expect(row.payments).toBeUndefined()
    } finally {
      await sql`delete from tenants where id = ${created.body.tenant.id}`
    }
  })
})
