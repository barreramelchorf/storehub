import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { as, call, fakeCustomer, publicOf, world } from './helpers'

// Cashback cards (.kiro/specs/loyalty-card-types.md, part 2): 5 % of the purchase comes back as balance; the balance
// can pay part of a purchase; cashback is earned only on what is NOT paid with balance. One operation, up to two
// movements, one result per requestId.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const sql = postgres(DATABASE_URL, { max: 2 })
const platform = (id: string, body: unknown) => call('PUT', `/api/platform/tenants/${id}`, { headers: { 'x-platform-key': PLATFORM_KEY }, body })

let cbId = ''
let giftId = ''
const admin = () => as(world().a, 'admin')
const cashier = () => as(world().a, 'cashier')
const rules = (over: Record<string, unknown> = {}) => ({ percentBp: 500, minPurchaseCents: 5000, maxOperationCents: 200000, ...over })
const setRules = (over: Record<string, unknown> = {}) => admin().put(`/api/admin/loyalty/programs/${cbId}`, { name: 'Cashback E2E', typeConfig: rules(over) })
const code = async (cardId: string) => (await sql`select member_code from loyalty_cards where id = ${cardId}`)[0].member_code as string
const balance = async (cardId: string) => (await sql`select balance_cents from loyalty_cards where id = ${cardId}`)[0].balance_cents as number
const ledger = (cardId: string) => sql`select id, type, points, amount_cents, balance_after_cents, purchase_cents, request_id, parent_tx_id, note, reverses_tx_id from loyalty_transactions where card_id = ${cardId} order by created_at, id`
async function enroll() {
  const r = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...fakeCustomer('cb'), programId: cbId })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body.cardId as string
}
const purchase = (c: string, amount: unknown, extra: Record<string, unknown> = {}, requestId = randomUUID(), who: 'admin' | 'cashier' = 'cashier') =>
  as(world().a, who).post('/api/admin/loyalty/operate', { code: c, requestId, op: 'purchase', amount, ...extra })
async function cardWithBalance(cents: number) {
  const id = await enroll()
  await sql`update loyalty_cards set balance_cents = ${cents} where id = ${id}`
  return { id, code: await code(id) }
}

beforeAll(async () => {
  const { a } = world()
  expect((await platform(a.id, { multiProgramEnabled: true, cardTypesEnabled: true })).status).toBe(200)
  const r = await admin().post('/api/admin/loyalty/programs', { name: 'Cashback E2E', cardType: 'cashback', typeConfig: rules() })
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  cbId = r.body.id
  const g = await admin().post('/api/admin/loyalty/programs', { name: 'Regalo (cashback e2e)', cardType: 'gift' })
  giftId = g.body.id
})
afterAll(async () => {
  const { a } = world()
  for (const id of [cbId, giftId]) if (id) await sql`delete from loyalty_programs where id = ${id}`
  await platform(a.id, { multiProgramEnabled: false, cardTypesEnabled: false })
  await sql.end()
})

describe('programa de cashback', () => {
  it('se crea sin sellos ni meta; el porcentaje es obligatorio y válido', async () => {
    const list = await admin().get('/api/admin/loyalty/programs')
    const p = list.body.find((x: any) => x.id === cbId)
    expect(p).toMatchObject({ cardType: 'cashback', welcomePoints: 0, rewardThreshold: null, typeConfig: { percentBp: 500, minPurchaseCents: 5000, maxOperationCents: 200000 } })
    for (const bad of [{}, { percentBp: 0 }, { percentBp: 10001 }, { percentBp: 2.5 }, { percentBp: 500, maxOperationCents: 5 }]) {
      expect((await admin().post('/api/admin/loyalty/programs', { name: 'X', cardType: 'cashback', typeConfig: bad })).status, JSON.stringify(bad)).toBe(400)
    }
    expect((await admin().put(`/api/admin/loyalty/programs/${cbId}`, { name: 'Cashback E2E', cardType: 'stamps' })).status).toBe(409)
  })
})

describe('registro público', () => {
  it('el cliente se registra solo, con saldo 0 y sin movimientos; la página dice cuánto gana', async () => {
    const pub = publicOf(world().a)
    const info = await pub.get(`/api/public/loyalty/enroll?program=${cbId}`)
    expect(info.status).toBe(200)
    expect(info.body).toMatchObject({ cardType: 'cashback', highlight: '💰 Gana 5 % de cashback en cada compra' })
    expect((await pub.get('/api/public/loyalty/programs')).body.programs.map((p: any) => p.id)).toContain(cbId)
    const id = await enroll()
    expect(await balance(id)).toBe(0)
    expect(await ledger(id)).toHaveLength(0)
    const [row] = await sql`select points, total_visits from loyalty_cards where id = ${id}`
    expect(row).toMatchObject({ points: 0, total_visits: 0 })
  })
  it('"Entregar tarjeta": la página de recuperación muestra el tipo y el saldo, no puntos', async () => {
    const id = await enroll()
    await sql`update loyalty_cards set balance_cents = 4500 where id = ${id}`
    const h = await admin().post(`/api/admin/loyalty/cards/${id}/handoff`, {})
    const token = h.body.url.split('/').pop()
    const info = await publicOf(world().a).get(`/api/public/loyalty/recover/${token}`)
    expect(info.body.cardType).toBe('cashback')
    const done = await publicOf(world().a).post(`/api/public/loyalty/recover/${token}`, {})
    expect(done.status).toBe(200)
    expect(done.body).toMatchObject({ cardType: 'cashback', balanceCents: 4500 })
  })
})

describe('escaneo', () => {
  it('solo lee: saldo, porcentaje y mínimo; por celular se consulta pero no se registra compra', async () => {
    const { id, code: c } = await cardWithBalance(1000)
    const r = await cashier().post('/api/admin/loyalty/scan', { cardId: c })
    expect(r.body).toMatchObject({ needsInput: true, cardType: 'cashback', canSpend: true, card: { balanceCents: 1000 }, config: { percentBp: 500, minPurchaseCents: 5000 }, recent: null })
    const byPhone = await cashier().post('/api/admin/loyalty/scan', { cardId: id, via: 'phone' })
    expect(byPhone.body).toMatchObject({ needsInput: true, canSpend: false })
    expect(await ledger(id)).toHaveLength(0)
    expect(await balance(id)).toBe(1000)
  })
})

describe('registrar una compra', () => {
  it('$200 con 5 %: gana $10.00; el cajero puede; queda el movimiento y el aviso en la tarjeta', async () => {
    const id = await enroll()
    const c = await code(id)
    const reqId = randomUUID()
    const r = await purchase(c, '200', {}, reqId)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body).toMatchObject({ replay: false, card: { balanceCents: 1000 }, operation: { type: 'purchase', purchaseCents: 20000, usedCents: 0, earnedCents: 1000, toPayCents: 20000, balanceAfterCents: 1000 } })
    const rows = await ledger(id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ type: 'cashback', points: 0, amount_cents: 1000, balance_after_cents: 1000, purchase_cents: 20000, request_id: reqId, parent_tx_id: null, note: 'Cashback 5 %' })
    let notice: string | null = null
    for (let i = 0; i < 25 && !notice; i++) { await new Promise((ok) => setTimeout(ok, 150)); notice = (await sql`select last_notice from loyalty_cards where id = ${id}`)[0].last_notice }
    expect(notice).toBe('¡Ganaste $10.00 de cashback! Tu saldo es $10.00.')
  })
  it('compra bajo el mínimo o muy pequeña: 409, no se escribe nada', async () => {
    const id = await enroll()
    const c = await code(id)
    const low = await purchase(c, '49.99')
    expect(low.status).toBe(409)
    expect(low.body.error).toBe('La compra mínima para ganar cashback es $50.00.')
    expect((await purchase(c, '50')).status).toBe(200) // justo el mínimo
    expect(await balance(id)).toBe(250)
    expect(await ledger(id)).toHaveLength(1)
  })
  it('redondea hacia abajo al centavo y una compra que da 0 no se registra', async () => {
    expect((await setRules({ minPurchaseCents: 0 })).status).toBe(200)
    const id = await enroll()
    const c = await code(id)
    expect((await purchase(c, '0.10')).body.error).toBe('Esta compra es muy pequeña para generar cashback.')
    const r = await purchase(c, '0.99')
    expect(r.body.operation.earnedCents).toBe(4)
    expect((await purchase(c, '1234.56')).body.operation.earnedCents).toBe(6172) // 61.728 -> 61.72
    expect(await balance(id)).toBe(6176)
    expect((await setRules()).status).toBe(200)
  })
  it('montos inválidos y sobre el tope', async () => {
    const id = await enroll()
    const c = await code(id)
    for (const bad of [0, '0', -5, 'abc', '10.999', '12,5', '']) expect((await purchase(c, bad as any)).status, `monto ${bad}`).toBe(400)
    const over = await purchase(c, 2000.01)
    expect(over.status).toBe(400)
    expect(over.body.error).toBe('El monto máximo por operación es $2,000.00')
    expect(await balance(id)).toBe(0)
  })
  it('usar saldo: el cashback se gana solo sobre lo que no se paga con saldo; dos movimientos ligados', async () => {
    const { id, code: c } = await cardWithBalance(1000)
    const reqId = randomUUID()
    const r = await purchase(c, '100', { useBalance: '10' }, reqId)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.operation).toMatchObject({ purchaseCents: 10000, usedCents: 1000, earnedCents: 450, toPayCents: 9000, balanceAfterCents: 450 })
    const rows = await ledger(id)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ type: 'spend', amount_cents: -1000, balance_after_cents: 0, purchase_cents: 10000, request_id: reqId, parent_tx_id: null })
    expect(rows[1]).toMatchObject({ type: 'cashback', amount_cents: 450, balance_after_cents: 450, purchase_cents: 10000, request_id: null, parent_tx_id: rows[0].id })
    expect(rows.reduce((s, x) => s + x.amount_cents, 0) + 1000).toBe(await balance(id)) // el libro explica el saldo (partía de 1000 sin movimiento)
    // The notice is the cashback one (what was earned), with the final balance.
    let notice: string | null = null
    for (let i = 0; i < 25 && !notice; i++) { await new Promise((ok) => setTimeout(ok, 150)); notice = (await sql`select last_notice from loyalty_cards where id = ${id}`)[0].last_notice }
    expect(notice).toBe('¡Ganaste $4.50 de cashback! Tu saldo es $4.50.')
  })
  it('pagar todo con saldo: solo el cobro, sin cashback; el aviso es el de saldo usado', async () => {
    const { id, code: c } = await cardWithBalance(5000)
    const r = await purchase(c, '30', { useBalance: '30' })
    expect(r.body.operation).toMatchObject({ usedCents: 3000, earnedCents: 0, toPayCents: 0, balanceAfterCents: 2000 })
    const rows = await ledger(id)
    expect(rows.map((x) => x.type)).toEqual(['spend'])
    let notice: string | null = null
    for (let i = 0; i < 25 && !notice; i++) { await new Promise((ok) => setTimeout(ok, 150)); notice = (await sql`select last_notice from loyalty_cards where id = ${id}`)[0].last_notice }
    expect(notice).toBe('Usaste $30.00 de tu saldo. Te quedan $20.00.')
  })
  it('con saldo, la parte pagada en efectivo debe llegar al mínimo para ganar', async () => {
    const { id, code: c } = await cardWithBalance(4000)
    const r = await purchase(c, '80', { useBalance: '40' }) // quedan $40 en efectivo, bajo el mínimo de $50
    expect(r.body.operation).toMatchObject({ earnedCents: 0, toPayCents: 4000 })
    expect(await balance(id)).toBe(0)
  })
  it('más saldo del que hay, o más saldo que la compra: se rechaza sin tocar nada', async () => {
    const { id, code: c } = await cardWithBalance(1000)
    const a = await purchase(c, '100', { useBalance: '10.01' })
    expect(a.status).toBe(409)
    expect(a.body.error).toMatch(/no alcanza para usar \$10\.01/)
    const b = await purchase(c, '5', { useBalance: '6' })
    expect(b.status).toBe(400)
    expect((await purchase(c, '100', { useBalance: 'abc' })).status).toBe(400)
    expect(await balance(id)).toBe(1000)
    expect(await ledger(id)).toHaveLength(0)
  })
  it('mismo requestId: un solo registro aunque lleguen 6 a la vez; con otros montos, 409', async () => {
    const { id, code: c } = await cardWithBalance(1000)
    const reqId = randomUUID()
    const rs = await Promise.all(Array.from({ length: 6 }, () => purchase(c, '100', { useBalance: '10' }, reqId)))
    expect(rs.map((r) => r.status)).toEqual(Array(6).fill(200))
    expect(rs.filter((r) => r.body.replay === false)).toHaveLength(1)
    for (const r of rs) expect(r.body.operation).toMatchObject({ purchaseCents: 10000, usedCents: 1000, earnedCents: 450 })
    expect(await balance(id)).toBe(450)
    expect(await ledger(id)).toHaveLength(2)
    expect((await purchase(c, '101', { useBalance: '10' }, reqId)).status).toBe(409)
    expect((await purchase(c, '100', { useBalance: '9' }, reqId)).status).toBe(409)
    expect((await purchase(c, '100', {}, reqId)).status).toBe(409)
    expect(await balance(id)).toBe(450)
    // Without balance used: the cashback row carries the key.
    const id2 = await enroll(); const c2 = await code(id2); const k = randomUUID()
    const two = await Promise.all([1, 2, 3].map(() => purchase(c2, '60', {}, k)))
    expect(two.map((r) => r.status)).toEqual([200, 200, 200])
    expect(await balance(id2)).toBe(300)
    expect(await ledger(id2)).toHaveLength(1)
  })
  it('dos cajeros usando el mismo saldo a la vez: solo uno lo usa', async () => {
    const { id, code: c } = await cardWithBalance(1000)
    const rs = await Promise.all([purchase(c, '100', { useBalance: '8' }), purchase(c, '100', { useBalance: '8' }, randomUUID(), 'admin')])
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409])
    // 1000 - 800 (used) + 5 % of $92.00 (460) = 660; the ledger (-800 + 460) explains the change from 1000.
    expect(await balance(id)).toBe(660)
    expect((await ledger(id)).reduce((sum, x) => sum + x.amount_cents, 0)).toBe(-340)
  })
  it('tarjeta bloqueada, anulada o programa inactivo: no registra', async () => {
    const id = await enroll()
    const c = await code(id)
    await sql`update loyalty_cards set status = 'blocked' where id = ${id}`
    expect((await purchase(c, '100')).body.error).toBe('Tarjeta bloqueada')
    await sql`update loyalty_cards set status = 'voided' where id = ${id}`
    expect((await purchase(c, '100')).body.error).toBe('Tarjeta anulada')
    await sql`update loyalty_cards set status = 'active' where id = ${id}`
    // D11: deactivated = no new cashback; using the balance still works (and earns nothing).
    await sql`update loyalty_programs set active = false where id = ${cbId}`
    expect((await purchase(c, '100')).body.error).toBe('Este programa ya no da cashback. El cliente sí puede usar su saldo.')
    await sql`update loyalty_cards set balance_cents = 1000 where id = ${id}`
    const used = await purchase(c, '100', { useBalance: '10' })
    expect(used.status).toBe(200)
    expect(used.body.operation).toMatchObject({ usedCents: 1000, earnedCents: 0, toPayCents: 9000 })
    expect((await sql`select balance_cents from loyalty_cards where id = ${id}`)[0].balance_cents).toBe(0)
    await sql`update loyalty_programs set active = true where id = ${cbId}`
    expect((await purchase(c, '100')).status).toBe(200)
  })
  it('otra tienda no puede registrar compras en esta tarjeta', async () => {
    const id = await enroll()
    expect((await as(world().b, 'cashier').post('/api/admin/loyalty/operate', { code: await code(id), requestId: randomUUID(), op: 'purchase', amount: 100 })).status).toBe(404)
    expect(await ledger(id)).toHaveLength(0)
  })
  it('cada operación solo aplica a su tipo de tarjeta', async () => {
    const id = await enroll()
    const c = await code(id)
    expect((await as(world().a, 'cashier').post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), op: 'spend', amount: 10 })).status).toBe(409)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/topup`, { requestId: randomUUID(), amount: 10 })).status).toBe(409)
    expect((await admin().post('/api/admin/loyalty/gift-cards', { programId: cbId, requestId: randomUUID(), amount: 10 })).status).toBe(404)
    const g = await admin().post('/api/admin/loyalty/gift-cards', { programId: giftId, requestId: randomUUID(), amount: 100 })
    const gcode = await code(g.body.card.id)
    expect((await purchase(gcode, 100)).status).toBe(409)
    expect(await balance(id)).toBe(0)
  })
})

describe('compra repetida', () => {
  it('el escaneo avisa que hace minutos ya se registró una compra (el mismo cliente mostrando el QR dos veces)', async () => {
    const id = await enroll()
    const c = await code(id)
    await purchase(c, '100')
    const r = await cashier().post('/api/admin/loyalty/scan', { cardId: c })
    expect(r.body.recent).toMatchObject({ type: 'cashback', amountCents: 500, purchaseCents: 10000 })
    await sql`update loyalty_transactions set created_at = created_at - interval '11 minutes' where card_id = ${id}`
    expect((await cashier().post('/api/admin/loyalty/scan', { cardId: c })).body.recent).toBeNull()
  })
})

describe('correcciones', () => {
  it('revertir el cashback quita lo que queda sin dejar saldo negativo; revertir el cobro devuelve el saldo', async () => {
    const { id, code: c } = await cardWithBalance(1000)
    await purchase(c, '100', { useBalance: '10' }) // spend -1000, cashback +450 -> 450
    const [spend, cb] = await ledger(id)
    const back = await admin().post(`/api/admin/loyalty/movements/${spend.id}/reverse`, { note: 'Se canceló la compra' })
    expect(back.status).toBe(200)
    expect(await balance(id)).toBe(1450)
    const rev = await admin().post(`/api/admin/loyalty/movements/${cb.id}/reverse`, { note: 'Se canceló la compra' })
    expect(rev.status).toBe(200)
    expect(rev.body.shortfallCents).toBe(0)
    expect(await balance(id)).toBe(1000)
    // Cashback spent before the refund: only what is left comes back.
    const { id: id2, code: c2 } = await cardWithBalance(0)
    await purchase(c2, '200') // +1000
    await purchase(c2, '10', { useBalance: '7' }) // spends 700 (and earns nothing: base 3 < min)
    const earned = (await ledger(id2))[0]
    const r2 = await admin().post(`/api/admin/loyalty/movements/${earned.id}/reverse`, { note: 'Devolución' })
    expect(r2.status).toBe(200)
    expect(r2.body.shortfallCents).toBe(700)
    expect(await balance(id2)).toBe(0)
    expect((await admin().post(`/api/admin/loyalty/movements/${earned.id}/reverse`, { note: 'otra vez' })).status).toBe(409)
  })
  it('cambiar el porcentaje solo afecta compras futuras; ajuste manual y anular con saldo funcionan', async () => {
    const { id, code: c } = await cardWithBalance(0)
    await purchase(c, '100')
    expect((await setRules({ percentBp: 1000 })).status).toBe(200)
    await purchase(c, '100')
    const rows = await ledger(id)
    expect(rows.map((x) => [x.amount_cents, x.note])).toEqual([[500, 'Cashback 5 %'], [1000, 'Cashback 10 %']])
    expect((await setRules()).status).toBe(200)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/balance-adjust`, { amount: -2000, note: 'x' })).status).toBe(409)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/balance-adjust`, { amount: -5, note: 'Error de captura' })).status).toBe(200)
    expect(await balance(id)).toBe(1000)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/void`, {})).status).toBe(409)
    expect((await admin().post(`/api/admin/loyalty/cards/${id}/void`, { balance: { reason: 'accepted_loss' } })).status).toBe(200)
    expect(await balance(id)).toBe(0)
    expect((await admin().del(`/api/admin/loyalty/cards/${id}`)).status).toBe(409)
  })
})
