import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { API_URL } from './client'
import { as, fakeCustomer, publicOf, world } from './helpers'

// Apple Wallet web service: device registration. A device that registers again with a NEW push token (pass removed
// and added again) must keep the new token; with the old one Apple accepts our pushes but the pass never updates.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const sql = postgres(DATABASE_URL, { max: 1 })
afterAll(async () => { await sql.end() })

const PASS_TYPE = 'pass.e2e.test'
let serial = ''
let authToken = ''
let cardId = ''

const register = (device: string, pushToken: string, token = authToken) =>
  fetch(`${API_URL}/api/wallet/apple/v1/devices/${device}/registrations/${PASS_TYPE}/${serial}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `ApplePass ${token}` }, body: JSON.stringify({ pushToken }),
  })
const tokensOf = async () => (await sql`select device_library_id, push_token from apple_pass_registrations where card_id = ${cardId} order by device_library_id`)
  .map((r) => `${r.device_library_id}=${r.push_token}`)

beforeAll(async () => {
  const { a } = world()
  const programs = await as(a).get('/api/admin/loyalty/programs')
  let programId = programs.body?.[0]?.id
  if (!programId) {
    const p = await as(a).post('/api/admin/loyalty/programs', { name: 'Wallet E2E', pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1, rewardThreshold: 5, rewardDescription: 'Café' })
    programId = p.body.id
  }
  const e = await publicOf(a).post('/api/public/loyalty/enroll', { ...fakeCustomer('wallet-ws'), programId })
  expect([200, 201]).toContain(e.status)
  cardId = e.body.cardId
  const [row] = await sql`select serial_number, auth_token from loyalty_cards where id = ${cardId}`
  serial = row.serial_number
  authToken = row.auth_token
})

describe('servicio web de Apple: registro de dispositivos', () => {
  it('registra un dispositivo nuevo (201) y un registro repetido con la misma clave responde 200 sin duplicar', async () => {
    expect((await register('dev-1', 'tok-A')).status).toBe(201)
    expect((await register('dev-1', 'tok-A')).status).toBe(200)
    expect(await tokensOf()).toEqual(['dev-1=tok-A'])
  })

  it('si el mismo dispositivo vuelve a registrarse con otra clave, guarda la clave nueva', async () => {
    expect((await register('dev-1', 'tok-B')).status).toBe(200)
    expect(await tokensOf()).toEqual(['dev-1=tok-B'])
  })

  it('otro dispositivo de la misma tarjeta tiene su propio registro', async () => {
    expect((await register('dev-2', 'tok-C')).status).toBe(201)
    expect(await tokensOf()).toEqual(['dev-1=tok-B', 'dev-2=tok-C'])
  })

  it('con el token del pase equivocado responde 401 y no cambia nada', async () => {
    expect((await register('dev-1', 'tok-X', 'token-incorrecto-1234567890')).status).toBe(401)
    expect(await tokensOf()).toEqual(['dev-1=tok-B', 'dev-2=tok-C'])
  })

  it('la baja borra solo ese dispositivo', async () => {
    const r = await fetch(`${API_URL}/api/wallet/apple/v1/devices/dev-2/registrations/${PASS_TYPE}/${serial}`, {
      method: 'DELETE', headers: { authorization: `ApplePass ${authToken}` },
    })
    expect(r.status).toBe(200)
    expect(await tokensOf()).toEqual(['dev-1=tok-B'])
  })
})
