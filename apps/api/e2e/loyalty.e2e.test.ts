import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { as, call, fakeCustomer, lastSegment, publicOf, world } from './helpers'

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

  it('el cajero puede entregar una tarjeta de sellos (queda su usuario en la auditoría); un almacenista (sin loyalty.scan) recibe 403 y no se crea enlace', async () => {
    const { a } = world()
    const { r } = await enroll('cajero-entrega')
    const res = await as(a, 'cashier').post(`/api/admin/loyalty/cards/${r.body.cardId}/handoff`)
    expect(res.status).toBe(201)
    const rows = await sql`select user_id from audit_log where entity_id = ${r.body.cardId} and event_type = 'loyalty_card_handoff'`
    expect(rows.map((x) => x.user_id)).toEqual([a.cashierId])

    const { r: r2 } = await enroll('almacenista-403')
    const roles = (await as(a).get('/api/admin/roles')).body as any[]
    const email = `almacen-${Date.now().toString(36)}@${a.slug}.invalid`
    const user = await as(a).post('/api/admin/users', { email, password: 'E2e-Test-Pass1!', roleId: roles.find((x) => x.name === 'almacenista').id })
    expect(user.status, JSON.stringify(user.body)).toBe(201)
    const login = await call('POST', '/api/auth/login', { slug: a.slug, body: { email, password: 'E2e-Test-Pass1!' } })
    const denied = await call('POST', `/api/admin/loyalty/cards/${r2.body.cardId}/handoff`, { slug: a.slug, token: login.body.accessToken, body: {} })
    expect(denied.status).toBe(403)
    const [{ n }] = await sql`select count(*)::int as n from loyalty_recovery_tokens where card_id = ${r2.body.cardId}`
    expect(n).toBe(0)
    await sql`delete from users where id = ${user.body.id}`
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

describe('lealtad: detalle del cliente e historial', () => {
  // One enrollment for the whole block: the public enroll endpoint allows 60 per hour per IP and the suite
  // has to be runnable twice in a row.
  let cardId: string
  let customer: ReturnType<typeof fakeCustomer>
  const PAGE_TOTAL = 28 // welcome points + 2 hand-made movements + 25 pagination movements

  beforeAll(async () => {
    const { a } = world()
    const e = await enroll('detalle')
    expect(e.r.status).toBe(201)
    cardId = e.r.body.cardId
    customer = e.customer
    await sql`update loyalty_cards set birth_year_unknown = true, birth_date = '2000-03-14', last_scan_at = now(), total_visits = 2, points = 7 where id = ${cardId}`
    await sql`update loyalty_transactions set created_at = now() - interval '1 day' where card_id = ${cardId}` // the welcome points are the oldest
    await sql`insert into apple_pass_registrations (card_id, device_library_id, push_token) values (${cardId}, 'dev-e2e-1', 'tok-1'), (${cardId}, 'dev-e2e-2', 'tok-2')`
    await sql`insert into loyalty_transactions (tenant_id, card_id, type, points, balance_after, performed_by, note, created_at) values
      (${a.id}, ${cardId}, 'earn', 1, 6, ${a.adminId}, 'Visita de prueba', now() - interval '2 hours'),
      (${a.id}, ${cardId}, 'adjust', 1, 7, null, 'Migración de prueba', now() - interval '1 hour')`
    for (let i = 1; i <= 25; i++) {
      await sql`insert into loyalty_transactions (tenant_id, card_id, type, points, balance_after, note, created_at)
        values (${a.id}, ${cardId}, 'earn', 1, ${i}, ${'mov-' + i}, now() - (${30 - i} || ' minutes')::interval)`
    }
  })

  it('el admin ve los datos del cliente; sin credenciales del pase', async () => {
    const res = await as(world().a).get(`/api/admin/loyalty/cards/${cardId}`)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      customerName: customer.customerName, customerEmail: customer.customerEmail, customerPhone: customer.customerPhone,
      birthYearUnknown: true, birthDate: '2000-03-14', points: 7, totalVisits: 2, status: 'active',
      prizesAvailable: 1, appleDevices: 2,
      program: { name: 'Sellos E2E', rewardThreshold: 5 },
    })
    expect(res.body.memberCode).toMatch(/^[0-9A-Z]{8}$/)
    expect(res.body.lastScanAt).toBeTruthy()
    expect(res.body.authToken).toBeUndefined()
    expect(res.body.serialNumber).toBeUndefined()
  })

  it('el historial va del más reciente al más viejo, con quién lo hizo ("Sistema" = sin usuario)', async () => {
    const res = await as(world().a).get(`/api/admin/loyalty/cards/${cardId}?pageSize=100`)
    const { items, total, page } = res.body.transactions
    expect(total).toBe(PAGE_TOTAL)
    expect(page).toBe(1)
    expect(items).toHaveLength(PAGE_TOTAL)
    const byNote = (n: string) => items.find((t: any) => t.note === n)
    expect(byNote('Migración de prueba')).toMatchObject({ type: 'adjust', points: 1, balanceAfter: 7, performedByName: null })
    expect(byNote('Visita de prueba')).toMatchObject({ type: 'earn', points: 1, balanceAfter: 6 })
    expect(byNote('Visita de prueba').performedByName).toBeTruthy()
    expect(items[items.length - 1].note).toBe('Puntos de bienvenida (registro)')
    // mov-25 (5 min ago) is the newest; the migration (1 h ago) comes before the visit (2 h ago).
    expect(items[0].note).toBe('mov-25')
    expect(items.findIndex((t: any) => t.note === 'Migración de prueba')).toBeLessThan(items.findIndex((t: any) => t.note === 'Visita de prueba'))
  })

  it('pagina sin repetir ni saltar movimientos', async () => {
    const { a } = world()
    const get = (n: number) => as(a).get(`/api/admin/loyalty/cards/${cardId}?page=${n}&pageSize=10`)
    const [p1, p2, p3] = [await get(1), await get(2), await get(3)]
    expect(p1.body.transactions).toMatchObject({ page: 1, pageSize: 10, total: PAGE_TOTAL })
    expect(p1.body.transactions.items).toHaveLength(10)
    expect(p2.body.transactions.items).toHaveLength(10)
    expect(p3.body.transactions.items).toHaveLength(8)
    expect(p1.body.transactions.items[0].note).toBe('mov-25')
    expect(p2.body.transactions.items[0].note).toBe('mov-15')
    const all = [p1, p2, p3].flatMap((p) => p.body.transactions.items.map((t: any) => t.id))
    expect(new Set(all).size).toBe(PAGE_TOTAL)
    const dates = [p1, p2, p3].flatMap((p) => p.body.transactions.items.map((t: any) => Date.parse(t.createdAt)))
    expect(dates).toEqual([...dates].sort((x, y) => y - x))
    // A page past the end is empty; junk values fall back to the defaults instead of failing.
    expect((await get(9)).body.transactions.items).toEqual([])
    const junk = await as(a).get(`/api/admin/loyalty/cards/${cardId}?page=abc&pageSize=-5`)
    expect(junk.status).toBe(200)
    expect(junk.body.transactions.items.length).toBeGreaterThan(0)
  })

  it('el cajero recibe 403', async () => {
    const res = await as(world().a, 'cashier').get(`/api/admin/loyalty/cards/${cardId}`)
    expect(res.status).toBe(403)
    expect(res.body.customerEmail).toBeUndefined()
  })

  it('una tarjeta de otra tienda da 404, y una inventada también', async () => {
    const { a, b } = world()
    const res = await as(b).get(`/api/admin/loyalty/cards/${cardId}`)
    expect(res.status).toBe(404)
    expect(res.body.customerEmail).toBeUndefined()
    expect((await as(a).get('/api/admin/loyalty/cards/00000000-0000-0000-0000-000000000000')).status).toBe(404)
  })

  it('un movimiento de otra tienda que apunte a la tarjeta no aparece', async () => {
    const { a, b } = world()
    await sql`insert into loyalty_transactions (tenant_id, card_id, type, points, balance_after, note) values (${b.id}, ${cardId}, 'earn', 1, 1, 'ajeno')`
    const res = await as(a).get(`/api/admin/loyalty/cards/${cardId}?pageSize=100`)
    expect(res.body.transactions.items.map((t: any) => t.note)).not.toContain('ajeno')
    expect(res.body.transactions.total).toBe(PAGE_TOTAL)
  })

  it('sin meta no hay premios, y sin dispositivos dice 0', async () => {
    const { a } = world()
    await sql`update loyalty_programs set reward_threshold = null where id = ${programId}`
    await sql`delete from apple_pass_registrations where card_id = ${cardId}`
    try {
      const res = await as(a).get(`/api/admin/loyalty/cards/${cardId}`)
      expect(res.body.prizesAvailable).toBe(0)
      expect(res.body.appleDevices).toBe(0)
    } finally {
      await sql`update loyalty_programs set reward_threshold = 5 where id = ${programId}`
    }
  })
})
