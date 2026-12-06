import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { as, fakeCustomer, publicOf, world } from './helpers'

// Loyalty in the POS, part 1 (.kiro/specs/loyalty-pos.md): cards scanned into the cart get their stamp when the sale
// is saved (normal checkout and Point), one per day, never two sales for one checkout, taken back when the sale is
// cancelled (unless already used in a redemption), and for backdated sales on approval, on the sale's day.
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const sql = postgres(DATABASE_URL, { max: 1 })
// Same secret as the Compose API (docker-compose.yml), to make receipts "scanned 3 h ago".
process.env.JWT_SECRET = process.env.E2E_JWT_SECRET ?? 'dev-secret-change-in-production'
const { signScanReceipt } = await import('../src/lib/loyalty/pos-logic')

let programId = ''
let createdProgram = false
const THRESHOLD = 3
const cards: string[] = []
let original: any = null

const cashier = () => as(world().a, 'cashier')
const admin = () => as(world().a)
const item = (quantity = 1) => ({ productId: world().a.plainProductId, quantity, unitPrice: 40 })
async function newCard(tag: string) {
  const r = await publicOf(world().a).post('/api/public/loyalty/enroll', { ...fakeCustomer(tag), programId })
  expect([200, 201]).toContain(r.status)
  cards.push(r.body.cardId)
  // Start clean: no welcome points, no stamps today.
  await sql`update loyalty_cards set points = 0, total_visits = 0 where id = ${r.body.cardId}`
  await sql`delete from loyalty_transactions where card_id = ${r.body.cardId}`
  const [{ member_code }] = await sql`select member_code from loyalty_cards where id = ${r.body.cardId}`
  return { id: r.body.cardId as string, code: member_code as string }
}
async function scan(code: string) {
  const r = await cashier().post('/api/admin/pos/loyalty/scan', { code })
  expect(r.status).toBe(200)
  return r.body.token as string
}
const points = async (id: string) => (await sql`select points, total_visits from loyalty_cards where id = ${id}`)[0]
const sell = (body: Record<string, unknown>, who = cashier()) => who.post('/api/admin/sales', { items: [item()], paymentMethod: 'cash', ...body })

beforeAll(async () => {
  await sql`update tenants set config = jsonb_set(coalesce(config, '{}'), '{modules,loyalty}', 'true') where id in ${sql([world().a.id, world().b.id])}`
  const [p] = await sql`select * from loyalty_programs where tenant_id = ${world().a.id} order by created_at limit 1`
  if (p) {
    programId = p.id; original = p
    await sql`update loyalty_programs set active = true, max_scans_per_day = 1, points_per_visit = 1, reward_threshold = ${THRESHOLD}, reward_description = 'Bebida gratis' where id = ${programId}`
  } else {
    const c = await admin().post('/api/admin/loyalty/programs', { name: 'POS E2E', pointsPerVisit: 1, welcomePoints: 0, maxScansPerDay: 1, rewardThreshold: THRESHOLD, rewardDescription: 'Bebida gratis' })
    expect(c.status).toBe(201)
    programId = c.body.id; createdProgram = true
  }
})
afterAll(async () => {
  if (cards.length) {
    await sql`delete from sales where id in (select sale_id from sale_loyalty_cards where card_id in ${sql(cards)})`
    await sql`delete from loyalty_cards where id in ${sql(cards)}`
  }
  if (createdProgram) await sql`delete from loyalty_programs where id = ${programId}`
  else if (original) {
    await sql`update loyalty_programs set active = ${original.active}, max_scans_per_day = ${original.max_scans_per_day}, points_per_visit = ${original.points_per_visit},
      reward_threshold = ${original.reward_threshold}, reward_description = ${original.reward_description} where id = ${programId}`
  }
  await sql.end()
})

describe('escanear en el POS', () => {
  it('por QR: devuelve la tarjeta y el comprobante, sin tocar la tarjeta', async () => {
    const c = await newCard('pos-scan')
    const r = await cashier().post('/api/admin/pos/loyalty/scan', { code: c.code })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ via: 'qr', stampedToday: false, card: { id: c.id, points: 0 } })
    expect(typeof r.body.token).toBe('string')
    expect(await points(c.id)).toMatchObject({ points: 0, total_visits: 0 })
    expect(JSON.stringify(r.body)).not.toContain(c.code) // no member code in the answer
  })
  it('por celular (alternativa) y tarjeta de otra tienda', async () => {
    const c = await newCard('pos-phone')
    const p = await cashier().post('/api/admin/pos/loyalty/scan', { cardId: c.id, via: 'phone' })
    expect(p.body.via).toBe('phone')
    const other = await as(world().b, 'cashier').post('/api/admin/pos/loyalty/scan', { code: c.code })
    expect(other.status).toBe(404)
  })
})

describe('el sello se da al cerrar la venta', () => {
  it('venta con tarjeta: +1 sello ligado a la venta y al cajero', async () => {
    const c = await newCard('pos-sale')
    const r = await sell({ loyaltyCards: [{ token: await scan(c.code) }] })
    expect(r.status).toBe(201)
    expect(r.body.loyalty).toEqual([expect.objectContaining({ cardId: c.id, status: 'stamped', earned: 1 })])
    expect(await points(c.id)).toMatchObject({ points: 1, total_visits: 1 })
    const [tx] = await sql`select type, points, sale_id, performed_by, note from loyalty_transactions where card_id = ${c.id}`
    expect(tx).toMatchObject({ type: 'earn', points: 1, sale_id: r.body.id, performed_by: world().a.cashierId, note: 'Venta' })
    const detail = await admin().get(`/api/admin/sales/${r.body.id}`)
    expect(detail.body.loyalty).toEqual([expect.objectContaining({ cardId: c.id, status: 'stamped', scannedVia: 'qr' })])
  })

  it('segunda compra el mismo día: queda ligada, sin sello', async () => {
    const c = await newCard('pos-twice')
    await sell({ loyaltyCards: [{ token: await scan(c.code) }] })
    const r = await sell({ loyaltyCards: [{ token: await scan(c.code) }] })
    expect(r.body.loyalty[0]).toMatchObject({ status: 'daily_limit', earned: 0 })
    expect((await points(c.id)).points).toBe(1)
  })

  it('el mismo cobro enviado dos veces (también al mismo tiempo): una sola venta y un solo sello', async () => {
    const c = await newCard('pos-dup')
    const token = await scan(c.code)
    const clientRequestId = randomUUID()
    const rs = await Promise.all([1, 2, 3].map(() => sell({ clientRequestId, loyaltyCards: [{ token }] })))
    expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 201])
    expect(new Set(rs.map((r) => r.body.id)).size).toBe(1)
    const [{ n }] = await sql`select count(*)::int as n from sales where client_request_id = ${clientRequestId}`
    expect(n).toBe(1)
    expect((await points(c.id)).points).toBe(1)
  })

  it('1 producto y 2 tarjetas: se rechaza y no se crea la venta; 2 unidades sí permiten 2 tarjetas', async () => {
    const a = await newCard('pos-rule-a'); const b = await newCard('pos-rule-b')
    const cardsBody = [{ token: await scan(a.code) }, { token: await scan(b.code) }]
    const clientRequestId = randomUUID()
    const bad = await sell({ clientRequestId, loyaltyCards: cardsBody })
    expect(bad.status).toBe(400)
    expect(bad.body.error).toMatch(/al menos 1 producto por tarjeta/)
    expect((await sql`select count(*)::int as n from sales where client_request_id = ${clientRequestId}`)[0].n).toBe(0)
    const good = await sell({ items: [item(2)], loyaltyCards: cardsBody })
    expect(good.status).toBe(201)
    expect(good.body.loyalty.map((x: any) => x.status)).toEqual(['stamped', 'stamped'])
  })

  it('la misma tarjeta dos veces o un comprobante falso: rechazado', async () => {
    const c = await newCard('pos-repeat')
    const token = await scan(c.code)
    expect((await sell({ items: [item(2)], loyaltyCards: [{ token }, { token }] })).status).toBe(400)
    expect((await sell({ loyaltyCards: [{ token: token.slice(0, -3) + 'abc' }] })).status).toBe(400)
    expect((await points(c.id)).points).toBe(0)
  })

  it('escaneada hace más de 2 h: sin confirmar no da sello; confirmado sí', async () => {
    const a = await newCard('pos-late-a'); const b = await newCard('pos-late-b')
    const old = (id: string) => signScanReceipt({ t: world().a.id, c: id, v: 'qr', r: true, s: Date.now() - 3 * 3600_000 })
    const r1 = await sell({ loyaltyCards: [{ token: old(a.id) }] })
    expect(r1.body.loyalty[0].status).toBe('late')
    expect((await points(a.id)).points).toBe(0)
    const r2 = await sell({ loyaltyCards: [{ token: old(b.id), confirmLate: true }] })
    expect(r2.body.loyalty[0].status).toBe('stamped')
  })

  it('Point: el sello se da al registrar el cobro; nunca bloquea la venta (comprobantes de más se descartan)', async () => {
    const a = await newCard('pos-point-a'); const b = await newCard('pos-point-b')
    const charge = await cashier().post('/api/admin/point/charge', { amount: 40 })
    const orderId = charge.body.orderId
    expect((await cashier().post(`/api/admin/point/mock-resolve/${orderId}`, { outcome: 'paid' })).status).toBe(200)
    const r = await cashier().post('/api/admin/point/register-sale', {
      orderId, items: [{ productId: world().a.plainProductId, name: 'Galleta E2E', quantity: 1, price: 40 }], total: 40,
      loyaltyCards: [{ token: await scan(a.code) }, { token: await scan(b.code) }, { token: 'falso.x' }],
    })
    expect(r.status).toBe(200)
    expect(r.body.loyalty).toHaveLength(1) // 1 producto → 1 tarjeta
    expect(r.body.loyalty[0].status).toBe('stamped')
    expect((await points(a.id)).points + (await points(b.id)).points).toBe(1)
  })
})

describe('cancelación', () => {
  it('se quita el sello de la venta cancelada', async () => {
    const c = await newCard('pos-cancel')
    const r = await sell({ loyaltyCards: [{ token: await scan(c.code) }] })
    expect((await points(c.id)).points).toBe(1)
    const del = await admin().del(`/api/admin/sales/${r.body.id}`)
    expect(del.status).toBe(200)
    expect(await points(c.id)).toMatchObject({ points: 0, total_visits: 0 })
    const [adj] = await sql`select points, note, sale_id from loyalty_transactions where card_id = ${c.id} and type = 'adjust'`
    expect(adj).toMatchObject({ points: -1, sale_id: r.body.id })
    expect(adj.note).toMatch(/se quitó el sello/)
  })

  it('si ese sello ya se usó en un canje, no se resta nada (aunque tenga sellos nuevos) y queda en auditoría', async () => {
    const c = await newCard('pos-cancel-redeemed')
    await sql`update loyalty_cards set points = ${THRESHOLD - 1} where id = ${c.id}`
    const r = await sell({ loyaltyCards: [{ token: await scan(c.code) }] })
    expect((await points(c.id)).points).toBe(THRESHOLD)
    expect((await cashier().post('/api/admin/loyalty/redeem', { code: c.code, requestId: randomUUID() })).status).toBe(200)
    await sql`update loyalty_cards set points = 2 where id = ${c.id}` // later visits
    expect((await admin().del(`/api/admin/sales/${r.body.id}`)).status).toBe(200)
    expect((await points(c.id)).points).toBe(2)
    const [audit] = await sql`select payload from audit_log where event_type = 'loyalty_sale_reverse_partial' and entity_id = ${c.id}`
    expect(audit.payload).toMatchObject({ saleId: r.body.id, stamp: 1, removed: 0 })
  })

  it('cancelación por solicitud aprobada también quita el sello', async () => {
    const c = await newCard('pos-cancel-request')
    const r = await sell({ loyaltyCards: [{ token: await scan(c.code) }] })
    expect((await cashier().post(`/api/admin/sales/${r.body.id}/request-delete`, { reason: 'error' })).status).toBe(200)
    expect((await points(c.id)).points).toBe(1) // still pending
    expect((await admin().post(`/api/admin/sales/${r.body.id}/approve`, { status: 'approved' })).status).toBe(200)
    expect((await points(c.id)).points).toBe(0)
  })
})

describe('venta con fecha atrasada', () => {
  it('pendiente: sin sello; al aprobarse, sello para el día de la venta (no cuenta para el límite de hoy)', async () => {
    const c = await newCard('pos-backdated')
    const yesterday = new Date(Date.now() - 86400_000).toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' })
    const r = await sell({ saleDate: `${yesterday}T00:00:00.000Z`, loyaltyCards: [{ token: await scan(c.code) }] })
    expect(r.status).toBe(201)
    expect(r.body.status).toBe('pending_approval')
    expect(r.body.loyalty[0].status).toBe('pending')
    expect((await points(c.id)).points).toBe(0)
    expect((await admin().post(`/api/admin/sales/${r.body.id}/approve`, { status: 'approved' })).status).toBe(200)
    expect((await points(c.id)).points).toBe(1)
    const [tx] = await sql`select to_char(created_at at time zone 'UTC' at time zone 'America/Mexico_City', 'YYYY-MM-DD HH24') as at from loyalty_transactions where card_id = ${c.id} and type = 'earn'`
    expect(tx.at).toBe(`${yesterday} 12`)
    // Today's stamp is still available.
    const today = await sell({ loyaltyCards: [{ token: await scan(c.code) }] })
    expect(today.body.loyalty[0].status).toBe('stamped')
  })
  it('rechazada: sin sello', async () => {
    const c = await newCard('pos-backdated-rejected')
    const yesterday = new Date(Date.now() - 86400_000).toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' })
    const r = await sell({ saleDate: `${yesterday}T00:00:00.000Z`, loyaltyCards: [{ token: await scan(c.code) }] })
    expect((await admin().post(`/api/admin/sales/${r.body.id}/approve`, { status: 'rejected' })).status).toBe(200)
    expect((await points(c.id)).points).toBe(0)
    const [row] = await sql`select status from sale_loyalty_cards where sale_id = ${r.body.id}`
    expect(row.status).toBe('rejected')
  })
})
