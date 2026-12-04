import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { as, fakeCustomer, lastSegment, publicOf, world } from './helpers'

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const sql = postgres(DATABASE_URL, { max: 1 })
afterAll(async () => { await sql.end() })

let programId: string

beforeAll(async () => {
  const { a } = world()
  const r = await as(a).post('/api/admin/loyalty/programs', {
    name: 'Sellos E2E', pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1,
    rewardThreshold: 5, rewardDescription: 'Café gratis',
  })
  expect(r.status).toBe(201)
  programId = r.body.id
})

async function enroll(tag: string) {
  const { a } = world()
  const customer = fakeCustomer(tag)
  const r = await publicOf(a).post('/api/public/loyalty/enroll', { ...customer, programId })
  return { customer, r }
}

describe('lealtad: inscripción', () => {
  it('la página pública muestra el programa', async () => {
    const r = await publicOf(world().a).get('/api/public/loyalty/enroll')
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ programId, programName: 'Sellos E2E', rewardThreshold: 5 })
  })

  it('crea la tarjeta con puntos de bienvenida; sin Apple/Google configurados no hay enlaces', async () => {
    const { customer, r } = await enroll('alta')
    expect(r.status).toBe(201)
    expect(r.body.cardId).toMatch(/^[0-9a-f-]{36}$/)
    // Apple/Google certificates are not loaded in Compose: this path is NOT covered (see docs/local-testing.md).
    expect(r.body.appleUrl).toBeNull()
    expect(r.body.googleUrl).toBeNull()

    const card = await as(world().a).get(`/api/admin/loyalty/cards/${r.body.cardId}`)
    expect(card.status).toBe(200)
    expect(card.body.points).toBe(1)
    expect(card.body.customerEmail).toBe(customer.customerEmail)
  })

  it('datos inválidos: mensaje en español', async () => {
    const r = await publicOf(world().a).post('/api/public/loyalty/enroll', {
      customerName: 'X', customerEmail: 'no-es-correo', customerPhone: '123', programId,
    })
    expect(r.status).toBe(400)
    expect(typeof r.body.error).toBe('string')
    expect(r.body.error).toMatch(/Correo inválido|Teléfono inválido/)
  })

  it('inscribirse otra vez con el mismo correo no crea otra tarjeta: manda recuperación', async () => {
    const { customer, r } = await enroll('duplicado')
    expect(r.status).toBe(201)
    const again = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...customer, programId })
    expect(again.status).toBe(200)
    expect(again.body).toEqual({ recovery: true, matchedBy: 'email' })

    const [{ n }] = await sql`select count(*)::int as n from loyalty_cards where tenant_id = ${world().a.id} and lower(customer_email) = ${customer.customerEmail}`
    expect(n).toBe(1)
  })

  it('la misma persona en la tienda B no choca con la tienda A', async () => {
    const { b } = world()
    const p = await as(b).post('/api/admin/loyalty/programs', { name: 'B', welcomePoints: 0 })
    expect(p.status).toBe(201)
    const customer = fakeCustomer('cruzado')
    const inA = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...customer, programId })
    const inB = await publicOf(b).post('/api/public/loyalty/enroll', { ...customer, programId: p.body.id })
    expect(inA.status).toBe(201)
    expect(inB.status).toBe(201)
  })
})

describe('lealtad: recuperación con datos faltantes', () => {
  it('pide celular y fecha completa antes de entregar; un dato mal escrito no gasta el enlace', async () => {
    const { a } = world()
    const { customer, r } = await enroll('faltantes')
    expect(r.status).toBe(201)
    // Imported card: no phone and a birthday without year.
    await sql`update loyalty_cards set customer_phone = null, birth_year_unknown = true, birth_date = '2000-03-14' where id = ${r.body.cardId}`

    // The customer asks again with the same email: a recovery link is created (email delivery is not part of Compose).
    const again = await publicOf(a).post('/api/public/loyalty/enroll', { ...customer, programId })
    expect(again.body.recovery).toBe(true)
    const [row] = await sql`select token from loyalty_recovery_tokens where card_id = ${r.body.cardId} and used_at is null order by created_at desc limit 1`
    const token: string = row.token

    const info = await publicOf(a).get(`/api/public/loyalty/recover/${token}`)
    expect(info.status).toBe(200)
    expect(info.body.missing).toEqual({ phone: true, birthDate: true })
    expect(info.body.birthMonthDay).toBe('03-14')

    const noPhone = await publicOf(a).post(`/api/public/loyalty/recover/${token}`, {})
    expect(noPhone.status).toBe(400)
    expect(noPhone.body.error).toBe('Escribe tu celular')

    const badPhone = await publicOf(a).post(`/api/public/loyalty/recover/${token}`, { customerPhone: '123' })
    expect(badPhone.status).toBe(400)
    expect(badPhone.body.error).toBe('El celular debe tener 10 dígitos')

    const noDate = await publicOf(a).post(`/api/public/loyalty/recover/${token}`, { customerPhone: '5512345678' })
    expect(noDate.status).toBe(400)
    expect(noDate.body.error).toBe('Escribe tu fecha de nacimiento completa')

    // None of the failures spent the link.
    expect((await publicOf(a).get(`/api/public/loyalty/recover/${token}`)).status).toBe(200)

    const done = await publicOf(a).post(`/api/public/loyalty/recover/${token}`, { customerPhone: '5512345678', birthDate: '1990-03-14' })
    expect(done.status).toBe(200)
    expect(done.body.customerName).toBe(customer.customerName)

    const [card] = await sql`select customer_phone, birth_year_unknown, birth_date::text from loyalty_cards where id = ${r.body.cardId}`
    expect(card.customer_phone).toBe('5512345678')
    expect(card.birth_year_unknown).toBe(false)
    expect(card.birth_date).toBe('1990-03-14')

    const reused = await publicOf(a).post(`/api/public/loyalty/recover/${token}`, { customerPhone: '5512345678', birthDate: '1990-03-14' })
    expect(reused.status).toBe(410)
    expect(reused.body.error).toBe('Este enlace ya fue usado')
  })

  it('un enlace inventado da 404 y un enlace de otra tienda no sirve', async () => {
    const { a, b } = world()
    expect((await publicOf(a).get('/api/public/loyalty/recover/nope')).status).toBe(404)

    const { r } = await enroll('otra-tienda')
    const issued = await as(a).post(`/api/admin/loyalty/cards/${r.body.cardId}/handoff`)
    const token = lastSegment(issued.body.url)
    expect((await publicOf(b).get(`/api/public/loyalty/recover/${token}`)).status).toBe(404)
  })
})

describe('lealtad: «Entregar tarjeta»', () => {
  it('el admin genera el enlace; dura 10 minutos y se muestra como pendiente', async () => {
    const { a } = world()
    const { r } = await enroll('entregar')
    const res = await as(a).post(`/api/admin/loyalty/cards/${r.body.cardId}/handoff`)
    expect(res.status).toBe(201)
    expect(res.body.url).toMatch(new RegExp(`/t/${a.slug}/loyalty/recover/[0-9a-f]{48}$`))
    const minutes = (Date.parse(res.body.expiresAt) - Date.now()) / 60000
    expect(minutes).toBeGreaterThan(9)
    expect(minutes).toBeLessThanOrEqual(10)

    const state = await as(a).get(`/api/admin/loyalty/cards/${r.body.cardId}/handoff/${res.body.handoffId}`)
    expect(state.body).toEqual({ status: 'pending' })
  })

  it('el cajero recibe 403 y no se crea ningún enlace', async () => {
    const { a } = world()
    const { r } = await enroll('cajero-403')
    const res = await as(a, 'cashier').post(`/api/admin/loyalty/cards/${r.body.cardId}/handoff`)
    expect(res.status).toBe(403)
    const [{ n }] = await sql`select count(*)::int as n from loyalty_recovery_tokens where card_id = ${r.body.cardId}`
    expect(n).toBe(0)
  })

  it('sirve una sola vez; el panel lo ve como usado', async () => {
    const { a } = world()
    const { r } = await enroll('una-vez')
    const res = await as(a).post(`/api/admin/loyalty/cards/${r.body.cardId}/handoff`)
    const token = lastSegment(res.body.url)

    const first = await publicOf(a).post(`/api/public/loyalty/recover/${token}`, {})
    expect(first.status).toBe(200)
    expect(first.body.points).toBe(1)
    const second = await publicOf(a).post(`/api/public/loyalty/recover/${token}`, {})
    expect(second.status).toBe(410)

    const state = await as(a).get(`/api/admin/loyalty/cards/${r.body.cardId}/handoff/${res.body.handoffId}`)
    expect(state.body).toEqual({ status: 'used' })
  })

  it('un enlace nuevo deja sin efecto al anterior', async () => {
    const { a } = world()
    const { r } = await enroll('reemplazo')
    const one = await as(a).post(`/api/admin/loyalty/cards/${r.body.cardId}/handoff`)
    const two = await as(a).post(`/api/admin/loyalty/cards/${r.body.cardId}/handoff`)
    expect((await publicOf(a).get(`/api/public/loyalty/recover/${lastSegment(one.body.url)}`)).status).toBe(410)
    expect((await publicOf(a).get(`/api/public/loyalty/recover/${lastSegment(two.body.url)}`)).status).toBe(200)
  })

  it('un enlace vencido da 410', async () => {
    const { a } = world()
    const { r } = await enroll('vencido')
    const res = await as(a).post(`/api/admin/loyalty/cards/${r.body.cardId}/handoff`)
    await sql`update loyalty_recovery_tokens set expires_at = now() - interval '1 minute' where id = ${res.body.handoffId}`
    const get = await publicOf(a).get(`/api/public/loyalty/recover/${lastSegment(res.body.url)}`)
    expect(get.status).toBe(410)
    expect(get.body.error).toBe('Este enlace expiró')
    const state = await as(a).get(`/api/admin/loyalty/cards/${r.body.cardId}/handoff/${res.body.handoffId}`)
    expect(state.body).toEqual({ status: 'expired' })
  })

  it('no se entrega una tarjeta bloqueada', async () => {
    const { a } = world()
    const { r } = await enroll('bloqueada')
    const block = await as(a).post(`/api/admin/loyalty/cards/${r.body.cardId}/block`)
    expect(block.status).toBe(200)
    const res = await as(a).post(`/api/admin/loyalty/cards/${r.body.cardId}/handoff`)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('Este cliente está bloqueado; no se le puede entregar la tarjeta.')
  })
})
