import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { as, world } from './helpers'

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
// Cards are inserted directly (not through the public enroll, which is rate-limited per IP: this file needs dozens).
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
async function newCard(tag: string) {
  const code = Array.from({ length: 8 }, () => CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]).join('')
  const [row] = await sql`insert into loyalty_cards (tenant_id, program_id, customer_name, customer_email, serial_number, member_code, auth_token)
    values (${world().a.id}, ${programId}, ${'Cliente ' + tag}, ${`${tag}-${randomUUID().slice(0, 8)}@loyalty-test.invalid`}, ${randomUUID()}, ${code}, ${randomUUID().replace(/-/g, '')})
    returning id, member_code`
  cards.push(row.id)
  return { id: row.id as string, code: row.member_code as string }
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

describe('premio dentro de la venta (parte 2)', () => {
  const redeemReady = async (tag: string) => { const c = await newCard(tag); await sql`update loyalty_cards set points = ${THRESHOLD} where id = ${c.id}`; return c }
  const saleRow = async (saleId: string) => (await sql`select status, reward_amount::float as amount, reward_product_id, redeem_tx_id, earn_tx_id from sale_loyalty_cards where sale_id = ${saleId}`)

  it('1 producto que va gratis: venta en $0 con descuento, premio canjeado y SIN sello', async () => {
    const c = await redeemReady('pos-reward')
    const r = await sell({ loyaltyCards: [{ token: await scan(c.code), rewardItemIndex: 0 }] })
    expect(r.status).toBe(201)
    expect(Number(r.body.total)).toBe(0)
    expect(Number(r.body.discount)).toBe(40)
    expect(r.body.loyalty[0]).toMatchObject({ status: 'redeemed', earned: 0 })
    expect(await points(c.id)).toMatchObject({ points: 0, total_visits: 0 })
    const [row] = await saleRow(r.body.id)
    expect(row).toMatchObject({ status: 'redeemed', amount: 40, reward_product_id: world().a.plainProductId, earn_tx_id: null })
    const [tx] = await sql`select type, points, sale_id, note from loyalty_transactions where id = ${row.redeem_tx_id}`
    expect(tx).toMatchObject({ type: 'redeem', points: -THRESHOLD, sale_id: r.body.id, note: 'Bebida gratis' })
    const [audit] = await sql`select payload from audit_log where event_type = 'loyalty_redeem' and payload->>'saleId' = ${r.body.id}`
    expect(audit.payload).toMatchObject({ pointsBefore: THRESHOLD, pointsAfter: 0 })
  })

  it('2 productos: Ana canjea uno y Beto suma sello con el otro; 1 producto no alcanza para los dos', async () => {
    const a = await redeemReady('pos-reward-a'); const b = await newCard('pos-reward-b')
    const one = await sell({ loyaltyCards: [{ token: await scan(a.code), rewardItemIndex: 0 }, { token: await scan(b.code) }] })
    expect(one.status).toBe(400)
    const two = await sell({ items: [item(2)], loyaltyCards: [{ token: await scan(a.code), rewardItemIndex: 0 }, { token: await scan(b.code) }] })
    expect(two.status).toBe(201)
    expect(Number(two.body.total)).toBe(40)
    expect(two.body.loyalty.map((x: any) => x.status).sort()).toEqual(['redeemed', 'stamped'])
  })

  it('por celular no se canjea; sin premio disponible se rechaza; con fecha atrasada no se canjea', async () => {
    const c = await redeemReady('pos-reward-rules')
    const phone = await cashier().post('/api/admin/pos/loyalty/scan', { cardId: c.id, via: 'phone' })
    expect((await sell({ loyaltyCards: [{ token: phone.body.token, rewardItemIndex: 0 }] })).status).toBe(400)
    const yesterday = new Date(Date.now() - 86400_000).toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' })
    const back = await sell({ saleDate: `${yesterday}T00:00:00.000Z`, loyaltyCards: [{ token: await scan(c.code), rewardItemIndex: 0 }] })
    expect(back.status).toBe(400)
    expect(back.body.error).toMatch(/otra fecha/)
    await sql`update loyalty_cards set points = ${THRESHOLD - 1} where id = ${c.id}`
    const none = await sell({ loyaltyCards: [{ token: await scan(c.code), rewardItemIndex: 0 }] })
    expect(none.status).toBe(409)
    expect(none.body.error).toMatch(/ya no tiene un premio/)
    expect((await points(c.id)).points).toBe(THRESHOLD - 1)
  })

  it('campaña 2x1 y premio: nunca descuentan la misma unidad', async () => {
    const p = await admin().post('/api/admin/products', { categoryId: world().a.categoryId, name: `Té 2x1 ${randomUUID().slice(0, 6)}`, price: 30, stock: 50 })
    expect(p.status).toBe(201)
    const camp = await admin().post('/api/admin/campaigns', { name: '2x1 té e2e', type: 'nxm', config: { buy: 2, pay: 1 }, productIds: [p.body.id] })
    expect(camp.status).toBe(201)
    try {
      const c = await redeemReady('pos-reward-campaign')
      // 3 tés: 1 gratis por premio; de los 2 restantes, el 2x1 regala 1 → se paga 1 (30).
      const r = await sell({ items: [{ productId: p.body.id, quantity: 3, unitPrice: 30 }], loyaltyCards: [{ token: await scan(c.code), rewardItemIndex: 0 }] })
      expect(r.status).toBe(201)
      expect(Number(r.body.total)).toBe(30)
      expect(r.body.rewardDiscount).toBe(30)
      expect(r.body.campaignDiscount).toBe(30)
    } finally {
      await sql`delete from campaigns where id = ${camp.body.id}`
    }
  })

  it('cancelar la venta devuelve el premio (lo que se restó en ese canje)', async () => {
    const c = await redeemReady('pos-reward-cancel')
    const r = await sell({ loyaltyCards: [{ token: await scan(c.code), rewardItemIndex: 0 }] })
    expect((await points(c.id)).points).toBe(0)
    await sql`update loyalty_programs set reward_threshold = ${THRESHOLD + 2} where id = ${programId}` // the goal changed since
    try {
      expect((await admin().del(`/api/admin/sales/${r.body.id}`)).status).toBe(200)
    } finally {
      await sql`update loyalty_programs set reward_threshold = ${THRESHOLD} where id = ${programId}`
    }
    expect((await points(c.id)).points).toBe(THRESHOLD)
    const [adj] = await sql`select points, note from loyalty_transactions where card_id = ${c.id} and type = 'adjust'`
    expect(adj).toMatchObject({ points: THRESHOLD })
    expect(adj.note).toMatch(/premio devuelto/)
    expect((await saleRow(r.body.id))[0].status).toBe('reversed')
  })

  it('Point: el cobro ya trae el descuento del premio; si el premio ya no estaba (L06), la venta se registra al total real, sin descuento, y queda en auditoría', async () => {
    const lines = (q: number) => [{ productId: world().a.plainProductId, name: 'Galleta E2E', quantity: q, price: 40 }]
    const payAndRegister = async (amount: number, body: Record<string, unknown>) => {
      const charge = await cashier().post('/api/admin/point/charge', { amount })
      await cashier().post(`/api/admin/point/mock-resolve/${charge.body.orderId}`, { outcome: 'paid' })
      return cashier().post('/api/admin/point/register-sale', { orderId: charge.body.orderId, total: amount, ...body })
    }
    const c = await redeemReady('pos-reward-point')
    const ok = await payAndRegister(40, { items: lines(2), loyaltyCards: [{ token: await scan(c.code), rewardItemIndex: 0 }] })
    expect(ok.status).toBe(200)
    expect(ok.body.loyalty[0].status).toBe('redeemed')
    expect((await points(c.id)).points).toBe(0)

    // The prize was redeemed in the loyalty scanner while the terminal was charging.
    const d = await redeemReady('pos-reward-point-gone')
    const token = await scan(d.code)
    expect((await cashier().post('/api/admin/loyalty/redeem', { code: d.code, requestId: randomUUID() })).status).toBe(200)
    const late = await payAndRegister(40, { items: lines(2), loyaltyCards: [{ token, rewardItemIndex: 0 }] })
    expect(late.status).toBe(200)
    // The server decides the prize (decision D-4): the card no longer has it, so the sale is registered at its real
    // total (the $40 shortfall is audited) and the card is just a normal stamp card.
    expect(late.body.loyalty[0].status).toBe('stamped')
    const [sale] = await sql`select total::float as total, discount::float as discount from sales where id = ${late.body.saleId}`
    expect(sale).toMatchObject({ total: 80, discount: 0 })
    const [ignored] = await sql`select payload from audit_log where event_type = 'point_prize_ignored' and entity_id = ${late.body.saleId}`
    expect(ignored.payload).toMatchObject({ requested: 1, applied: 0, cards: [{ cardId: d.id, reason: 'no_prize' }] })
    const [short] = await sql`select payload from audit_log where event_type = 'point_underpaid' and entity_id = ${late.body.saleId}`
    expect(short.payload).toMatchObject({ shortfall: 40, causes: ['prize_ignored'] })
  })
})

describe('agregar la tarjeta a una venta ya cerrada (parte 4)', () => {
  const attach = (saleId: string, token: string, who = cashier()) => who.post(`/api/admin/sales/${saleId}/loyalty`, { token })
  const age = (saleId: string, hours: number) => sql`update sales set created_at = (now() at time zone 'UTC') - make_interval(hours => ${hours}) where id = ${saleId}`
  const rowOf = async (saleId: string, cardId: string) => (await sql`select id, status from sale_loyalty_cards where sale_id = ${saleId} and card_id = ${cardId}`)[0]

  it('su cajero, dentro de 3 h: directo, con sello; la misma tarjeta otra vez no', async () => {
    const c = await newCard('late-own')
    const s = await sell({})
    const r = await attach(s.body.id, await scan(c.code))
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ status: 'stamped', direct: true })
    expect((await points(c.id)).points).toBe(1)
    expect((await attach(s.body.id, await scan(c.code))).status).toBe(409)
    const [audit] = await sql`select payload from audit_log where event_type = 'loyalty_card_added_late' and entity_id = ${s.body.id}`
    expect(audit.payload).toMatchObject({ cardId: c.id, status: 'stamped' })
  })

  it('1 producto que ya tiene tarjeta con sello: no cabe otra', async () => {
    const a = await newCard('late-cap-a'); const b = await newCard('late-cap-b')
    const s = await sell({ loyaltyCards: [{ token: await scan(a.code) }] })
    const r = await attach(s.body.id, await scan(b.code))
    expect(r.status).toBe(400)
    expect(r.body.error).toMatch(/no tiene productos para otra tarjeta/)
  })

  it('más de 3 h después: queda en aprobación sin sello; el admin aprueba y se da el sello', async () => {
    const c = await newCard('late-request')
    const s = await sell({})
    await age(s.body.id, 4)
    const r = await attach(s.body.id, await scan(c.code))
    expect(r.status).toBe(202)
    expect(r.body).toMatchObject({ status: 'requested', direct: false })
    expect((await points(c.id)).points).toBe(0)
    const list = await admin().get('/api/admin/sales/loyalty-requests')
    const req = list.body.items.find((x: any) => x.sale?.id === s.body.id)
    expect(req).toMatchObject({ customerName: expect.any(String), requestedBy: expect.any(String) })
    expect((await cashier().get('/api/admin/sales/loyalty-requests')).status).toBe(403)
    const ok = await admin().post(`/api/admin/sales/loyalty-requests/${req.id}`, { approve: true })
    expect(ok.status).toBe(200)
    expect(ok.body.status).toBe('stamped')
    expect((await points(c.id)).points).toBe(1)
    expect((await admin().post(`/api/admin/sales/loyalty-requests/${req.id}`, { approve: true })).status).toBe(404) // already decided
  })

  it('rechazada: sin sello', async () => {
    const c = await newCard('late-reject')
    const s = await sell({})
    await age(s.body.id, 5)
    await attach(s.body.id, await scan(c.code))
    const row = await rowOf(s.body.id, c.id)
    expect((await admin().post(`/api/admin/sales/loyalty-requests/${row.id}`, { approve: false })).status).toBe(200)
    expect((await rowOf(s.body.id, c.id)).status).toBe('request_rejected')
    expect((await points(c.id)).points).toBe(0)
  })

  it('venta de otro cajero: el cajero solo puede pedirlo; el admin lo agrega directo aunque sea vieja', async () => {
    const a = await newCard('late-other-a'); const b = await newCard('late-other-b')
    const s = await sell({ items: [item(2)] }, admin())
    expect((await attach(s.body.id, await scan(a.code))).status).toBe(202)
    await age(s.body.id, 30)
    const r = await attach(s.body.id, await scan(b.code), admin())
    expect(r.status).toBe(201)
    expect(r.body.status).toBe('stamped')
  })

  it('por celular también; venta cancelada no; si se cancela con una solicitud pendiente, se rechaza', async () => {
    const c = await newCard('late-phone')
    const s = await sell({})
    const phone = await cashier().post('/api/admin/pos/loyalty/scan', { cardId: c.id, via: 'phone' })
    expect((await attach(s.body.id, phone.body.token)).body.status).toBe('stamped')

    const d = await newCard('late-cancelled')
    const s2 = await sell({})
    await age(s2.body.id, 4)
    await attach(s2.body.id, await scan(d.code))
    expect((await admin().del(`/api/admin/sales/${s2.body.id}`)).status).toBe(200)
    expect((await rowOf(s2.body.id, d.id)).status).toBe('rejected')
    expect((await attach(s2.body.id, await scan(d.code))).status).toBe(409)
  })
})
