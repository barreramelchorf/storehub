import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { as, fakeCustomer, publicOf, world } from './helpers'

// Prize redemption (decision 2026-12-05): only with the card's QR (member code), never after a phone lookup;
// no undo. Plus the scan path, now in one transaction with the card row locked.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const sql = postgres(DATABASE_URL, { max: 1 })

let programId = ''
// One program per store without the multi-program add-on: reuse the store's program (created by another file)
// with this file's rules and restore them afterwards, or create one and delete it at the end.
let createdProgram = false
let original: { reward_threshold: number | null; reward_description: string | null; max_scans_per_day: number; points_per_visit: number; active: boolean } | null = null
afterAll(async () => {
  if (createdProgram) await sql`delete from loyalty_programs where id = ${programId}`
  else if (original) {
    await sql`update loyalty_programs set reward_threshold = ${original.reward_threshold}, reward_description = ${original.reward_description},
      max_scans_per_day = ${original.max_scans_per_day}, points_per_visit = ${original.points_per_visit}, active = ${original.active} where id = ${programId}`
  }
  await sql.end()
})
let cardId = ''
let memberCode = ''
const THRESHOLD = 3

async function setPoints(points: number) { await sql`update loyalty_cards set points = ${points}, status = 'active' where id = ${cardId}` }
async function redeemTxs() { return sql`select points, balance_after, note, performed_by, request_id from loyalty_transactions where card_id = ${cardId} and type = 'redeem' order by created_at` }
const redeem = (code: string, requestId = randomUUID(), who: 'admin' | 'cashier' = 'cashier') =>
  as(world().a, who).post('/api/admin/loyalty/redeem', { code, requestId })

beforeAll(async () => {
  const { a } = world()
  const [existing] = await sql`select id, reward_threshold, reward_description, max_scans_per_day, points_per_visit, active from loyalty_programs where tenant_id = ${a.id} order by created_at limit 1`
  if (existing) {
    programId = existing.id
    original = existing as any
    await sql`update loyalty_programs set reward_threshold = ${THRESHOLD}, reward_description = 'Bebida gratis', max_scans_per_day = 1, points_per_visit = 1, active = true where id = ${programId}`
  } else {
    const p = await as(a).post('/api/admin/loyalty/programs', {
      name: 'Canje E2E', pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1, rewardThreshold: THRESHOLD, rewardDescription: 'Bebida gratis',
    })
    expect(p.status).toBe(201)
    programId = p.body.id
    createdProgram = true
  }
  const e = await publicOf(a).post('/api/public/loyalty/enroll', { ...fakeCustomer('canje'), programId })
  expect([200, 201]).toContain(e.status)
  cardId = e.body.cardId
  const [row] = await sql`select member_code from loyalty_cards where id = ${cardId}`
  memberCode = row.member_code
  expect(memberCode).toMatch(/^[0-9A-Z]{8}$/)
})

describe('escaneo', () => {
  it('suma una visita y responde sin credenciales del pase, con el premio disponible', async () => {
    await setPoints(THRESHOLD - 1)
    const r = await as(world().a, 'cashier').post('/api/admin/loyalty/scan', { cardId: memberCode })
    expect(r.status).toBe(200)
    expect(r.body.earned).toBe(1)
    expect(r.body.card.points).toBe(THRESHOLD)
    expect(r.body.reward).toEqual({ description: 'Bebida gratis', threshold: THRESHOLD, available: 1 })
    for (const k of ['authToken', 'serialNumber', 'memberCode']) expect(r.body.card[k]).toBeUndefined()
  })

  it('dos escaneos simultáneos de la misma tarjeta cuentan una sola visita (límite de 1 al día)', async () => {
    await sql`delete from loyalty_transactions where card_id = ${cardId} and type = 'earn' and performed_by is not null`
    await setPoints(0)
    const rs = await Promise.all([1, 2].map(() => as(world().a, 'cashier').post('/api/admin/loyalty/scan', { cardId: memberCode })))
    expect(rs.map((r) => r.status)).toEqual([200, 200])
    expect(rs.map((r) => r.body.earned).sort()).toEqual([0, 1])
    const [{ points }] = await sql`select points from loyalty_cards where id = ${cardId}`
    expect(points).toBe(1)
  })
})

describe('escaneo con premio disponible: visita o canje, nunca ambos', () => {
  const clearScans = () => sql`delete from loyalty_transactions where card_id = ${cardId} and type = 'earn' and performed_by is not null`
  const earnTxs = async () => (await sql`select count(*)::int as n from loyalty_transactions where card_id = ${cardId} and type = 'earn'`)[0].n
  const scan = (body: Record<string, unknown>) => as(world().a, 'cashier').post('/api/admin/loyalty/scan', body)

  it('con el QR no registra nada y pide elegir', async () => {
    await clearScans()
    await setPoints(THRESHOLD + 1)
    const before = await earnTxs()
    const r = await scan({ cardId: memberCode })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ needsChoice: true, earned: 0, alreadyScannedToday: false })
    expect(r.body.reward.available).toBe(1)
    expect(r.body.card.points).toBe(THRESHOLD + 1)
    expect(await earnTxs()).toBe(before)
  })

  it('"Sumar visita" (action earn) suma la visita y el premio sigue disponible', async () => {
    await clearScans()
    await setPoints(THRESHOLD)
    const r = await scan({ cardId: memberCode, action: 'earn' })
    expect(r.status).toBe(200)
    expect(r.body.earned).toBe(1)
    expect(r.body.needsChoice).toBeUndefined()
    expect(r.body.prizeEarnedNow).toBe(false)
    expect(r.body.card.points).toBe(THRESHOLD + 1)
    expect(r.body.reward.available).toBe(1)
  })

  it('la visita que completa el premio lo marca como recién ganado', async () => {
    await clearScans()
    await setPoints(THRESHOLD - 1)
    const r = await scan({ cardId: memberCode })
    expect(r.body).toMatchObject({ earned: 1, prizeEarnedNow: true })
    expect(r.body.needsChoice).toBeUndefined()
  })

  it('por celular o con un QR viejo (id) no se puede canjear, así que suma la visita directo', async () => {
    for (const body of [{ cardId, via: 'phone' }, { cardId }]) {
      await clearScans()
      await setPoints(THRESHOLD)
      const r = await scan(body)
      expect(r.body.earned).toBe(1)
      expect(r.body.needsChoice).toBeUndefined()
    }
  })

  it('con la visita de hoy ya registrada solo queda canjear', async () => {
    await clearScans()
    await setPoints(THRESHOLD - 1)
    await scan({ cardId: memberCode }) // visita de hoy, completa el premio
    const r = await scan({ cardId: memberCode })
    expect(r.body).toMatchObject({ earned: 0, alreadyScannedToday: true })
    expect(r.body.needsChoice).toBeUndefined()
    expect(r.body.reward.available).toBe(1)
  })
})

describe('canje de premio (solo con el QR)', () => {
  it('sin premio disponible responde 409 y no descuenta nada', async () => {
    await setPoints(THRESHOLD - 1)
    const before = (await redeemTxs()).length
    const r = await redeem(memberCode)
    expect(r.status).toBe(409)
    expect(r.body.error).toMatch(/todavía no tiene un premio/)
    expect((await redeemTxs()).length).toBe(before)
  })

  it('el cajero canjea con el código del QR: descuenta la meta, registra el canje y la auditoría', async () => {
    await setPoints(THRESHOLD * 2 + 1) // 2 premios
    const requestId = randomUUID()
    const r = await redeem(memberCode, requestId)
    expect(r.status).toBe(200)
    expect(r.body.replay).toBe(false)
    expect(r.body.redeemed).toEqual({ description: 'Bebida gratis' })
    expect(r.body.card.points).toBe(THRESHOLD + 1)
    expect(r.body.reward.available).toBe(1)
    const [tx] = await sql`select * from loyalty_transactions where request_id = ${requestId}`
    expect(tx).toMatchObject({ type: 'redeem', points: -THRESHOLD, balance_after: THRESHOLD + 1, note: 'Bebida gratis', performed_by: world().a.cashierId })
    const [audit] = await sql`select event_type, entity_id, payload from audit_log where event_type = 'loyalty_redeem' and payload->>'requestId' = ${requestId}`
    expect(audit).toMatchObject({ entity_id: cardId })
    expect(audit.payload).toMatchObject({ reward: 'Bebida gratis', pointsBefore: THRESHOLD * 2 + 1, pointsAfter: THRESHOLD + 1 })
  })

  it('un reintento o doble toque con la misma clave no canjea dos veces', async () => {
    await setPoints(THRESHOLD * 3)
    const requestId = randomUUID()
    const first = await redeem(memberCode, requestId)
    const again = await redeem(memberCode, requestId)
    expect(first.status).toBe(200)
    expect(again.status).toBe(200)
    expect(again.body.replay).toBe(true)
    expect(again.body.card.points).toBe(THRESHOLD * 2)
    const rows = await sql`select count(*)::int as n from loyalty_transactions where request_id = ${requestId}`
    expect(rows[0].n).toBe(1)
  })

  it('la misma clave enviada dos veces al mismo tiempo: un solo canje', async () => {
    await setPoints(THRESHOLD * 3)
    const requestId = randomUUID()
    const rs = await Promise.all([redeem(memberCode, requestId), redeem(memberCode, requestId)])
    expect(rs.map((r) => r.status)).toEqual([200, 200])
    const [{ n }] = await sql`select count(*)::int as n from loyalty_transactions where request_id = ${requestId}`
    expect(n).toBe(1)
    const [{ points }] = await sql`select points from loyalty_cards where id = ${cardId}`
    expect(points).toBe(THRESHOLD * 2)
  })

  it('dos canjes distintos al mismo tiempo con un solo premio: uno pasa y el otro se rechaza', async () => {
    await setPoints(THRESHOLD)
    const before = (await redeemTxs()).length
    const rs = await Promise.all([redeem(memberCode), redeem(memberCode)])
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409])
    expect((await redeemTxs()).length).toBe(before + 1)
    const [{ points }] = await sql`select points from loyalty_cards where id = ${cardId}`
    expect(points).toBe(0)
  })

  it('no acepta el id de la tarjeta (lo que da la búsqueda por celular ni los QR viejos)', async () => {
    await setPoints(THRESHOLD)
    const r = await redeem(cardId)
    expect(r.status).toBe(400)
    expect(r.body.error).toMatch(/Escanea el QR/)
    const [{ points }] = await sql`select points from loyalty_cards where id = ${cardId}`
    expect(points).toBe(THRESHOLD)
  })

  it('la búsqueda por celular no devuelve el código de la tarjeta', async () => {
    const [{ customer_phone: phone }] = await sql`select customer_phone from loyalty_cards where id = ${cardId}`
    const r = await as(world().a, 'cashier').get(`/api/admin/loyalty/cards/by-phone?phone=${phone}`)
    expect(r.status).toBe(200)
    const item = r.body.items.find((x: any) => x.id === cardId)
    expect(item).toBeTruthy()
    expect(JSON.stringify(item)).not.toContain(memberCode)
  })

  it('la ruta vieja por id ya no existe', async () => {
    const r = await as(world().a, 'cashier').post(`/api/admin/loyalty/cards/${cardId}/redeem`, {})
    expect(r.status).toBe(404)
  })

  it('tarjeta bloqueada o anulada: no se canjea', async () => {
    for (const [status, msg] of [['blocked', /bloqueada/], ['voided', /anulada/]] as const) {
      await sql`update loyalty_cards set points = ${THRESHOLD}, status = ${status} where id = ${cardId}`
      const r = await redeem(memberCode)
      expect(r.status).toBe(409)
      expect(r.body.error).toMatch(msg)
    }
    await setPoints(0)
  })

  it('con el código de una tarjeta de otra tienda: no la encuentra', async () => {
    await setPoints(THRESHOLD)
    const r = await as(world().b, 'cashier').post('/api/admin/loyalty/redeem', { code: memberCode, requestId: randomUUID() })
    expect(r.status).toBe(404)
    const [{ points }] = await sql`select points from loyalty_cards where id = ${cardId}`
    expect(points).toBe(THRESHOLD)
  })

  it('el canje manda el aviso "Al canjear el premio" (encendido por defecto) y respeta el apagado', async () => {
    const lastNotice = async () => (await sql`select last_notice from loyalty_cards where id = ${cardId}`)[0].last_notice as string | null
    const waitNotice = async (expected: string) => {
      for (let i = 0; i < 40 && (await lastNotice())?.replace('\u200B', '') !== expected; i++) await new Promise((r) => setTimeout(r, 100))
      return (await lastNotice())?.replace('\u200B', '')
    }
    const [{ notifications: saved }] = await sql`select notifications from loyalty_programs where id = ${programId}`
    try {
      await sql`update loyalty_programs set notifications = ${sql.json({})} where id = ${programId}`
      await sql`update loyalty_cards set last_notice = null where id = ${cardId}`
      await setPoints(THRESHOLD + 2)
      expect((await redeem(memberCode)).status).toBe(200)
      expect(await waitNotice('¡Disfruta tu Bebida gratis! Llevas 2 de 3 sellos para el siguiente.')).toBe('¡Disfruta tu Bebida gratis! Llevas 2 de 3 sellos para el siguiente.')

      await sql`update loyalty_programs set notifications = ${sql.json({ redeem: { enabled: false, message: 'x' } })} where id = ${programId}`
      await sql`update loyalty_cards set last_notice = 'antes' where id = ${cardId}`
      await setPoints(THRESHOLD)
      expect((await redeem(memberCode)).status).toBe(200)
      await new Promise((r) => setTimeout(r, 1500))
      expect(await lastNotice()).toBe('antes')
    } finally {
      await sql`update loyalty_programs set notifications = ${sql.json(saved ?? {})} where id = ${programId}`
    }
  })

  it('sin sesión no se puede canjear', async () => {
    const r = await publicOf(world().a).post('/api/admin/loyalty/redeem', { code: memberCode, requestId: randomUUID() })
    expect(r.status).toBe(401)
  })
})
