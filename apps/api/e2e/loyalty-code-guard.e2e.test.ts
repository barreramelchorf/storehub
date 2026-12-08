import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { Redis } from 'ioredis'
import { as, call, fakeCustomer, publicOf, world } from './helpers'

// D13 (owner decision 2026-12-07, details agreed the same day): per cashier and store, more than 20 card codes that do
// not exist in 10 minutes on /scan and /operate lock that cashier for 10 minutes (429) on everything that arrives by
// code. Phone lookups (card UUID) keep working; other users are not affected; one audit row per lock. The counter is
// in Redis, shared by every API pod.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const REDIS_URL = process.env.E2E_REDIS_URL ?? 'redis://localhost:6379'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const LOCK_MESSAGE = 'Demasiados códigos no válidos. Espera unos minutos e intenta de nuevo.'
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const sql = postgres(DATABASE_URL, { max: 2 })
const redis = new Redis(REDIS_URL)
const platform = (id: string, body: unknown) => call('PUT', `/api/platform/tenants/${id}`, { headers: { 'x-platform-key': PLATFORM_KEY }, body })
const store = () => world().a
const cashier = () => as(store(), 'cashier')
const admin = () => as(store(), 'admin')
const countKey = (userId: string) => `loyalty:bad-codes:${store().id}:${userId}`
const lockKey = (userId: string) => `loyalty:bad-codes-lock:${store().id}:${userId}`
const clear = async () => { for (const u of [store().cashierId, store().adminId]) await redis.del(countKey(u), lockKey(u)) }
/** A well-formed member code that no card has (8 of 32 characters: a collision is practically impossible). */
const unknownCode = () => Array.from({ length: 8 }, () => ALPHABET[Math.floor(Math.random() * 32)]).join('')
const scan = (who: ReturnType<typeof as>, cardId: string, via: 'qr' | 'phone' = 'qr') => who.post('/api/admin/loyalty/scan', { cardId, via })
const spend = (c: string) => cashier().post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), op: 'spend', amount: 1 })
const lockouts = async () => (await sql`select count(*)::int as n from audit_log where tenant_id = ${store().id} and event_type = 'loyalty_code_lockout' and user_id = ${store().cashierId}`)[0].n as number
const code = async (cardId: string) => (await sql`select member_code from loyalty_cards where id = ${cardId}`)[0].member_code as string

let stampsId = '', giftId = ''
let stampCard = { id: '', code: '' }, giftCard = { id: '', code: '' }

beforeAll(async () => {
  expect((await platform(store().id, { multiProgramEnabled: true, cardTypesEnabled: true })).status).toBe(200)
  stampsId = (await admin().post('/api/admin/loyalty/programs', { name: 'Sellos límite' })).body.id
  giftId = (await admin().post('/api/admin/loyalty/programs', { name: 'Regalo límite', cardType: 'gift' })).body.id
  const e = await publicOf(store()).post('/api/public/loyalty/enroll', { ...fakeCustomer('guard'), programId: stampsId })
  expect(e.status, JSON.stringify(e.body)).toBe(201)
  stampCard = { id: e.body.cardId, code: await code(e.body.cardId) }
  const s = await admin().post('/api/admin/loyalty/gift-cards', { programId: giftId, requestId: randomUUID(), amount: 100, customerName: 'Cliente límite' })
  expect(s.status, JSON.stringify(s.body)).toBe(201)
  giftCard = { id: s.body.card.id, code: await code(s.body.card.id) }
})
beforeEach(clear)
afterAll(async () => {
  await clear()
  await sql`delete from audit_log where tenant_id = ${store().id} and event_type = 'loyalty_code_lockout'`
  for (const id of [stampsId, giftId]) if (id) await sql`delete from loyalty_programs where id = ${id}`
  await platform(store().id, { multiProgramEnabled: false, cardTypesEnabled: false })
  redis.disconnect()
  await sql.end()
})

describe('D13. límite de códigos no válidos por cajero', () => {
  it('un cajero normal no llega: 100 escaneos de sellos válidos y 20 códigos que no existen no bloquean', async () => {
    for (let i = 0; i < 100; i++) {
      const r = await scan(cashier(), stampCard.code)
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      if (i % 5 === 0) {
        const bad = await scan(cashier(), unknownCode())
        expect(bad.status).toBe(404)
        expect(bad.body.error).toBe('Tarjeta no encontrada')
      }
    }
    expect((await scan(cashier(), stampCard.code)).status).toBe(200)
    expect(await lockouts()).toBe(0)
  })

  it('el código no válido 21 bloquea al cajero 10 minutos en todo lo que llega por código; por celular sigue; otros usuarios no', async () => {
    for (let i = 0; i < 20; i++) expect((await scan(cashier(), unknownCode())).status).toBe(404)
    // The 21st to 25th arrive at the same time (two cashier tabs, a script): all refused, and still ONE audit row.
    const burst = await Promise.all(Array.from({ length: 5 }, () => scan(cashier(), unknownCode())))
    expect(burst.map((r) => r.status)).toEqual([429, 429, 429, 429, 429])
    const locked = burst[0]
    expect(locked.status).toBe(429)
    expect(locked.body.error).toBe(LOCK_MESSAGE)
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(590)
    expect(await lockouts()).toBe(1)
    // Valid codes too (answering them would tell which codes exist), on both routes.
    expect((await scan(cashier(), stampCard.code)).status).toBe(429)
    expect((await spend(giftCard.code)).status).toBe(429)
    expect((await scan(cashier(), unknownCode())).status).toBe(429)
    // Found by phone (the card UUID): still works, so the cashier can keep stamping visits.
    const byPhone = await scan(cashier(), stampCard.id, 'phone')
    expect(byPhone.status, JSON.stringify(byPhone.body)).toBe(200)
    // Another user of the store is not affected.
    expect((await scan(admin(), stampCard.code)).status).toBe(200)
    expect((await scan(admin(), unknownCode())).status).toBe(404)
    // One audit row per lock, not one per attempt.
    expect(await lockouts()).toBe(1)
  })

  it('al terminar el bloqueo el cajero empieza de cero', async () => {
    for (let i = 0; i < 21; i++) await scan(cashier(), unknownCode())
    expect((await scan(cashier(), stampCard.code)).status).toBe(429)
    await redis.del(lockKey(store().cashierId)) // the 10 minutes passed
    expect((await scan(cashier(), stampCard.code)).status).toBe(200)
    for (let i = 0; i < 20; i++) expect((await scan(cashier(), unknownCode())).status).toBe(404)
  })

  it('cuenta en /operate igual que en /scan; un código válido no reinicia la cuenta', async () => {
    for (let i = 0; i < 10; i++) expect((await spend(unknownCode())).status).toBe(404)
    expect((await spend(giftCard.code)).status).toBe(200)
    for (let i = 0; i < 10; i++) expect((await scan(cashier(), unknownCode())).status).toBe(404)
    const r = await spend(unknownCode())
    expect(r.status).toBe(429)
    expect(r.body.error).toBe(LOCK_MESSAGE)
  })

  it('/redeem: cuenta los códigos que no existen y durante el bloqueo responde 429 también a un código real', async () => {
    const redeem = (c: string) => cashier().post('/api/admin/loyalty/redeem', { code: c, requestId: randomUUID() })
    expect((await redeem(unknownCode())).status).toBe(404)
    expect(await redis.zcard(countKey(store().cashierId))).toBe(1)
    for (let i = 0; i < 21; i++) await scan(cashier(), unknownCode())
    const r = await redeem(stampCard.code)
    expect(r.status).toBe(429)
    expect(r.body.error).toBe(LOCK_MESSAGE)
  })

  it('ventana de 10 minutos: los intentos más viejos ya no cuentan', async () => {
    const old = Date.now() - 11 * 60_000
    for (let i = 0; i < 20; i++) await redis.zadd(countKey(store().cashierId), old + i, `${old + i}:old${i}`)
    expect((await scan(cashier(), unknownCode())).status).toBe(404)
    expect(await redis.zcard(countKey(store().cashierId))).toBe(1)
  })
})
