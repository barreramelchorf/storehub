import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { as, call, fakeCustomer, publicOf, world } from './helpers'
import { setupTestAppleEnv, zipEntry } from '../src/__tests__/helpers/test-pkpass'

// "Cerca del local" (.kiro/specs/loyalty-geo-notices.md): permisos, validación, guardado, reemisión y contenido real del pase
// (filas guardadas por la API → buildPassData → .pkpass firmado con un certificado de prueba). Apple/Google reales no están en Compose.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const sql = postgres(DATABASE_URL, { max: 2 })
const store = () => world().a
const other = () => world().b
const admin = () => as(store(), 'admin')
const cashier = () => as(store(), 'cashier')
const platform = (id: string, body: unknown) => call('PUT', `/api/platform/tenants/${id}`, { headers: { 'x-platform-key': PLATFORM_KEY }, body })

const LOC = { lat: 19.4326, lng: -99.1332, confirmed: true }
let programId = ''
// Jobs queued for THIS program (the worker may already have run them: completed ones stay in the table for a while).
// The API queues the job after answering (not awaited): give it a moment before counting.
const refreshJobs = async () => { await new Promise((r) => setTimeout(r, 400)); return count() }
const count = async () => Number((await sql`select count(*)::int as n from pgboss.job where name = 'loyalty-program-refresh' and data->>'programId' = ${programId}`)[0].n)
const programBody = (nearby?: unknown, extra: Record<string, unknown> = {}) => ({
  name: 'Sellos nearby', pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1, rewardThreshold: 5, rewardDescription: 'Café gratis',
  ...(nearby ? { notifications: { nearby } } : {}), ...extra,
})
const dbNearby = async (id: string) => (await sql`select notifications->'nearby' as n from loyalty_programs where id = ${id}`)[0].n

beforeAll(async () => {
  await sql`delete from loyalty_programs where tenant_id in (${store().id}, ${other().id})`
  await platform(store().id, { loyaltyEnabled: true, multiProgramEnabled: true, cardTypesEnabled: true })
})
afterAll(async () => {
  await sql`delete from loyalty_programs where tenant_id in (${store().id}, ${other().id})`
  await platform(store().id, { loyaltyEnabled: true, multiProgramEnabled: false, cardTypesEnabled: false })
  await sql.end()
})

describe('permisos', () => {
  it('el cajero (loyalty.scan) no puede ver ni cambiar la ubicación; sin sesión tampoco', async () => {
    expect((await cashier().get('/api/admin/loyalty/location')).status).toBe(403)
    expect((await cashier().put('/api/admin/loyalty/location', LOC)).status).toBe(403)
    expect((await call('PUT', '/api/admin/loyalty/location', { slug: store().slug, body: LOC })).status).toBe(401)
  })
})

describe('guardar la ubicación', () => {
  it('sin programas: 409 en español; GET sin punto', async () => {
    const r = await admin().put('/api/admin/loyalty/location', LOC)
    expect(r.status).toBe(409)
    expect(r.body.error).toMatch(/programa/)
    expect((await admin().get('/api/admin/loyalty/location')).body).toMatchObject({ location: null })
  })

  it('crear el programa; encender sin ubicación se rechaza y no queda guardado', async () => {
    const created = await admin().post('/api/admin/loyalty/programs', programBody())
    expect(created.status).toBe(201)
    programId = created.body.id
    const r = await admin().put(`/api/admin/loyalty/programs/${programId}`, programBody({ enabled: true, message: '' }))
    expect(r.status).toBe(400)
    expect(r.body.error).toMatch(/ubicación/)
    expect(resolveEnabled(await dbNearby(programId))).toBe(false)
  })

  it('validación del lado del servidor: sin confirmar, (0,0), fuera de México, no numérico, NaN-como-texto', async () => {
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ lat: 19.4, lng: -99.1 }, /Confirma/],
      [{ lat: 19.4, lng: -99.1, confirmed: false }, /Confirma/],
      [{ lat: 0, lng: 0, confirmed: true }, /0, 0/],
      [{ lat: 19.4326, lng: 99.1332, confirmed: true }, /México/],
      [{ lat: 40.4, lng: -3.7, confirmed: true }, /México/],
      [{ lat: 95, lng: -99, confirmed: true }, /latitud/],
      [{ lat: '19.4', lng: -99.1, confirmed: true }, /número/],
      [{ lat: 19.4, confirmed: true }, /longitud/i],
      [{ lat: null, lng: null, confirmed: true }, /./],
    ]
    for (const [body, msg] of bad) {
      const r = await admin().put('/api/admin/loyalty/location', body)
      expect(r.status, JSON.stringify(body)).toBe(400)
      expect(r.body.error).toMatch(msg)
    }
    expect((await admin().get('/api/admin/loyalty/location')).body.location).toBeNull()
  })

  it('guarda el punto confirmado en el programa (redondeado a 6 decimales) y lo devuelve', async () => {
    const r = await admin().put('/api/admin/loyalty/location', { lat: 19.43260049, lng: -99.13320049, confirmed: true })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body).toMatchObject({ programs: 1, reissuedPrograms: 0, location: { lat: 19.4326, lng: -99.1332 } })
    const stored = await dbNearby(programId)
    expect(stored.location).toMatchObject({ lat: 19.4326, lng: -99.1332 })
    expect(stored.enabled).toBeUndefined() // guardar el punto no enciende nada
    const got = (await admin().get('/api/admin/loyalty/location')).body
    expect(got.location).toMatchObject({ lat: 19.4326, lng: -99.1332 })
    expect(got.addressChanged).toBe(false)
  })

  it('otra tienda no se ve afectada', async () => {
    expect((await as(other()).get('/api/admin/loyalty/location')).body.location).toBeNull()
  })
})

describe('encender y apagar en el programa', () => {
  it('validaciones del texto: más de 60 caracteres y variables no permitidas', async () => {
    let r = await admin().put(`/api/admin/loyalty/programs/${programId}`, programBody({ enabled: true, message: 'x'.repeat(61) }))
    expect(r.status).toBe(400)
    r = await admin().put(`/api/admin/loyalty/programs/${programId}`, programBody({ enabled: true, message: 'Hola {nombre}' }))
    expect(r.status).toBe(400)
    expect(r.body.error).toMatch(/\{nombre\}/)
    r = await admin().put(`/api/admin/loyalty/programs/${programId}`, programBody({ enabled: true, message: 'x'.repeat(60) }))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    r = await admin().put(`/api/admin/loyalty/programs/${programId}`, programBody({ enabled: false, message: '' }))
    expect(r.status).toBe(200)
  })

  it('encender reencola la reemisión del programa; el punto lo conserva el servidor aunque el formulario mande otro', async () => {
    const before = await refreshJobs()
    const r = await admin().put(`/api/admin/loyalty/programs/${programId}`, programBody({ enabled: true, message: 'Te faltan {faltan}', location: { lat: 1, lng: 1 } }))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await refreshJobs()).toBe(before + 1)
    const stored = await dbNearby(programId)
    expect(stored).toMatchObject({ enabled: true, message: 'Te faltan {faltan}', location: { lat: 19.4326, lng: -99.1332 } })
  })

  it('guardar sin cambiar nada de esto no reemite; un formulario viejo (sin el campo) no borra el punto', async () => {
    const before = await refreshJobs()
    const same = await admin().put(`/api/admin/loyalty/programs/${programId}`, programBody({ enabled: true, message: 'Te faltan {faltan}' }))
    expect(same.status).toBe(200)
    const legacy = await admin().put(`/api/admin/loyalty/programs/${programId}`, programBody())
    expect(legacy.status).toBe(200)
    expect(await refreshJobs()).toBe(before)
    expect(await dbNearby(programId)).toMatchObject({ enabled: true, location: { lat: 19.4326, lng: -99.1332 } })
  })

  it('cambiar el punto con el aviso encendido reencola; con el aviso apagado no', async () => {
    let before = await refreshJobs()
    let r = await admin().put('/api/admin/loyalty/location', { lat: 19.5, lng: -99.2, confirmed: true })
    expect(r.body).toMatchObject({ programs: 1, reissuedPrograms: 1 })
    expect(await refreshJobs()).toBe(before + 1)
    expect((await admin().put(`/api/admin/loyalty/programs/${programId}`, programBody({ enabled: false, message: '' }))).status).toBe(200)
    before = await refreshJobs()
    r = await admin().put('/api/admin/loyalty/location', LOC)
    expect(r.body.reissuedPrograms).toBe(0)
    expect(await refreshJobs()).toBe(before)
  })

  it('la página pública de inscripción avisa si está encendido (para la línea de transparencia)', async () => {
    expect((await publicOf(store()).get('/api/public/loyalty/enroll')).body.nearbyEnabled).toBe(false)
    await admin().put(`/api/admin/loyalty/programs/${programId}`, programBody({ enabled: true, message: '' }))
    expect((await publicOf(store()).get('/api/public/loyalty/enroll')).body.nearbyEnabled).toBe(true)
  })

  it('un programa nuevo hereda el punto, apagado; la tarjeta de regalo no se puede encender', async () => {
    const second = await admin().post('/api/admin/loyalty/programs', programBody(undefined, { name: 'Segundo' }))
    expect(second.status, JSON.stringify(second.body)).toBe(201)
    expect(await dbNearby(second.body.id)).toMatchObject({ enabled: false, location: { lat: 19.4326, lng: -99.1332 } })
    const gift = await admin().post('/api/admin/loyalty/programs', { name: 'Regalo', cardType: 'gift' })
    expect(gift.status, JSON.stringify(gift.body)).toBe(201)
    const r = await admin().put(`/api/admin/loyalty/programs/${gift.body.id}`, { name: 'Regalo', cardType: 'gift', notifications: { nearby: { enabled: true, message: '' } } })
    expect(r.status).toBe(400)
    expect(r.body.error).toMatch(/regalo/)
  })
})

const resolveEnabled = (n: any) => n?.enabled === true

describe('contenido real del pase (filas de la base → .pkpass firmado con certificado de prueba)', () => {
  it('encender solo agrega `locations`: ningún campo con changeMessage cambia; apagar lo quita; la tarjeta no elegible no la lleva', async () => {
    process.env.DATABASE_URL = DATABASE_URL
    setupTestAppleEnv()
    const { buildPassData } = await import('../src/lib/loyalty/pass-builder')
    const { buildApplePass } = await import('../src/lib/loyalty/apple-pass')

    const customer = fakeCustomer('nearby')
    const enrolled = await publicOf(store()).post('/api/public/loyalty/enroll', { ...customer, programId })
    expect(enrolled.status).toBe(201)
    const [card] = await sql`select id, serial_number, member_code, auth_token, customer_name, points, program_id from loyalty_cards where id = ${enrolled.body.cardId}`
    const cardRow = { id: card.id, serialNumber: card.serial_number, memberCode: card.member_code, authToken: card.auth_token, customerName: card.customer_name, points: card.points, programId: card.program_id }
    const passOf = async () => JSON.parse(zipEntry(await buildApplePass(await buildPassData(cardRow)), 'pass.json')!.toString())
    const notifying = (p: any) => ['primaryFields', 'secondaryFields', 'auxiliaryFields', 'headerFields', 'backFields'].flatMap((k) => p.storeCard[k] ?? []).filter((f: any) => f.changeMessage)
    const strip = ({ locations, ...rest }: any) => rest

    await admin().put(`/api/admin/loyalty/programs/${programId}`, programBody({ enabled: false, message: '' }))
    const off = await passOf()
    await admin().put(`/api/admin/loyalty/programs/${programId}`, programBody({ enabled: true, message: '' }))
    const on = await passOf()
    expect(off.locations).toBeUndefined()
    // Default text for a stamps card in progress, with the store's real name (the pass uses tenants.name).
    const [{ name }] = await sql`select name from tenants where id = ${store().id}`
    expect(on.locations).toEqual([{ latitude: 19.4326, longitude: -99.1332, relevantText: `Estás cerca de ${name}. ¡Pasa por tu sello!` }])
    expect(strip(on)).toEqual(strip(off))
    expect(notifying(on)).toEqual(notifying(off))

    // tarjeta anulada: sin ubicación en la siguiente emisión
    await sql`update loyalty_cards set status = 'voided' where id = ${card.id}`
    expect((await passOf()).locations).toBeUndefined()
    await sql`update loyalty_cards set status = 'blocked' where id = ${card.id}`
    expect((await passOf()).locations).toBeUndefined()
    await sql`update loyalty_cards set status = 'active' where id = ${card.id}`
    expect((await passOf()).locations).toBeDefined()

    // tienda demo: aunque tenga punto y esté encendido, el pase no lleva ubicación
    const [t] = await sql`select slug, config from tenants where id = ${store().id}`
    await sql`update tenants set config = config || '{"demo": true}'::jsonb where id = ${store().id}`
    expect((await passOf()).locations).toBeUndefined()
    await sql`update tenants set config = ${sql.json(t.config)} where id = ${store().id}`
    expect((await passOf()).locations).toBeDefined()
    await sql`delete from loyalty_cards where id = ${card.id}`
  })
})
