import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { as, call, fakeCustomer, publicOf, world } from './helpers'

// Coupon cards (.kiro/specs/loyalty-card-types.md, part 3): one (or a few) uses, an expiry fixed on the card when it is
// issued, an optional limit of coupons per program. Used only with the QR, once per requestId, two cashiers at once.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const sql = postgres(DATABASE_URL, { max: 2 })
const platform = (id: string, body: unknown) => call('PUT', `/api/platform/tenants/${id}`, { headers: { 'x-platform-key': PLATFORM_KEY }, body })

let cpId = ''
const admin = () => as(world().a, 'admin')
const cashier = () => as(world().a, 'cashier')
const rules = (over: Record<string, unknown> = {}) => ({ description: '2x1 en cafés', uses: 1, validity: { mode: 'none' }, maxCards: null, ...over })
const setRules = (over: Record<string, unknown> = {}) => admin().put(`/api/admin/loyalty/programs/${cpId}`, { name: 'Cupón E2E', typeConfig: rules(over) })
const code = async (cardId: string) => (await sql`select member_code from loyalty_cards where id = ${cardId}`)[0].member_code as string
const card = async (cardId: string) => (await sql`select uses_left, expires_at, points, balance_cents, total_visits, status from loyalty_cards where id = ${cardId}`)[0]
const ledger = (cardId: string) => sql`select id, type, points, balance_after, amount_cents, request_id, note, reverses_tx_id from loyalty_transactions where card_id = ${cardId} order by created_at, id`
async function enroll(programId = cpId) {
  const r = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...fakeCustomer('cupon'), programId })
  return r
}
async function newCoupon() {
  const r = await enroll()
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return { id: r.body.cardId as string, code: await code(r.body.cardId) }
}
const use = (c: string, requestId = randomUUID(), who: 'admin' | 'cashier' = 'cashier') =>
  as(world().a, who).post('/api/admin/loyalty/operate', { code: c, requestId, op: 'coupon' })

beforeAll(async () => {
  const { a } = world()
  expect((await platform(a.id, { multiProgramEnabled: true, cardTypesEnabled: true })).status).toBe(200)
  const r = await admin().post('/api/admin/loyalty/programs', { name: 'Cupón E2E', cardType: 'coupon', typeConfig: rules() })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  cpId = r.body.id
})
afterAll(async () => {
  if (cpId) await sql`delete from loyalty_programs where id = ${cpId}`
  await platform(world().a.id, { multiProgramEnabled: false, cardTypesEnabled: false })
  await sql.end()
})

describe('programa de cupón', () => {
  it('se crea sin sellos ni meta; las reglas se validan', async () => {
    const p = (await admin().get('/api/admin/loyalty/programs')).body.find((x: any) => x.id === cpId)
    expect(p).toMatchObject({ cardType: 'coupon', welcomePoints: 0, rewardThreshold: null, typeConfig: rules() })
    for (const bad of [{}, { description: '' }, { description: 'x', uses: 0 }, { description: 'x', uses: 11 }, { description: 'x', validity: { mode: 'days', days: 0 } }, { description: 'x', validity: { mode: 'until', until: 'mañana' } }, { description: 'x', maxCards: 0 }]) {
      expect((await admin().post('/api/admin/loyalty/programs', { name: 'X', cardType: 'coupon', typeConfig: bad })).status, JSON.stringify(bad)).toBe(400)
    }
    expect((await admin().put(`/api/admin/loyalty/programs/${cpId}`, { name: 'Cupón E2E', cardType: 'gift' })).status).toBe(409)
  })
})

describe('registro y vigencia', () => {
  it('el cliente se registra solo y recibe su cupón (usos del programa, sin puntos); la página muestra la oferta', async () => {
    const info = await publicOf(world().a).get(`/api/public/loyalty/enroll?program=${cpId}`)
    expect(info.body).toMatchObject({ cardType: 'coupon', highlight: '🎟 2x1 en cafés', closedReason: null })
    const { id } = await newCoupon()
    expect(await card(id)).toMatchObject({ uses_left: 1, expires_at: null, points: 0, total_visits: 0 })
    expect(await ledger(id)).toHaveLength(0)
  })
  it('vigencia en días: vence al final del día N, hora de la tienda; cambiarla no toca los cupones ya entregados', async () => {
    expect((await setRules({ uses: 2, validity: { mode: 'days', days: 30 } })).status).toBe(200)
    const { id } = await newCoupon()
    const c = await card(id)
    expect(c.uses_left).toBe(2)
    const [{ expected }] = await sql`select ((date_trunc('day', now() at time zone 'UTC' at time zone 'UTC' at time zone 'America/Mexico_City') + interval '31 days') at time zone 'America/Mexico_City' at time zone 'UTC' - interval '1 millisecond') as expected`
    expect(new Date(c.expires_at).getTime()).toBe(new Date(expected).getTime())
    expect((await setRules({ uses: 1, validity: { mode: 'none' } })).status).toBe(200)
    expect(await card(id)).toMatchObject({ uses_left: 2 })
    expect((await card(id)).expires_at).not.toBeNull()
  })
  it('promoción con fecha fija ya pasada: la página lo dice y no se registra nadie', async () => {
    expect((await setRules({ validity: { mode: 'until', until: '2020-01-31' } })).status).toBe(200)
    const info = await publicOf(world().a).get(`/api/public/loyalty/enroll?program=${cpId}`)
    expect(info.body.closedReason).toBe('Esta promoción ya terminó.')
    const r = await enroll()
    expect(r.status).toBe(409)
    expect(r.body.error).toBe('Esta promoción ya terminó.')
    expect((await setRules()).status).toBe(200)
  })
  it('tope de cupones: 5 registros a la vez con 2 lugares libres dan exactamente 2 cupones', async () => {
    const [{ n }] = await sql`select count(*)::int n from loyalty_cards where program_id = ${cpId} and status <> 'voided'`
    expect((await setRules({ maxCards: n + 2 })).status).toBe(200)
    const rs = await Promise.all(Array.from({ length: 5 }, () => enroll()))
    expect(rs.filter((r) => r.status === 201)).toHaveLength(2)
    expect(rs.filter((r) => r.status === 409).every((r) => r.body.error === 'Ya se entregaron todos los cupones de esta promoción.')).toBe(true)
    expect((await sql`select count(*)::int n from loyalty_cards where program_id = ${cpId} and status <> 'voided'`)[0].n).toBe(n + 2)
    expect((await publicOf(world().a).get(`/api/public/loyalty/enroll?program=${cpId}`)).body.closedReason).toBe('Ya se entregaron todos los cupones de esta promoción.')
    // A voided coupon frees its place.
    await sql`update loyalty_cards set status = 'voided' where id = ${rs.find((r) => r.status === 201)!.body.cardId}`
    expect((await enroll()).status).toBe(201)
    expect((await setRules()).status).toBe(200)
  })
  it('un mismo correo o celular no obtiene un segundo cupón (recibe el enlace para recuperar el suyo)', async () => {
    const who = fakeCustomer('dup')
    expect((await publicOf(world().a).post('/api/public/loyalty/enroll', { ...who, programId: cpId })).status).toBe(201)
    const again = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...who, programId: cpId })
    expect(again.status).toBe(200)
    expect(again.body.recovery).toBe(true)
    const samePhone = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...fakeCustomer('otro'), customerPhone: who.customerPhone, programId: cpId })
    expect(samePhone.body.recovery).toBe(true)
  })
})

describe('escaneo', () => {
  it('solo lee: oferta, usos, vencimiento y estado; por celular se consulta pero no se usa', async () => {
    const { id, code: c } = await newCoupon()
    const r = await cashier().post('/api/admin/loyalty/scan', { cardId: c })
    expect(r.body).toMatchObject({ needsInput: true, cardType: 'coupon', canSpend: true, couponState: 'available', card: { usesLeft: 1, expiresAt: null }, config: { description: '2x1 en cafés', uses: 1 } })
    expect((await cashier().post('/api/admin/loyalty/scan', { cardId: id, via: 'phone' })).body).toMatchObject({ canSpend: false, couponState: 'available' })
    for (let i = 0; i < 3; i++) await cashier().post('/api/admin/loyalty/scan', { cardId: c })
    expect(await card(id)).toMatchObject({ uses_left: 1, points: 0, total_visits: 0 })
    expect(await ledger(id)).toHaveLength(0)
  })
})

describe('usar el cupón', () => {
  it('se usa una vez: movimiento, auditoría, aviso; el segundo intento dice que ya se usó', async () => {
    const { id, code: c } = await newCoupon()
    const reqId = randomUUID()
    const r = await use(c, reqId)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body).toMatchObject({ replay: false, card: { usesLeft: 0 }, operation: { type: 'coupon', usesLeft: 0 } })
    const rows = await ledger(id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ type: 'coupon_use', points: -1, balance_after: 0, amount_cents: null, request_id: reqId, note: '2x1 en cafés' })
    expect(await card(id)).toMatchObject({ uses_left: 0, points: 0, balance_cents: 0, total_visits: 1 })
    expect(await sql`select 1 from audit_log where entity_id = ${id} and event_type = 'loyalty_coupon_use'`).toHaveLength(1)
    let notice: string | null = null
    for (let i = 0; i < 25 && !notice; i++) { await new Promise((ok) => setTimeout(ok, 150)); notice = (await sql`select last_notice from loyalty_cards where id = ${id}`)[0].last_notice }
    expect(notice).toBe('¡Gracias por usar tu cupón: 2x1 en cafés!')
    const again = await use(c)
    expect(again.status).toBe(409)
    expect(again.body.error).toBe('Este cupón ya se usó.')
    expect((await cashier().post('/api/admin/loyalty/scan', { cardId: c })).body.couponState).toBe('used')
  })
  it('mismo requestId: un solo uso aunque lleguen 6 a la vez', async () => {
    expect((await setRules({ uses: 3 })).status).toBe(200)
    const { id, code: c } = await newCoupon()
    const reqId = randomUUID()
    const rs = await Promise.all(Array.from({ length: 6 }, () => use(c, reqId)))
    expect(rs.map((r) => r.status)).toEqual(Array(6).fill(200))
    expect(rs.filter((r) => r.body.replay === false)).toHaveLength(1)
    expect(await card(id)).toMatchObject({ uses_left: 2 })
    expect(await ledger(id)).toHaveLength(1)
    expect((await setRules()).status).toBe(200)
  })
  it('dos cajeros a la vez con un cupón de un uso: solo uno lo entrega', async () => {
    const { id, code: c } = await newCoupon()
    const rs = await Promise.all([use(c), use(c, randomUUID(), 'admin'), use(c)])
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409])
    expect(await card(id)).toMatchObject({ uses_left: 0 })
    expect(await ledger(id)).toHaveLength(1)
  })
  it('vencido: no se usa y el mensaje dice cuándo venció', async () => {
    const { id, code: c } = await newCoupon()
    await sql`update loyalty_cards set expires_at = '2026-01-01T05:59:59.999Z' where id = ${id}`
    const r = await use(c)
    expect(r.status).toBe(409)
    expect(r.body.error).toBe('Este cupón ya venció (el 31 dic 2025).')
    expect((await cashier().post('/api/admin/loyalty/scan', { cardId: c })).body.couponState).toBe('expired')
    expect(await card(id)).toMatchObject({ uses_left: 1 })
  })
  it('solo con el QR; bloqueada, anulada o programa inactivo no se usa; otra tienda no la ve', async () => {
    const { id, code: c } = await newCoupon()
    expect((await cashier().post('/api/admin/loyalty/operate', { code: id, requestId: randomUUID(), op: 'coupon' })).status).toBe(400)
    await sql`update loyalty_cards set status = 'blocked' where id = ${id}`
    expect((await use(c)).body.error).toBe('Tarjeta bloqueada')
    await sql`update loyalty_cards set status = 'voided' where id = ${id}`
    expect((await use(c)).body.error).toBe('Tarjeta anulada')
    await sql`update loyalty_cards set status = 'active' where id = ${id}`
    await sql`update loyalty_programs set active = false where id = ${cpId}`
    expect((await use(c)).body.error).toBe('Programa inactivo')
    await sql`update loyalty_programs set active = true where id = ${cpId}`
    expect((await as(world().b, 'cashier').post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), op: 'coupon' })).status).toBe(404)
    expect(await card(id)).toMatchObject({ uses_left: 1 })
  })
  it('las operaciones de otros tipos no aplican a un cupón (ni el canje de sellos ni el ajuste de puntos)', async () => {
    const { id, code: c } = await newCoupon()
    expect((await cashier().post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), op: 'spend', amount: 10 })).status).toBe(409)
    expect((await cashier().post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), op: 'purchase', amount: 100 })).status).toBe(409)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: randomUUID(), amount: 10 })).status).toBe(409)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/balance-adjust`, { amount: 10, note: 'x' })).status).toBe(409)
    expect((await cashier().post('/api/admin/loyalty/redeem', { code: c, requestId: randomUUID() })).status).toBe(409)
    expect(await card(id)).toMatchObject({ uses_left: 1, points: 0, balance_cents: 0 })
  })
})

describe('devolver un uso marcado por error', () => {
  it('solo gerente/admin, con motivo, una sola vez; si el cupón ya venció no se devuelve', async () => {
    const { id, code: c } = await newCoupon()
    await use(c)
    const [useTx] = await ledger(id)
    expect((await cashier().post(`/api/admin/loyalty/movements/${useTx.id}/reverse`, { note: 'x' })).status).toBe(403)
    expect((await admin().post(`/api/admin/loyalty/movements/${useTx.id}/reverse`, {})).status).toBe(400)
    const r = await admin().post(`/api/admin/loyalty/movements/${useTx.id}/reverse`, { note: 'Se escaneó por error' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await card(id)).toMatchObject({ uses_left: 1 })
    expect((await ledger(id)).at(-1)).toMatchObject({ type: 'reversal', points: 1, balance_after: 1, reverses_tx_id: useTx.id })
    const twice = await Promise.all([1, 2].map(() => admin().post(`/api/admin/loyalty/movements/${useTx.id}/reverse`, { note: 'otra vez' })))
    expect(twice.map((x) => x.status)).toEqual([409, 409])
    expect(await card(id)).toMatchObject({ uses_left: 1 })
    expect((await use(c)).status).toBe(200) // se puede volver a usar
    const second = (await ledger(id)).at(-1)!
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 hour' where id = ${id}`
    const late = await admin().post(`/api/admin/loyalty/movements/${second.id}/reverse`, { note: 'tarde' })
    expect(late.status).toBe(409)
    expect(late.body.error).toBe('El cupón ya venció; no se puede devolver el uso.')
  })
})

describe('anular, borrar y recuperar', () => {
  it('un cupón usado no se entrega otra vez (ni en caja ni por correo); un enlace hecho antes de usarlo deja de servir; anular sí', async () => {
    // Link made while the coupon was still available, used afterwards.
    const { id, code: c } = await newCoupon()
    const before = await admin().post(`/api/admin/loyalty/cards/${id}/handoff`, {})
    expect(before.status).toBe(201)
    const token = before.body.url.split('/').pop()
    expect((await use(c)).status).toBe(200)
    // Counter QR: refused with the reason (same rule as the panel, cardDeliveryProblem).
    const again = await admin().post(`/api/admin/loyalty/cards/${id}/handoff`, {})
    expect(again.status).toBe(409)
    expect(again.body.error).toMatch(/ya se usó/)
    // The earlier link no longer hands out the (voided) pass.
    for (const method of ['get', 'post'] as const) {
      const r = await publicOf(world().a)[method](`/api/public/loyalty/recover/${token}`, method === 'post' ? {} : undefined)
      expect(r.status, method).toBe(410)
      expect(r.body.error).toBe('Este cupón ya se usó.')
    }
    // Recovery email: same answer as always (never tells whether a card exists) but no new link for a used coupon.
    const [{ customer_email: email }] = await sql`select customer_email from loyalty_cards where id = ${id}`
    const tokensBefore = Number((await sql`select count(*)::int as n from loyalty_recovery_tokens where card_id = ${id}`)[0].n)
    const rec = await publicOf(world().a).post('/api/public/loyalty/recover', { email, programId: cpId })
    expect(rec.status).toBe(200)
    expect(Number((await sql`select count(*)::int as n from loyalty_recovery_tokens where card_id = ${id}`)[0].n)).toBe(tokensBefore)
    // Voiding still works (frees its place in maxCards).
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/void`, {})).status).toBe(200)
  })
  it('un cupón disponible sí se entrega y recuperar muestra la oferta', async () => {
    const { id } = await newCoupon()
    const h = await admin().post(`/api/admin/loyalty/cards/${id}/handoff`, {})
    expect(h.status).toBe(201)
    const done = await publicOf(world().a).post(`/api/public/loyalty/recover/${h.body.url.split('/').pop()}`, {})
    expect(done.status).toBe(200)
    expect(done.body).toMatchObject({ cardType: 'coupon', coupon: { description: '2x1 en cafés', usesLeft: 1, state: 'available' } })
  })
  it('un cupón vencido tampoco se entrega', async () => {
    const { id } = await newCoupon()
    await sql`update loyalty_cards set expires_at = (now() at time zone 'UTC') - interval '1 day' where id = ${id}`
    const r = await admin().post(`/api/admin/loyalty/cards/${id}/handoff`, {})
    expect(r.status).toBe(409)
    expect(r.body.error).toMatch(/venció/)
  })
  it('el detalle y la lista traen usos y vencimiento', async () => {
    const { id } = await newCoupon()
    const d = await admin().get(`/api/admin/loyalty/cards/${id}`)
    expect(d.body).toMatchObject({ usesLeft: 1, expiresAt: null, program: { cardType: 'coupon' } })
    const list = await admin().get(`/api/admin/loyalty/cards?program=${cpId}`)
    expect(list.body.items.find((x: any) => x.id === id)).toMatchObject({ usesLeft: 1, program: { cardType: 'coupon' } })
  })
})

describe('recordatorio de última visita', () => {
  it('no le llega a un cupón usado ni a uno vencido; sí a uno disponible', async () => {
    const avail = await newCoupon(), used = await newCoupon(), expired = await newCoupon()
    await use(used.code)
    await sql`update loyalty_cards set expires_at = now() at time zone 'UTC' - interval '1 day' where id = ${expired.id}`
    const ids = [avail.id, used.id, expired.id]
    await sql`update loyalty_cards set created_at = now() at time zone 'UTC' - interval '40 days', last_scan_at = null, google_link_opened_at = now() at time zone 'UTC' where id = any(${ids}::uuid[])`
    const hour = Number(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City', hour: '2-digit', hourCycle: 'h23' }))
    expect((await admin().put(`/api/admin/loyalty/programs/${cpId}`, { name: 'Cupón E2E', typeConfig: rules(), notifications: { inactive: { enabled: true, days: 30, message: '{nombre}, todavía tienes tu cupón: {cupon}.' }, sendHour: hour } })).status).toBe(200)
    const { execFileSync } = await import('node:child_process')
    execFileSync('npx', ['tsx', 'src/scripts/notices-tick.ts'], { env: { ...process.env, DATABASE_URL }, stdio: 'pipe' })
    const log = await sql`select card_id from loyalty_notice_log where kind = 'inactive' and card_id = any(${ids}::uuid[])`
    expect(log.map((r) => r.card_id)).toEqual([avail.id])
    await admin().put(`/api/admin/loyalty/programs/${cpId}`, { name: 'Cupón E2E', typeConfig: rules(), notifications: {} })
  })
})
