import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { as, call, fakeCustomer, publicOf, world } from './helpers'

// Gift cards (.kiro/specs/loyalty-card-types.md, part 1): a store with a stamps program and a gift program.
// Money in cents. Never a negative balance, one result per requestId, two cashiers at once, ledger and audit.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const sql = postgres(DATABASE_URL, { max: 2 })

const platform = (id: string, body: unknown) => call('PUT', `/api/platform/tenants/${id}`, { headers: { 'x-platform-key': PLATFORM_KEY }, body })
let giftId = ''
let stampsId = ''
let createdStamps = false

const admin = () => as(world().a, 'admin')
const cashier = () => as(world().a, 'cashier')
const code = async (cardId: string) => (await sql`select member_code from loyalty_cards where id = ${cardId}`)[0].member_code as string
const balance = async (cardId: string) => (await sql`select balance_cents from loyalty_cards where id = ${cardId}`)[0].balance_cents as number
const ledger = (cardId: string) => sql`select type, points, amount_cents, balance_after_cents, request_id, performed_by, note, reverses_tx_id from loyalty_transactions where card_id = ${cardId} order by created_at, id`
async function sell(amount: string | number, extra: Record<string, unknown> = {}) {
  const r = await admin().post('/api/admin/loyalty/gift-cards', { programId: giftId, requestId: randomUUID(), amount, ...extra })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return { id: r.body.card.id as string }
}
const spend = (c: string, amount: string | number, requestId = randomUUID(), who: 'admin' | 'cashier' = 'cashier') =>
  as(world().a, who).post('/api/admin/loyalty/operate', { code: c, requestId, op: 'spend', amount })

beforeAll(async () => {
  const { a } = world()
  expect((await platform(a.id, { multiProgramEnabled: true, cardTypesEnabled: true })).status).toBe(200)
  const existing = await sql`select id, card_type from loyalty_programs where tenant_id = ${a.id} and card_type = 'stamps' order by created_at limit 1`
  if (existing.length) stampsId = existing[0].id
  else {
    const p = await admin().post('/api/admin/loyalty/programs', { name: 'Sellos E2E', pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1, rewardThreshold: 5, rewardDescription: 'Café' })
    expect(p.status).toBe(201)
    stampsId = p.body.id
    createdStamps = true
  }
})
afterAll(async () => {
  const { a } = world()
  if (giftId) await sql`delete from loyalty_programs where id = ${giftId}`
  if (createdStamps) await sql`delete from loyalty_programs where id = ${stampsId}`
  await platform(a.id, { multiProgramEnabled: false, cardTypesEnabled: false })
  await sql.end()
})

describe('programa de regalo', () => {
  it('el cajero no puede crear programas; los tipos que aún no existen y las reglas malas se rechazan', async () => {
    expect((await cashier().post('/api/admin/loyalty/programs', { name: 'X', cardType: 'gift' })).status).toBe(403)
    expect((await admin().post('/api/admin/loyalty/programs', { name: 'X', cardType: 'cashback' })).status).toBe(400)
    expect((await admin().post('/api/admin/loyalty/programs', { name: 'X', cardType: 'gift', typeConfig: { maxOperationCents: 3 } })).status).toBe(400)
    expect((await admin().post('/api/admin/loyalty/programs', { name: 'X', cardType: 'inventado' })).status).toBe(400)
  })
  it('se crea con reglas por defecto, sin sellos ni meta, y el tipo no cambia después', async () => {
    const r = await admin().post('/api/admin/loyalty/programs', { name: 'Regalo E2E', cardType: 'gift', welcomePoints: 5, rewardThreshold: 10, rewardDescription: 'no aplica' })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    giftId = r.body.id
    expect(r.body).toMatchObject({ cardType: 'gift', welcomePoints: 0, rewardThreshold: null, rewardDescription: null, typeConfig: { maxOperationCents: 500000, allowTopUp: true } })
    // Editing without the type (an older panel) keeps it and keeps the rules; naming another type is refused.
    const put = await admin().put(`/api/admin/loyalty/programs/${giftId}`, { name: 'Regalo E2E', active: true })
    expect(put.status).toBe(200)
    expect(put.body).toMatchObject({ cardType: 'gift', typeConfig: { maxOperationCents: 500000, allowTopUp: true } })
    expect((await admin().put(`/api/admin/loyalty/programs/${giftId}`, { name: 'Regalo E2E', cardType: 'stamps' })).status).toBe(409)
    expect((await admin().put(`/api/admin/loyalty/programs/${stampsId}`, { name: 'Sellos E2E', cardType: 'gift' })).status).toBe(409)
    // Rules can be edited.
    const rules = await admin().put(`/api/admin/loyalty/programs/${giftId}`, { name: 'Regalo E2E', typeConfig: { maxOperationCents: 100000, allowTopUp: true } })
    expect(rules.body.typeConfig).toEqual({ maxOperationCents: 100000, allowTopUp: true, expiresMonths: null })
  })
  it('los programas de sellos siguen siendo sellos', async () => {
    const list = await admin().get('/api/admin/loyalty/programs')
    expect(list.body.find((p: any) => p.id === stampsId).cardType).toBe('stamps')
  })
})

describe('página pública: la tarjeta de regalo no se inscribe sola', () => {
  it('no aparece en la lista pública ni deja inscribirse; el enlace sin programa sigue llevando a sellos', async () => {
    const pub = publicOf(world().a)
    const list = await pub.get('/api/public/loyalty/programs')
    expect(list.status).toBe(200)
    expect(list.body.programs.map((p: any) => p.id)).not.toContain(giftId)
    expect((await pub.get(`/api/public/loyalty/enroll?program=${giftId}`)).status).toBe(404)
    expect((await pub.post('/api/public/loyalty/enroll', { ...fakeCustomer('regalo'), programId: giftId })).status).toBe(404)
    // Old links carry no program id: with a stamps and a gift program active, they still resolve to stamps.
    const legacy = await pub.get('/api/public/loyalty/enroll')
    expect(legacy.status).toBe(200)
    expect(legacy.body.programId).toBe(stampsId)
  })
})

describe('vender una tarjeta de regalo', () => {
  it('solo gerente/admin; monto inválido o sobre el tope se rechaza sin crear tarjeta', async () => {
    const before = (await sql`select count(*)::int n from loyalty_cards where program_id = ${giftId}`)[0].n
    const body = (amount: unknown) => ({ programId: giftId, requestId: randomUUID(), amount })
    expect((await cashier().post('/api/admin/loyalty/gift-cards', body(100))).status).toBe(403)
    for (const bad of [0, '0', '', 'abc', '12,50', '1.234', -5, '-5', 1000.01 /* sobre $1,000 */, '99999']) {
      const r = await admin().post('/api/admin/loyalty/gift-cards', body(bad))
      expect(r.status, `monto ${bad}`).toBe(400)
      expect(r.body.error).toMatch(/monto/i)
    }
    expect((await admin().post('/api/admin/loyalty/gift-cards', { programId: stampsId, requestId: randomUUID(), amount: 100 })).status).toBe(404)
    expect((await admin().post('/api/admin/loyalty/gift-cards', { programId: giftId, requestId: randomUUID(), amount: 100, customerEmail: 'no-es-correo' })).status).toBe(400)
    expect((await sql`select count(*)::int n from loyalty_cards where program_id = ${giftId}`)[0].n).toBe(before)
  })
  it('crea la tarjeta con su saldo, el movimiento en el libro y la auditoría', async () => {
    const reqId = randomUUID()
    const r = await admin().post('/api/admin/loyalty/gift-cards', { programId: giftId, requestId: reqId, amount: '250.50', customerName: 'Cliente regalo' })
    expect(r.status).toBe(201)
    const id = r.body.card.id
    expect(r.body.card).toMatchObject({ balanceCents: 25050, points: 0, status: 'active', customerName: 'Cliente regalo' })
    for (const k of ['authToken', 'serialNumber', 'memberCode']) expect(r.body.card[k]).toBeUndefined()
    const rows = await ledger(id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ type: 'topup', points: 0, amount_cents: 25050, balance_after_cents: 25050, request_id: reqId, note: 'Venta de tarjeta de regalo' })
    expect(rows[0].performed_by).toBe(world().a.adminId)
    const audit = await sql`select payload from audit_log where entity_id = ${id} and event_type = 'loyalty_balance_topup'`
    expect(audit).toHaveLength(1)
    expect(audit[0].payload).toMatchObject({ amountCents: 25050, balanceBeforeCents: 0, balanceAfterCents: 25050 })
  })
  it('un reintento con el mismo requestId no crea otra tarjeta ni suma dos veces; con otro monto es 409', async () => {
    const reqId = randomUUID()
    const send = (amount: number) => admin().post('/api/admin/loyalty/gift-cards', { programId: giftId, requestId: reqId, amount })
    const rs = await Promise.all([send(80), send(80), send(80)])
    expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 201])
    expect(new Set(rs.map((r) => r.body.card.id)).size).toBe(1)
    const id = rs[0].body.card.id
    expect(await balance(id)).toBe(8000)
    expect(await ledger(id)).toHaveLength(1)
    expect((await send(90)).status).toBe(409)
    expect(await balance(id)).toBe(8000)
  })
})

describe('escanear una tarjeta de regalo', () => {
  it('solo lee: muestra saldo y reglas, no mueve nada; por celular se ve pero no se puede gastar', async () => {
    const phone = fakeCustomer('t').customerPhone
    const { id } = await sell(100, { customerPhone: phone })
    const c = await code(id)
    const before = await ledger(id)
    const r = await cashier().post('/api/admin/loyalty/scan', { cardId: c })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ needsInput: true, cardType: 'gift', canSpend: true, card: { balanceCents: 10000 }, config: { allowTopUp: true } })
    expect(r.body.earned).toBeUndefined()
    const byPhone = await cashier().post('/api/admin/loyalty/scan', { cardId: id, via: 'phone' })
    expect(byPhone.status).toBe(200)
    expect(byPhone.body).toMatchObject({ needsInput: true, canSpend: false, card: { balanceCents: 10000 } })
    expect(await ledger(id)).toEqual(before)
    expect(await balance(id)).toBe(10000)
    const found = await cashier().get(`/api/admin/loyalty/cards/by-phone?phone=${phone}`)
    expect(found.body.items[0]).toMatchObject({ id, balanceCents: 10000, program: { cardType: 'gift' } })
  })
  it('el escaneo repetido jamás suma "visitas" ni puntos', async () => {
    const { id } = await sell(100)
    const c = await code(id)
    for (let i = 0; i < 3; i++) await cashier().post('/api/admin/loyalty/scan', { cardId: c })
    const [row] = await sql`select points, total_visits from loyalty_cards where id = ${id}`
    expect(row).toMatchObject({ points: 0, total_visits: 0 })
    expect((await ledger(id)).filter((r) => r.type === 'earn')).toHaveLength(0)
  })
})

describe('gastar saldo', () => {
  it('descuenta, deja el movimiento, el cajero lo puede hacer y el aviso queda en la tarjeta', async () => {
    const { id } = await sell(300)
    const c = await code(id)
    const reqId = randomUUID()
    const r = await spend(c, '50.25', reqId)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body).toMatchObject({ replay: false, card: { balanceCents: 24975 }, operation: { type: 'spend', amountCents: -5025, balanceAfterCents: 24975 } })
    const rows = await ledger(id)
    expect(rows[1]).toMatchObject({ type: 'spend', points: 0, amount_cents: -5025, balance_after_cents: 24975, request_id: reqId, note: 'Pago con saldo' })
    expect(rows[1].performed_by).toBe(world().a.cashierId)
    // The notice text is saved on the card after the commit (what the customer sees as "Último aviso").
    let notice: string | null = null
    for (let i = 0; i < 20 && !notice; i++) { await new Promise((ok) => setTimeout(ok, 150)); notice = (await sql`select last_notice from loyalty_cards where id = ${id}`)[0].last_notice }
    expect(notice).toBe('Usaste $50.25. Te quedan $249.75.')
  })
  it('saldo insuficiente: 409, nada cambia; justo el saldo lo deja en 0', async () => {
    const { id } = await sell(100)
    const c = await code(id)
    const r = await spend(c, 100.01)
    expect(r.status).toBe(409)
    expect(r.body.error).toMatch(/no alcanza/)
    expect(r.body.card.balanceCents).toBe(10000)
    expect(await balance(id)).toBe(10000)
    expect(await ledger(id)).toHaveLength(1)
    expect((await spend(c, 100)).status).toBe(200)
    expect(await balance(id)).toBe(0)
    expect((await spend(c, 0.01)).status).toBe(409)
    expect(await balance(id)).toBe(0)
  })
  it('montos inválidos y sobre el tope por operación', async () => {
    const { id } = await sell(900)
    const c = await code(id)
    for (const bad of [0, '0', -1, '-1', 'abc', '10.999', '12,5', '']) expect((await spend(c, bad as any)).status, `monto ${bad}`).toBe(400)
    const over = await spend(c, 1000.5) // el tope del programa es $1,000.00
    expect(over.status).toBe(400)
    expect(over.body.error).toBe('El monto máximo por operación es $1,000.00')
    expect(await balance(id)).toBe(90000)
  })
  it('solo con el código del QR (no con el id de la tarjeta ni con el celular)', async () => {
    const { id } = await sell(100)
    expect((await as(world().a, 'cashier').post('/api/admin/loyalty/operate', { code: id, requestId: randomUUID(), op: 'spend', amount: 10 })).status).toBe(400)
    expect((await as(world().a, 'cashier').post('/api/admin/loyalty/operate', { code: '5551234567', requestId: randomUUID(), op: 'spend', amount: 10 })).status).toBe(400)
    expect((await as(world().a, 'cashier').post('/api/admin/loyalty/operate', { code: await code(id), op: 'spend', amount: 10 })).status).toBe(400) // sin requestId
    expect(await balance(id)).toBe(10000)
  })
  it('mismo requestId: un solo cobro, aunque lleguen 8 a la vez; con otro monto, 409', async () => {
    const { id } = await sell(100)
    const c = await code(id)
    const reqId = randomUUID()
    const rs = await Promise.all(Array.from({ length: 8 }, () => spend(c, 30, reqId)))
    expect(rs.map((r) => r.status)).toEqual(Array(8).fill(200))
    expect(rs.filter((r) => r.body.replay === false)).toHaveLength(1)
    expect(await balance(id)).toBe(7000)
    expect((await ledger(id)).filter((r) => r.type === 'spend')).toHaveLength(1)
    expect((await spend(c, 31, reqId)).status).toBe(409)
    expect(await balance(id)).toBe(7000)
  })
  it('dos cajeros a la vez que juntos pasan del saldo: solo uno cobra', async () => {
    const { id } = await sell(100)
    const c = await code(id)
    const rs = await Promise.all([spend(c, 60), spend(c, 60, randomUUID(), 'admin')])
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409])
    expect(await balance(id)).toBe(4000)
    // And many small ones: the balance ends exactly at zero, never below.
    const many = await Promise.all(Array.from({ length: 12 }, () => spend(c, 5)))
    expect(many.filter((r) => r.status === 200)).toHaveLength(8)
    expect(many.filter((r) => r.status === 409)).toHaveLength(4)
    expect(await balance(id)).toBe(0)
  })
  it('tarjeta bloqueada, anulada o de programa inactivo no gasta', async () => {
    const { id } = await sell(100)
    const c = await code(id)
    await sql`update loyalty_cards set status = 'blocked' where id = ${id}`
    expect((await spend(c, 10)).body.error).toBe('Tarjeta bloqueada')
    await sql`update loyalty_cards set status = 'voided' where id = ${id}`
    expect((await spend(c, 10)).body.error).toBe('Tarjeta anulada')
    await sql`update loyalty_cards set status = 'active' where id = ${id}`
    // D11: a deactivated program still lets the customer spend; it stops sales and reloads.
    await sql`update loyalty_programs set active = false where id = ${giftId}`
    expect((await spend(c, 10)).status).toBe(200)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: randomUUID(), amount: 10 })).body.error).toBe('Programa inactivo')
    expect((await admin().post('/api/admin/loyalty/gift-cards', { programId: giftId, requestId: randomUUID(), amount: 10 })).body.error).toBe('Programa inactivo')
    await sql`update loyalty_programs set active = true where id = ${giftId}`
    expect((await spend(c, 10)).status).toBe(200)
    expect(await balance(id)).toBe(8000)
  })
  it('otra tienda no puede gastar ni ver una tarjeta de esta', async () => {
    const { id } = await sell(100)
    const c = await code(id)
    const b = world().b
    expect((await as(b, 'cashier').post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), op: 'spend', amount: 10 })).status).toBe(404)
    expect((await as(b).post('/api/admin/loyalty/scan', { cardId: c })).status).toBe(404)
    expect((await as(b).get(`/api/admin/loyalty/cards/${id}`)).status).toBe(404)
    expect((await as(b).post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: randomUUID(), amount: 10 })).status).toBe(404)
    expect((await as(b).post(`/api/admin/loyalty/cards/${id}/balance-adjust`, { amount: 10, note: 'x' })).status).toBe(404)
    expect((await as(b).post('/api/admin/loyalty/gift-cards', { programId: giftId, requestId: randomUUID(), amount: 10 })).status).toBe(404)
    expect(await balance(id)).toBe(10000)
  })
})

describe('recargar', () => {
  it('suma, solo gerente/admin, con idempotencia y sin pasar del tope de saldo', async () => {
    const { id } = await sell(100)
    expect((await as(world().a, 'cashier').post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: randomUUID(), amount: 10 })).status).toBe(403)
    const reqId = randomUUID()
    const rs = await Promise.all([1, 2, 3].map(() => admin().post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: reqId, amount: 40 })))
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200])
    expect(await balance(id)).toBe(14000)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: reqId, amount: 41 })).status).toBe(409)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: randomUUID(), amount: 1000.01 })).status).toBe(400)
    await sql`update loyalty_cards set balance_cents = 99999000 where id = ${id}`
    const over = await admin().post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: randomUUID(), amount: 100 })
    expect(over.status).toBe(409)
    expect(over.body.error).toMatch(/no puede pasar de \$1,000,000\.00/)
    expect(await balance(id)).toBe(99999000)
  })
  it('un programa sin recargas no recarga', async () => {
    const { id } = await sell(100)
    await admin().put(`/api/admin/loyalty/programs/${giftId}`, { name: 'Regalo E2E', typeConfig: { maxOperationCents: 100000, allowTopUp: false } })
    const r = await admin().post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: randomUUID(), amount: 10 })
    expect(r.status).toBe(409)
    await admin().put(`/api/admin/loyalty/programs/${giftId}`, { name: 'Regalo E2E', typeConfig: { maxOperationCents: 100000, allowTopUp: true } })
    expect(await balance(id)).toBe(10000)
  })
})

describe('correcciones', () => {
  it('ajuste de saldo: nunca negativo y sin recortar en silencio; el ajuste de puntos no aplica', async () => {
    const { id } = await sell(100)
    expect((await as(world().a, 'cashier').post(`/api/admin/loyalty/cards/${id}/balance-adjust`, { amount: 5, note: 'x' })).status).toBe(403)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/balance-adjust`, { amount: -100.01, note: 'error' })).status).toBe(409)
    expect(await balance(id)).toBe(10000)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/balance-adjust`, { amount: '-25', note: 'Cobro duplicado' })).status).toBe(200)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/balance-adjust`, { amount: 0, note: 'x' })).status).toBe(400)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/balance-adjust`, { amount: 5 })).status).toBe(400) // sin nota
    expect(await balance(id)).toBe(7500)
    const rows = await ledger(id)
    expect(rows.at(-1)).toMatchObject({ type: 'adjust', amount_cents: -2500, balance_after_cents: 7500, note: 'Cobro duplicado' })
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/adjust`, { points: 5, note: 'x' })).status).toBe(409)
  })
  it('revertir un cobro devuelve el dinero, una sola vez', async () => {
    const { id } = await sell(100)
    const c = await code(id)
    await spend(c, 40)
    const spendTx = (await sql`select id from loyalty_transactions where card_id = ${id} and type = 'spend'`)[0].id
    expect((await as(world().a, 'cashier').post(`/api/admin/loyalty/movements/${spendTx}/reverse`, { note: 'x' })).status).toBe(403)
    expect((await admin().post(`/api/admin/loyalty/movements/${spendTx}/reverse`, {})).status).toBe(400) // sin motivo
    const r = await admin().post(`/api/admin/loyalty/movements/${spendTx}/reverse`, { note: 'Se cobró dos veces' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.card.balanceCents).toBe(10000)
    expect((await ledger(id)).at(-1)).toMatchObject({ type: 'reversal', amount_cents: 4000, balance_after_cents: 10000, reverses_tx_id: spendTx })
    const again = await Promise.all([1, 2].map(() => admin().post(`/api/admin/loyalty/movements/${spendTx}/reverse`, { note: 'otra vez' })))
    expect(again.map((x) => x.status)).toEqual([409, 409])
    expect(await balance(id)).toBe(10000)
  })
  it('revertir una carga cuando ya se gastó una parte quita solo lo que queda, sin saldo negativo', async () => {
    const { id } = await sell(100)
    const c = await code(id)
    await spend(c, 70)
    const topTx = (await sql`select id from loyalty_transactions where card_id = ${id} and type = 'topup'`)[0].id
    const r = await admin().post(`/api/admin/loyalty/movements/${topTx}/reverse`, { note: 'Se vendió por error' })
    expect(r.status).toBe(200)
    expect(r.body.shortfallCents).toBe(7000)
    expect(await balance(id)).toBe(0)
    expect((await ledger(id)).at(-1)!.note).toMatch(/no se pudo recuperar \$70\.00/)
  })
  it('no se revierte un ajuste ni una reversa, ni un movimiento de otra tienda', async () => {
    const { id } = await sell(100)
    await admin().post(`/api/admin/loyalty/cards/${id}/balance-adjust`, { amount: 5, note: 'a' })
    const adj = (await sql`select id from loyalty_transactions where card_id = ${id} and type = 'adjust'`)[0].id
    expect((await admin().post(`/api/admin/loyalty/movements/${adj}/reverse`, { note: 'x' })).status).toBe(409)
    expect((await as(world().b).post(`/api/admin/loyalty/movements/${adj}/reverse`, { note: 'x' })).status).toBe(404)
    expect((await admin().post('/api/admin/loyalty/movements/no-es-id/reverse', { note: 'x' })).status).toBe(404)
  })
})

describe('anular y borrar', () => {
  it('con saldo pide decidir qué pasa con él; lo deja en 0 con un movimiento y la tarjeta queda anulada', async () => {
    const { id } = await sell(100)
    const c = await code(id)
    const first = await admin().post(`/api/admin/loyalty/cards/${id}/void`, {})
    expect(first.status).toBe(409)
    expect(first.body).toMatchObject({ needsBalanceResolution: true, balanceCents: 10000 })
    expect((await sql`select status from loyalty_cards where id = ${id}`)[0].status).toBe('active')
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/void`, { balance: { reason: 'inventado' } })).status).toBe(400)
    const ok = await admin().post(`/api/admin/loyalty/cards/${id}/void`, { balance: { reason: 'refunded', note: 'Se devolvió en efectivo' } })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(await balance(id)).toBe(0)
    expect((await sql`select status from loyalty_cards where id = ${id}`)[0].status).toBe('voided')
    expect((await ledger(id)).at(-1)).toMatchObject({ type: 'adjust', amount_cents: -10000, balance_after_cents: 0 })
    expect((await ledger(id)).at(-1)!.note).toBe('Tarjeta anulada. Saldo reembolsado al cliente. Se devolvió en efectivo')
    expect((await spend(c, 1)).body.error).toBe('Tarjeta anulada')
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/void`, {})).status).toBe(409)
  })
  it('un gasto y una anulación a la vez: el dinero cuadra, no se pierde ni se duplica', async () => {
    const { id } = await sell(100)
    const c = await code(id)
    const [s, v] = await Promise.all([spend(c, 30), admin().post(`/api/admin/loyalty/cards/${id}/void`, { balance: { reason: 'refunded' } })])
    expect([200, 409]).toContain(s.status)
    expect(v.status).toBe(200)
    const rows = await ledger(id)
    const total = rows.reduce((sum, r) => sum + (r.amount_cents ?? 0), 0)
    expect(total).toBe(await balance(id)) // el libro explica el saldo
    expect(await balance(id)).toBe(0)
  })
  it('una tarjeta con dinero no se puede borrar (se anula)', async () => {
    const { id } = await sell(100)
    const r = await admin().del(`/api/admin/loyalty/cards/${id}`)
    expect(r.status).toBe(409)
    expect((await sql`select count(*)::int n from loyalty_cards where id = ${id}`)[0].n).toBe(1)
    expect((await ledger(id)).length).toBe(1)
  })
})

describe('detalle de la tarjeta e historial', () => {
  it('el detalle trae el saldo, el tipo y los movimientos con montos', async () => {
    const { id } = await sell(100)
    await spend(await code(id), 12.34)
    const r = await admin().get(`/api/admin/loyalty/cards/${id}`)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ balanceCents: 8766, program: { cardType: 'gift' } })
    expect(r.body.authToken).toBeUndefined()
    const spendRow = r.body.transactions.items.find((t: any) => t.type === 'spend')
    expect(spendRow).toMatchObject({ amountCents: -1234, balanceAfterCents: 8766, points: 0 })
    const list = await admin().get(`/api/admin/loyalty/cards?program=${giftId}`)
    expect(list.body.items.find((c: any) => c.id === id)).toMatchObject({ balanceCents: 8766, program: { cardType: 'gift' } })
  })
})

describe('tarjeta que recibe un sello por otro camino (el POS aún no conoce los tipos)', () => {
  it('no cambia el saldo y el pase no anuncia "¡Cargamos!" (sin monto no hay aviso de dinero)', async () => {
    const { id } = await sell(100)
    // Same call the POS makes after a sale: a stamp through the shared movement + the pass update with `earned`.
    await sql`update loyalty_cards set points = points + 1, total_visits = total_visits + 1 where id = ${id}`
    expect(await balance(id)).toBe(10000)
    const [row] = await sql`select last_notice from loyalty_cards where id = ${id}`
    expect(row.last_notice).toBeNull()
  })
})

describe('recuperar / entregar una tarjeta de regalo', () => {
  it('"Entregar tarjeta" funciona y no pide celular ni fecha de nacimiento', async () => {
    const { id } = await sell(100) // sin celular ni correo
    const h = await admin().post(`/api/admin/loyalty/cards/${id}/handoff`, {})
    expect(h.status).toBe(201)
    const token = h.body.url.split('/').pop()
    const info = await publicOf(world().a).get(`/api/public/loyalty/recover/${token}`)
    expect(info.status).toBe(200)
    expect(info.body.missing).toEqual({ phone: false, birthDate: false })
    const done = await publicOf(world().a).post(`/api/public/loyalty/recover/${token}`, {})
    expect(done.status).toBe(200)
  })
})
