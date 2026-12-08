import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import {
  CARD_TYPES_ADDON_REQUIRED, MULTI_PROGRAM_REQUIRED, CARD_TYPES_ADDON_REMOVED, CARD_TYPES_ADDON_REACTIVATE, CASHBACK_SPEND_ONLY,
} from '@storehub/schemas'
import { as, call, fakeCustomer, publicOf, world } from './helpers'

// D14 (owner decision 2026-12-07): gift, cashback, coupon and discount are ONE add-on per store (`loyaltyCardTypes`),
// turned on in /platform. Two add-ons on top of loyalty:
//   neither: one stamps program | multi only: several stamps | types only: one of each type | both: any number of any.
// Removed from a store that already has those programs: customers keep spending balance and using valid coupons and
// discounts; nothing new (programs, sales, reloads, enrollments, cashback).

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const sql = postgres(DATABASE_URL, { max: 2 })
const platform = (id: string, body: unknown) => call('PUT', `/api/platform/tenants/${id}`, { headers: { 'x-platform-key': PLATFORM_KEY }, body })
const store = () => world().b
const admin = () => as(store(), 'admin')
const cashier = () => as(store(), 'cashier')
const created: string[] = []
const createProgram = async (body: Record<string, unknown>) => {
  const r = await admin().post('/api/admin/loyalty/programs', body)
  if (r.status === 201) created.push(r.body.id)
  return r
}
const gift = (name = 'Regalo addon') => createProgram({ name, cardType: 'gift' })
const stamps = (name = 'Sellos addon') => createProgram({ name })
const code = async (cardId: string) => (await sql`select member_code from loyalty_cards where id = ${cardId}`)[0].member_code as string
const op = (c: string, body: Record<string, unknown>) => cashier().post('/api/admin/loyalty/operate', { code: c, requestId: randomUUID(), ...body })

async function setAddons(multi: boolean, types: boolean) {
  expect((await platform(store().id, { loyaltyEnabled: true, multiProgramEnabled: multi, cardTypesEnabled: types })).status).toBe(200)
}
async function dropPrograms() {
  for (const id of created.splice(0)) await sql`delete from loyalty_programs where id = ${id}`
}

beforeAll(async () => {
  // Start from a store with no programs (its own programs only; tenant b is not used by the other typed suites).
  await sql`delete from loyalty_programs where tenant_id = ${store().id}`
})
afterAll(async () => {
  await dropPrograms()
  await setAddons(false, false)
  await sql.end()
})

describe('D14. sin el add-on de tipos', () => {
  it('solo sellos: el servidor rechaza crear los otros tipos (también por el endpoint antiguo) y un segundo de sellos', async () => {
    await setAddons(false, false)
    for (const body of [
      { name: 'R', cardType: 'gift' }, { name: 'C', cardType: 'cashback', typeConfig: { percentBp: 500 } },
      { name: 'Cu', cardType: 'coupon', typeConfig: { description: 'Postre' } }, { name: 'D', cardType: 'discount', typeConfig: { percentBp: 1000 } },
    ]) {
      const r = await createProgram(body)
      expect(r.status, JSON.stringify(r.body)).toBe(409)
      expect(r.body.error).toBe(CARD_TYPES_ADDON_REQUIRED)
    }
    // The legacy single-program upsert creates the first program: it may not create another type either.
    const legacy = await admin().put('/api/admin/loyalty/program', { name: 'Legado', cardType: 'gift' })
    expect(legacy.status, JSON.stringify(legacy.body)).toBe(409)
    expect(legacy.body.error).toBe(CARD_TYPES_ADDON_REQUIRED)
    expect((await stamps()).status).toBe(201)
    const second = await stamps('Sellos 2')
    expect(second.status).toBe(409)
    expect(second.body.error).toBe(MULTI_PROGRAM_REQUIRED)
    await dropPrograms()
  })

  it('apagar lealtad apaga también el add-on de tipos', async () => {
    await setAddons(true, true)
    const r = await platform(store().id, { loyaltyEnabled: false })
    expect(r.body.config.modules).toMatchObject({ loyalty: false, loyaltyMultiProgram: false, loyaltyCardTypes: false })
    await setAddons(false, false)
    expect((await call('GET', '/api/public/info', { slug: store().slug })).body.config.modules.loyaltyCardTypes).toBe(false)
  })
})

describe('D14. con el add-on de tipos', () => {
  it('uno de cada tipo sin múltiples programas; un segundo del mismo tipo necesita múltiples programas', async () => {
    await setAddons(false, true)
    expect((await stamps()).status).toBe(201)
    expect((await gift()).status).toBe(201)
    expect((await createProgram({ name: 'Cashback addon', cardType: 'cashback', typeConfig: { percentBp: 500 } })).status).toBe(201)
    expect((await createProgram({ name: 'Cupón addon', cardType: 'coupon', typeConfig: { description: 'Postre' } })).status).toBe(201)
    expect((await createProgram({ name: 'Descuento addon', cardType: 'discount', typeConfig: { percentBp: 1000 } })).status).toBe(201)
    for (const r of [await gift('Regalo 2'), await stamps('Sellos 2')]) {
      expect(r.status).toBe(409)
      expect(r.body.error).toBe(MULTI_PROGRAM_REQUIRED)
    }
    await setAddons(true, true)
    expect((await gift('Regalo 2')).status).toBe(201)
    expect((await stamps('Sellos 2')).status).toBe(201)
    await dropPrograms()
  })
})

describe('D14. add-on retirado después de tener saldo', () => {
  it('se usa el saldo, los cupones y los descuentos vigentes; nada nuevo entra', async () => {
    await setAddons(false, true)
    const giftId = (await gift()).body.id
    const cbId = (await createProgram({ name: 'Cashback addon', cardType: 'cashback', typeConfig: { percentBp: 1000 } })).body.id
    const cpId = (await createProgram({ name: 'Cupón addon', cardType: 'coupon', typeConfig: { description: 'Postre', uses: 3 } })).body.id
    const dsId = (await createProgram({ name: 'Descuento addon', cardType: 'discount', typeConfig: { percentBp: 1000 } })).body.id
    const sale = await admin().post('/api/admin/loyalty/gift-cards', { programId: giftId, requestId: randomUUID(), amount: 100, customerName: 'Cliente addon' })
    expect(sale.status, JSON.stringify(sale.body)).toBe(201)
    const g = { id: sale.body.card.id as string, code: await code(sale.body.card.id) }
    const enroll = async (programId: string) => {
      const r = await publicOf(store()).post('/api/public/loyalty/enroll', { ...fakeCustomer('addon'), programId })
      expect(r.status, JSON.stringify(r.body)).toBe(201)
      return { id: r.body.cardId as string, code: await code(r.body.cardId) }
    }
    const cb = await enroll(cbId), cp = await enroll(cpId), ds = await enroll(dsId)
    expect((await op(cb.code, { op: 'purchase', amount: 200 })).body.operation.earnedCents).toBe(2000)
    const [spend0] = await sql`select id from loyalty_transactions where card_id = ${cb.id} and type = 'cashback'`

    await setAddons(false, false) // removed

    // The customer keeps what they have.
    const scan = await cashier().post('/api/admin/loyalty/scan', { cardId: g.code })
    expect(scan.status).toBe(200)
    expect(scan.body).toMatchObject({ cardType: 'gift', spendOnly: true })
    expect((await op(g.code, { op: 'spend', amount: 30 })).status).toBe(200)
    const used = await op(cb.code, { op: 'purchase', amount: 100, useBalance: 10 })
    expect(used.status, JSON.stringify(used.body)).toBe(200)
    expect(used.body.operation).toMatchObject({ usedCents: 1000, earnedCents: 0, toPayCents: 9000 })
    expect((await op(cp.code, { op: 'coupon' })).status).toBe(200)
    expect((await op(ds.code, { op: 'discount', amount: 100 })).status).toBe(200)
    // The administrator can still correct and reverse.
    expect((await admin().post(`/api/admin/loyalty/movements/${spend0.id}/reverse`, { note: 'error' })).status).toBe(200)
    expect((await admin().post(`/api/admin/loyalty/cards/${g.id}/balance-adjust`, { amount: -5, note: 'corrección' })).status).toBe(200)

    // Nothing new comes in.
    const noCashback = await op(cb.code, { op: 'purchase', amount: 100 })
    expect(noCashback.status).toBe(409)
    expect(noCashback.body.error).toBe(CASHBACK_SPEND_ONLY)
    expect((await admin().post(`/api/admin/loyalty/cards/${g.id}/topup`, { requestId: randomUUID(), amount: 10 })).body.error).toBe(CARD_TYPES_ADDON_REMOVED)
    expect((await admin().post('/api/admin/loyalty/gift-cards', { programId: giftId, requestId: randomUUID(), amount: 10, customerName: 'X' })).body.error).toBe(CARD_TYPES_ADDON_REMOVED)
    expect((await admin().post('/api/admin/loyalty/discount-cards', { programId: dsId, requestId: randomUUID(), customerName: 'X' })).body.error).toBe(CARD_TYPES_ADDON_REMOVED)
    for (const programId of [cbId, cpId, dsId]) {
      expect((await publicOf(store()).post('/api/public/loyalty/enroll', { ...fakeCustomer('addon2'), programId })).status).toBe(404)
      expect((await publicOf(store()).get(`/api/public/loyalty/enroll?program=${programId}`)).status).toBe(404)
    }
    const listed = (await publicOf(store()).get('/api/public/loyalty/programs')).body.programs.map((p: any) => p.id)
    for (const id of [cbId, cpId, dsId]) expect(listed).not.toContain(id)
    expect((await gift('Regalo 3')).body.error).toBe(CARD_TYPES_ADDON_REQUIRED)
    // A lost pass can still be recovered (the request is accepted, as for any program that exists).
    expect((await publicOf(store()).post('/api/public/loyalty/recover', { email: 'nadie@loyalty-test.invalid', programId: cbId })).status).toBe(200)

    // Editing and deactivating work; turning it back on does not.
    const prog = (await sql`select * from loyalty_programs where id = ${giftId}`)[0]
    const body = { name: prog.name, active: false, notifications: {} }
    expect((await admin().put(`/api/admin/loyalty/programs/${giftId}`, body)).status).toBe(200)
    const back = await admin().put(`/api/admin/loyalty/programs/${giftId}`, { ...body, active: true })
    expect(back.status).toBe(409)
    expect(back.body.error).toBe(CARD_TYPES_ADDON_REACTIVATE)

    // Turned on again: everything is back (sales, reloads, cashback, enrollments).
    await setAddons(false, true)
    expect((await admin().put(`/api/admin/loyalty/programs/${giftId}`, { ...body, active: true })).status).toBe(200)
    expect((await admin().post(`/api/admin/loyalty/cards/${g.id}/topup`, { requestId: randomUUID(), amount: 10 })).status).toBe(200)
    expect((await op(cb.code, { op: 'purchase', amount: 100 })).body.operation.earnedCents).toBe(1000)
    expect((await publicOf(store()).post('/api/public/loyalty/enroll', { ...fakeCustomer('addon3'), programId: cbId })).status).toBe(201)
    await dropPrograms()
  })
})
