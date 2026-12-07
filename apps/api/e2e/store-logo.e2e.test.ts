import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import sharp from 'sharp'
import { API_URL, as, call, fakeCustomer, publicOf, world } from './helpers'

// Logo de la tienda: subida, validación, permisos, herencia programa → tienda y re-emisión de tarjetas.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const sql = postgres(DATABASE_URL, { max: 1 })
const PASSWORD = 'E2e-Pass-123!'

let programId: string
let createdProgram = false
let managerToken: string
const cardIds: string[] = []

const png = (w: number, h: number, alpha = 0.6) =>
  sharp({ create: { width: w, height: h, channels: 4, background: { r: 200, g: 30, b: 30, alpha } } }).png().toBuffer()

async function upload(path: string, token: string, slug: string, bytes: Buffer | null, name = 'logo.png', type = 'image/png') {
  const form = new FormData()
  if (bytes) form.append('file', new Blob([bytes], { type }), name)
  const res = await fetch(`${API_URL}${path}`, { method: 'POST', headers: { 'x-tenant-slug': slug, authorization: `Bearer ${token}` }, body: form })
  const text = await res.text()
  let body: any = text
  try { body = JSON.parse(text) } catch { /* text */ }
  return { status: res.status, body }
}
const storeUpload = (bytes: Buffer | null, who: 'admin' | 'cashier' | 'manager' = 'admin', name?: string, type?: string) => {
  const { a } = world()
  return upload('/api/admin/branding/logo', who === 'admin' ? a.adminToken : who === 'cashier' ? a.cashierToken : managerToken, a.slug, bytes, name, type)
}
const programUpload = (bytes: Buffer | null, who: 'admin' | 'cashier' | 'manager' = 'admin') => {
  const { a } = world()
  return upload('/api/admin/loyalty/logo', who === 'admin' ? a.adminToken : who === 'cashier' ? a.cashierToken : managerToken, a.slug, bytes)
}
const fetchPublic = (url: string) => fetch(`${API_URL}${new URL(url, 'http://x').pathname}`)

const settings = () => as(world().a)
async function putSettings(branding: Record<string, unknown>) {
  const cur = await settings().get('/api/admin/settings')
  return settings().put('/api/admin/settings', { name: cur.body.name, config: { ...cur.body.config, branding: { primaryColor: '#112233', secondaryColor: '#445566', ...branding } } })
}
const storeLogo = async () => (await publicOf(world().a).get('/api/public/info')).body.config?.branding?.logoUrl as string | undefined
const passUpdatedAt = async () => new Date((await sql`select pass_updated_at from loyalty_cards where id = ${cardIds[0]}`)[0].pass_updated_at).getTime()
/** Wait until the card stops being re-issued (the worker may touch it more than once) and return its time. */
async function settled() {
  let last = await passUpdatedAt()
  let stableSince = Date.now()
  while (Date.now() - stableSince < 2500) {
    await new Promise((r) => setTimeout(r, 250))
    const now = await passUpdatedAt()
    if (now !== last) { last = now; stableSince = Date.now() }
  }
  return last
}
async function bumpedWithin(before: number, ms: number) {
  const until = Date.now() + ms
  while (Date.now() < until) { if (await passUpdatedAt() > before) return true; await new Promise((r) => setTimeout(r, 250)) }
  return false
}

beforeAll(async () => {
  const { a } = world()
  const roles = (await as(a).get('/api/admin/roles')).body as any[]
  const email = `gerente@${a.slug}.invalid`
  const created = await as(a).post('/api/admin/users', { email, password: PASSWORD, roleId: roles.find((r) => r.name === 'gerente').id })
  expect(created.status).toBeLessThan(300)
  const login = await call('POST', '/api/auth/login', { slug: a.slug, body: { email, password: PASSWORD } })
  managerToken = login.body.accessToken

  const [p] = await sql`select id from loyalty_programs where tenant_id = ${a.id} order by created_at limit 1`
  if (p) { programId = p.id; await sql`update loyalty_programs set active = true, branding = '{}'::jsonb where id = ${programId}` }
  else {
    const c = await as(a).post('/api/admin/loyalty/programs', { name: 'Logo E2E', pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1 })
    expect(c.status).toBe(201)
    programId = c.body.id
    createdProgram = true
  }
  const r = await publicOf(a).post('/api/public/loyalty/enroll', { ...fakeCustomer('logo'), programId })
  expect([200, 201]).toContain(r.status)
  cardIds.push(r.body.cardId)
  await sql`insert into apple_pass_registrations (card_id, device_library_id, push_token) values (${cardIds[0]}, ${'dev-' + crypto.randomUUID()}, ${'tok-' + crypto.randomUUID()})`
})

afterAll(async () => {
  await putSettings({ logoUrl: null })
  await sql`delete from loyalty_cards where id in ${sql(cardIds)}`
  if (createdProgram) await sql`delete from loyalty_programs where id = ${programId}`
  else await sql`update loyalty_programs set branding = '{}'::jsonb where id = ${programId}`
  await sql.end()
})

describe('logo: permisos', () => {
  it('cajero: 403 en las dos subidas; gerente: sí al del programa, no al de la tienda; sin sesión: 401', async () => {
    const img = await png(900, 900)
    expect((await storeUpload(img, 'cashier')).status).toBe(403)
    expect((await programUpload(img, 'cashier')).status).toBe(403)
    expect((await storeUpload(img, 'manager')).status).toBe(403)
    const ok = await programUpload(img, 'manager')
    expect(ok.status).toBe(200)
    expect(ok.body.url).toContain('/logo/')
    const anon = await fetch(`${API_URL}/api/admin/branding/logo`, { method: 'POST', headers: { 'x-tenant-slug': world().a.slug } })
    expect(anon.status).toBe(401)
  })
})

describe('logo: subida y archivos', () => {
  it('guarda un PNG re-codificado de máximo 1024 px y sus íconos, servidos con caché larga', async () => {
    const r = await storeUpload(await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#2255aa' } }).jpeg().toBuffer(), 'admin', 'foto.jpg', 'image/jpeg')
    expect(r.status).toBe(200)
    expect(r.body.url).toMatch(new RegExp(`^/api/public/storage/tenants/${world().a.id}/logo/[0-9a-f]{32}/master\\.png$`))
    expect([r.body.width, r.body.height]).toEqual([1024, 683])
    const master = await fetchPublic(r.body.url)
    expect(master.status).toBe(200)
    expect(master.headers.get('content-type')).toBe('image/png')
    expect(master.headers.get('cache-control')).toContain('immutable')
    expect(await sharp(Buffer.from(await master.arrayBuffer())).metadata()).toMatchObject({ format: 'png', width: 1024, height: 683 })
    const icon32 = await fetchPublic(r.body.url.replace('master', 'icon-32'))
    expect(await sharp(Buffer.from(await icon32.arrayBuffer())).metadata()).toMatchObject({ width: 32, height: 32 })
    const touch = await fetchPublic(r.body.url.replace('master', 'icon-180'))
    expect(await sharp(Buffer.from(await touch.arrayBuffer())).metadata()).toMatchObject({ width: 180, height: 180, hasAlpha: false })
  })
  it('el mismo archivo da la misma URL', async () => {
    const img = await png(800, 800)
    expect((await storeUpload(img)).body.url).toBe((await storeUpload(img)).body.url)
  })
  it('rechaza lo que no es una imagen permitida, con mensajes en español', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900"><script>alert(1)</script></svg>')
    const cases: Array<[string, Buffer | null, RegExp]> = [
      ['svg', svg, /PNG, JPG o WebP/],
      ['svg disfrazado de png', svg, /PNG, JPG o WebP/],
      ['texto', Buffer.from('no soy una imagen'), /No se pudo leer/],
      ['vacío', Buffer.alloc(0), /0 bytes|Elige una imagen/],
      ['muy chica', await png(300, 300), /muy pequeña/],
      ['más de 10 MB', Buffer.alloc(11 * 1024 * 1024, 1), /10 MB/],
      ['sin archivo', null, /Elige una imagen/],
    ]
    for (const [label, bytes, msg] of cases) {
      const r = await storeUpload(bytes, 'admin', label === 'svg disfrazado de png' ? 'logo.png' : 'logo.svg', label === 'svg' ? 'image/svg+xml' : 'image/png')
      expect(r.status, label).toBe(400)
      expect(r.body.error, label).toMatch(msg)
    }
  })
})

describe('logo: guardar en la tienda (Configuración)', () => {
  it('el logo subido se guarda al guardar; guardar Configuración sin logoUrl lo conserva; null lo quita', async () => {
    const up = await storeUpload(await png(900, 900))
    expect((await putSettings({ logoUrl: up.body.url })).status).toBe(200)
    expect(await storeLogo()).toBe(up.body.url)
    // La pantalla de Configuración (versión vieja o sin tocar el logo) no manda logoUrl: se conserva.
    expect((await putSettings({})).status).toBe(200)
    expect(await storeLogo()).toBe(up.body.url)
    expect((await putSettings({ logoUrl: null })).status).toBe(200)
    expect(await storeLogo()).toBeUndefined()
  })
  it('rechaza un logo de otra tienda, uno externo, uno que ya no existe y tipos raros', async () => {
    const { a, b } = world()
    const other = await upload('/api/admin/branding/logo', b.adminToken, b.slug, await png(900, 900))
    const mine = await storeUpload(await png(901, 901))
    const missing = `/api/public/storage/tenants/${a.id}/logo/${'0'.repeat(32)}/master.png`
    for (const url of [other.body.url, 'https://externo.example/logo.png', missing, `/api/public/storage/tenants/${a.id}/products/x.webp`]) {
      const r = await putSettings({ logoUrl: url })
      expect(r.status, url).toBe(400)
      expect(r.body.error, url).toMatch(/logo/i)
    }
    expect((await putSettings({ logoUrl: 42 })).status).toBe(400)
    expect(await storeLogo()).toBeUndefined()
    expect((await putSettings({ logoUrl: mine.body.url })).status).toBe(200)
    await putSettings({ logoUrl: null })
    // Our path on another host is saved as the relative path (the store page never points elsewhere).
    expect((await putSettings({ logoUrl: `https://otro.example${mine.body.url}` })).status).toBe(200)
    expect(await storeLogo()).toBe(mine.body.url)
    await putSettings({ logoUrl: null })
  })
  it('un cajero no puede cambiar la configuración (ni el logo)', async () => {
    const cur = await settings().get('/api/admin/settings')
    const r = await as(world().a, 'cashier').put('/api/admin/settings', { name: cur.body.name, config: { branding: { logoUrl: null } } })
    expect(r.status).toBe(403)
  })
  it('queda un registro de auditoría del cambio', async () => {
    const up = await storeUpload(await png(902, 902))
    await putSettings({ logoUrl: up.body.url })
    await putSettings({ logoUrl: null })
    const rows = await sql`select event_type from audit_log where tenant_id = ${world().a.id} and event_type in ('logo_uploaded', 'store_logo_changed')`
    const types = rows.map((r) => r.event_type)
    expect(types).toContain('logo_uploaded')
    expect(types.filter((t) => t === 'store_logo_changed').length).toBeGreaterThanOrEqual(2)
  })
})

describe('logo: programa de lealtad', () => {
  it('el programa guarda su logo (ruta relativa) y rechaza el de otra tienda; sin logo propio hereda el de la tienda', async () => {
    const { a, b } = world()
    const storeImg = await storeUpload(await png(910, 910))
    const programImg = await programUpload(await png(920, 920))
    const other = await upload('/api/admin/loyalty/logo', b.adminToken, b.slug, await png(930, 930))
    const body = (logoUrl?: string) => ({ name: 'Logo E2E', active: true, pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1, branding: logoUrl ? { logoUrl } : {} })
    const enroll = async () => (await publicOf(a).get(`/api/public/loyalty/enroll?program=${programId}`)).body.branding.logoUrl as string | undefined

    await putSettings({ logoUrl: storeImg.body.url })
    expect(await enroll()).toBe(storeImg.body.url)

    expect((await as(a).put(`/api/admin/loyalty/programs/${programId}`, body(other.body.url))).status).toBe(400)
    expect((await as(a).put(`/api/admin/loyalty/programs/${programId}`, body('https://externo.example/x.png'))).status).toBe(400)
    const saved = await as(a).put(`/api/admin/loyalty/programs/${programId}`, body(programImg.body.url))
    expect(saved.status).toBe(200)
    expect(await enroll()).toBe(programImg.body.url)

    expect((await as(a).put(`/api/admin/loyalty/programs/${programId}`, body())).status).toBe(200)
    expect(await enroll()).toBe(storeImg.body.url)
    await putSettings({ logoUrl: null })
  })
})

describe('logo: las tarjetas instaladas se actualizan (worker)', () => {
  it('al cambiar el logo de la tienda se re-emite el programa que lo hereda; si tiene logo propio, no', async () => {
    const { a } = world()
    const first = await storeUpload(await png(940, 940))
    const second = await storeUpload(await png(950, 950))
    const third = await storeUpload(await png(960, 960))
    await as(a).put(`/api/admin/loyalty/programs/${programId}`, { name: 'Logo E2E', active: true, pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1, branding: {} })
    let before = await settled()
    await putSettings({ logoUrl: first.body.url })
    expect(await bumpedWithin(before, 8000), 'hereda el logo de la tienda: se re-emite').toBe(true)

    before = await settled()
    await putSettings({ logoUrl: first.body.url }) // mismo logo: no hay cambio
    expect(await bumpedWithin(before, 3000), 'mismo logo: nada').toBe(false)

    // el programa pone su propio logo: eso sí re-emite; después, cambiar el de la tienda ya no
    const own = await programUpload(await png(970, 970))
    before = await settled()
    await as(a).put(`/api/admin/loyalty/programs/${programId}`, { name: 'Logo E2E', active: true, pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1, branding: { logoUrl: own.body.url } })
    expect(await bumpedWithin(before, 8000), 'logo propio nuevo: se re-emite').toBe(true)
    before = await settled()
    await putSettings({ logoUrl: second.body.url })
    expect(await bumpedWithin(before, 3000), 'logo propio: el cambio de la tienda no lo toca').toBe(false)
    await putSettings({ logoUrl: third.body.url })
    await putSettings({ logoUrl: null })
  }, 120_000)
})
