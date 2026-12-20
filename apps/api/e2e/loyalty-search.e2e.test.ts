import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { Redis } from 'ioredis'
import { as, call, world, settleUsers } from './helpers'

// Live card search and the cashier's Cards tab (.kiro/specs/loyalty-search.md). Cards are inserted directly (names with
// accents, legacy phone formats, thousands of rows). Everything uses @loyalty-test.invalid emails and is deleted at the end.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const REDIS_URL = process.env.E2E_REDIS_URL ?? 'redis://localhost:6379'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const PASSWORD = 'E2e-Test-Pass1!'
const sql = postgres(DATABASE_URL, { max: 2 })
const redis = new Redis(REDIS_URL)
const platform = (id: string, body: unknown) => call('PUT', `/api/platform/tenants/${id}`, { headers: { 'x-platform-key': PLATFORM_KEY }, body })
const A = () => world().a
const B = () => world().b
const admin = () => as(A(), 'admin')
const cashier = () => as(A(), 'cashier')
const search = (who: ReturnType<typeof as>, q: string, extra = '') => who.get(`/api/admin/loyalty/cards/search?q=${encodeURIComponent(q)}${extra}`)

// Letters only (the search needs 3 letters), unique per run so other suites' cards never match.
const TAG = 'Qx' + Array.from({ length: 6 }, () => 'abcdefghjkmnpqrstuvwxyz'[Math.floor(Math.random() * 23)]).join('')
const digits8 = () => String(Math.floor(Math.random() * 1e8)).padStart(8, '0')
const PHONE = '55' + digits8()   // main customer's phone
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const programs: Record<string, string> = {}
const extraUsers: string[] = []
const cardIds: string[] = []

async function newCard(storeId: string, programId: string, name: string, phone: string | null, extra: { status?: string; balance?: number; usesLeft?: number | null } = {}) {
  const code = Array.from({ length: 8 }, () => CODE_ALPHABET[Math.floor(Math.random() * 32)]).join('')
  const [row] = await sql`insert into loyalty_cards (tenant_id, program_id, customer_name, customer_email, customer_phone, serial_number, member_code, auth_token, status, balance_cents, uses_left)
    values (${storeId}, ${programId}, ${name}, ${`${randomUUID().slice(0, 12)}@loyalty-test.invalid`}, ${phone}, ${randomUUID()}, ${code}, ${randomUUID().replace(/-/g, '')}, ${extra.status ?? 'active'}, ${extra.balance ?? 0}, ${extra.usesLeft ?? null})
    returning id`
  cardIds.push(row.id)
  return row.id as string
}

/** A fresh cashier (own rate-limit and search-guard counters). */
async function newCashier() {
  const email = `cashier-${randomUUID().slice(0, 8)}@${A().slug}.invalid`
  const roles: any[] = (await admin().get('/api/admin/roles')).body
  const created = await admin().post('/api/admin/users', { email, password: PASSWORD, roleId: roles.find((r) => r.name === 'cajero').id })
  expect(created.status, JSON.stringify(created.body)).toBe(201)
  extraUsers.push(created.body.id)
  await settleUsers({ email })
  const login = await call('POST', '/api/auth/login', { slug: A().slug, body: { email, password: PASSWORD } })
  expect(login.status).toBe(200)
  return { id: created.body.id as string, who: { get: (p: string) => call('GET', p, { slug: A().slug, token: login.body.accessToken }), post: (p: string, b: unknown = {}) => call('POST', p, { slug: A().slug, token: login.body.accessToken, body: b }) } as unknown as ReturnType<typeof as> }
}

let mainCard = ''
beforeAll(async () => {
  expect((await platform(A().id, { multiProgramEnabled: true, cardTypesEnabled: true })).status).toBe(200)
  const mk = async (key: string, body: Record<string, unknown>) => {
    const r = await admin().post('/api/admin/loyalty/programs', { name: `Búsqueda ${key}`, ...body })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    programs[key] = r.body.id
  }
  await mk('stamps', {})
  await mk('stampsOff', {})
  await mk('gift', { cardType: 'gift' })
  await mk('cashback', { cardType: 'cashback', typeConfig: { percentBp: 500, minPurchaseCents: 5000, maxOperationCents: 200000 } })
  await mk('coupon', { cardType: 'coupon', typeConfig: { description: '2x1', uses: 1, validity: { mode: 'none' }, maxCards: null } })
  await mk('discount', { cardType: 'discount', typeConfig: { percentBp: 1000, conditions: '', validity: { mode: 'none' }, enrollment: 'public' } })
  mainCard = await newCard(A().id, programs.stamps, `José Pérez ${TAG}`, PHONE)
})

afterAll(async () => {
  if (cardIds.length) await sql`delete from loyalty_cards where id in ${sql(cardIds)}`
  await sql`delete from loyalty_cards where customer_email like '%@loyalty-test.invalid' and tenant_id in ${sql([A().id, B().id])} and customer_name like ${'%' + TAG + '%'}`
  await sql`delete from audit_log where tenant_id = ${A().id} and event_type in ('loyalty_search_lockout')`
  for (const id of Object.values(programs)) await sql`delete from loyalty_programs where id = ${id}`
  for (const id of extraUsers) { await redis.del(`loyalty:search-seen:${A().id}:${id}`, `loyalty:search-lock:${A().id}:${id}`) }
  if (extraUsers.length) await sql`delete from users where id in ${sql(extraUsers)}`
  await platform(A().id, { multiProgramEnabled: false, cardTypesEnabled: false })
  redis.disconnect()
  await sql.end()
})

describe('búsqueda por nombre', () => {
  it('sin acentos ni mayúsculas, por cualquier palabra y en cualquier orden', async () => {
    for (const q of [`jose ${TAG}`, `JOSE ${TAG}`, `José ${TAG}`, `perez ${TAG}`, `PÉREZ`.toLowerCase() + ` ${TAG}`, `${TAG} perez`, `ose ${TAG}`]) {
      const r = await search(cashier(), q)
      expect(r.status, q).toBe(200)
      expect(r.body.items.map((i: any) => i.id), q).toEqual([mainCard])
    }
  })
  it('ñ = n, dos espacios guardados y escritos', async () => {
    const nino = await newCard(A().id, programs.stamps, `Niño  Muñoz ${TAG}`, null)
    for (const q of [`nino munoz ${TAG}`, `niño   muñoz ${TAG}`, `MUÑOZ ${TAG}`, `  nino ${TAG}  `]) {
      expect((await search(cashier(), q)).body.items.map((i: any) => i.id), q).toEqual([nino])
    }
  })
  it('mínimos y entradas malas: 400 con mensaje en español; comodines no listan todo', async () => {
    for (const q of ['ma', 'ma lu', '123', '%%%', '_ _ _', '   ', '12345678901', 'a'.repeat(61)]) {
      const r = await search(cashier(), q)
      expect(r.status, q).toBe(400)
      expect(typeof r.body.error).toBe('string')
    }
    expect((await call('GET', '/api/admin/loyalty/cards/search', { slug: A().slug, token: A().cashierToken })).status).toBe(400)
    // "%" inside a long enough word is literal: it matches nothing instead of everything.
    expect((await search(cashier(), `${TAG}%`)).body.items).toEqual([])
    expect((await search(cashier(), 'mar%')).body.items).toEqual([])
  })
  it('máximo 10 resultados, sin paginación', async () => {
    const word = TAG + 'Lote'
    for (let i = 0; i < 15; i++) await newCard(A().id, programs.stamps, `${word} Persona`, null)
    const r = await search(cashier(), word)
    expect(r.body.items).toHaveLength(10)
    expect(Object.keys(r.body)).toEqual(['items'])
  })
  it('sin nadie con ese nombre: lista vacía (200)', async () => {
    const r = await search(cashier(), 'zzzqqq nadie')
    expect(r.status).toBe(200)
    expect(r.body.items).toEqual([])
  })
})

describe('búsqueda por celular', () => {
  const spaced = (p: string) => `${p.slice(0, 2)} ${p.slice(2, 6)} ${p.slice(6)}`
  it('formatos: espacios, guiones, +52, +521, paréntesis, últimos 4 y últimos 7', async () => {
    const qs = [PHONE, spaced(PHONE), `${PHONE.slice(0, 2)}-${PHONE.slice(2, 6)}-${PHONE.slice(6)}`, `+52 ${spaced(PHONE)}`, `+521 ${spaced(PHONE)}`,
      `(${PHONE.slice(0, 2)}) ${PHONE.slice(2, 6)}-${PHONE.slice(6)}`, PHONE.slice(-4), PHONE.slice(-7)]
    for (const q of qs) {
      const r = await search(cashier(), q)
      expect(r.status, q).toBe(200)
      expect(r.body.items.map((i: any) => i.id), q).toContain(mainCard)
    }
  })
  it('un celular guardado en formato libre ("55 1234 5678", "+52 ...") también coincide', async () => {
    const p = '55' + digits8()
    const legacy = await newCard(A().id, programs.stamps, `Legado ${TAG}`, spaced(p))
    const intl = await newCard(A().id, programs.stamps, `Legado ${TAG}`, `+52 ${spaced(p)}`)
    const r = await search(cashier(), p)
    expect(r.body.items.map((i: any) => i.id).sort()).toEqual([legacy, intl].sort())
    expect((await search(cashier(), p.slice(-4))).body.items.map((i: any) => i.id)).toEqual(expect.arrayContaining([legacy, intl]))
  })
})

describe('otra tienda y datos mínimos', () => {
  it('la tienda B nunca aparece (mismo nombre y mismo celular) y viceversa', async () => {
    const prog = await as(B(), 'admin').post('/api/admin/loyalty/programs', { name: 'B búsqueda' })
    expect(prog.status, JSON.stringify(prog.body)).toBe(201)
    programs.b = prog.body.id
    const bId = await newCard(B().id, prog.body.id, `José Pérez ${TAG}`, PHONE)
    const fromA = await search(cashier(), `jose ${TAG}`)
    expect(fromA.body.items.map((i: any) => i.id)).toEqual([mainCard])
    expect((await search(cashier(), PHONE)).body.items.map((i: any) => i.id)).not.toContain(bId)
    const fromB = await search(as(B(), 'cashier'), `jose ${TAG}`)
    expect(fromB.body.items.map((i: any) => i.id)).toEqual([bId])
    await sql`delete from loyalty_cards where id = ${bId}`
  })
  it('la respuesta no trae correo, celular completo, fecha de nacimiento ni credenciales del pase', async () => {
    const r = await search(cashier(), `jose ${TAG}`)
    const item = r.body.items[0]
    expect(Object.keys(item).sort()).toEqual(['balanceCents', 'customerName', 'delivery', 'expiresAt', 'id', 'phoneLast4', 'points', 'program', 'status', 'usesLeft'])
    expect(item.phoneLast4).toBe(PHONE.slice(-4))
    const raw = JSON.stringify(r.body)
    const [row] = await sql`select customer_email, auth_token, serial_number, member_code from loyalty_cards where id = ${mainCard}`
    for (const secret of [PHONE, row.customer_email, row.auth_token, row.serial_number, row.member_code]) expect(raw).not.toContain(secret)
  })
  it('también al admin: este endpoint nunca devuelve correo ni celular completo', async () => {
    const raw = JSON.stringify((await search(admin(), `jose ${TAG}`)).body)
    expect(raw).not.toContain(PHONE)
    expect(raw).not.toContain('loyalty-test.invalid')
  })
  it('sin sesión: 401', async () => {
    expect((await call('GET', '/api/admin/loyalty/cards/search?q=jose', { slug: A().slug })).status).toBe(401)
  })
})

describe('saldo de regalo y cashback no se da por nombre a quien no es admin/gerente', () => {
  it('cajero: balanceCents null en regalo y cashback; admin: el saldo real; sellos sin cambio', async () => {
    const gift = await newCard(A().id, programs.gift, `Saldo regalo ${TAG}`, null, { balance: 7500 })
    const cb = await newCard(A().id, programs.cashback, `Saldo cashback ${TAG}`, null, { balance: 1234 })
    for (const [q, id, real] of [[`saldo regalo ${TAG}`, gift, 7500], [`saldo cashback ${TAG}`, cb, 1234]] as const) {
      const asCashier = (await search(cashier(), q)).body.items[0]
      expect(asCashier.id).toBe(id)
      expect(asCashier.balanceCents).toBeNull()
      expect(JSON.stringify(asCashier)).not.toMatch(new RegExp(String(real)))
      expect((await search(admin(), q)).body.items[0].balanceCents).toBe(real)
    }
    expect((await search(cashier(), `jose ${TAG}`)).body.items[0].balanceCents).toBe(0)
  })
})

describe('el permiso se revisa antes del límite de 60 por minuto', () => {
  it('un usuario sin loyalty.scan recibe 403 en cada intento (nunca 429) y no gasta presupuesto', async () => {
    const email = `almacen-${randomUUID().slice(0, 8)}@${A().slug}.invalid`
    const roles: any[] = (await admin().get('/api/admin/roles')).body
    const created = await admin().post('/api/admin/users', { email, password: PASSWORD, roleId: roles.find((r) => r.name === 'almacenista').id })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    extraUsers.push(created.body.id)
  await settleUsers({ email })
    const login = await call('POST', '/api/auth/login', { slug: A().slug, body: { email, password: PASSWORD } })
    const token = login.body.accessToken
    const statuses = new Set<number>()
    for (let i = 0; i < 70; i++) statuses.add((await call('GET', '/api/admin/loyalty/cards/search?q=zzzqqq', { slug: A().slug, token })).status)
    expect([...statuses]).toEqual([403])
  }, 60_000)
})

describe('estados: bloqueadas, anuladas, programa inactivo', () => {
  let blocked = '', voided = '', inactiveProgramCard = '', couponUsed = ''
  beforeAll(async () => {
    blocked = await newCard(A().id, programs.stamps, `Bloqueada ${TAG}`, null, { status: 'blocked' })
    voided = await newCard(A().id, programs.stamps, `Anulada ${TAG}`, null, { status: 'voided' })
    inactiveProgramCard = await newCard(A().id, programs.stampsOff, `Inactivo ${TAG}`, null)
    await sql`update loyalty_programs set active = false where id = ${programs.stampsOff}`
    couponUsed = await newCard(A().id, programs.coupon, `Cupon ${TAG}`, null, { usesLeft: 0 })
  })
  it('escáner y POS (sin inactive=1): bloqueadas y anuladas no aparecen', async () => {
    expect((await search(cashier(), `bloqueada ${TAG}`)).body.items).toEqual([])
    expect((await search(cashier(), `anulada ${TAG}`)).body.items).toEqual([])
  })
  it('pestaña Tarjetas (inactive=1): aparecen con estado y motivo para no entregar', async () => {
    const b = (await search(cashier(), `bloqueada ${TAG}`, '&inactive=1')).body.items[0]
    expect(b).toMatchObject({ id: blocked, status: 'blocked', delivery: 'Bloqueada' })
    const v = (await search(cashier(), `anulada ${TAG}`, '&inactive=1')).body.items[0]
    expect(v).toMatchObject({ id: voided, status: 'voided', delivery: 'Anulada' })
    expect((await search(cashier(), `cupon ${TAG}`, '&inactive=1')).body.items[0]).toMatchObject({ id: couponUsed, delivery: 'Cupón usado' })
  })
  it('programa inactivo: la tarjeta aparece y trae program.active = false', async () => {
    const r = (await search(cashier(), `inactivo ${TAG}`)).body.items[0]
    expect(r).toMatchObject({ id: inactiveProgramCard, program: { active: false, cardType: 'stamps' } })
  })
  it('y sellar una tarjeta de programa inactivo sigue rechazado por el servidor (409)', async () => {
    const s = await cashier().post('/api/admin/loyalty/scan', { cardId: inactiveProgramCard, via: 'phone' })
    expect(s.status).toBe(409)
  })
})

describe('buscar no canjea ni gasta; el POS liga la tarjeta encontrada por nombre', () => {
  it('canjear o gastar solo con el código del QR: un cardId (resultado de búsqueda) no sirve', async () => {
    const gift = await newCard(A().id, programs.gift, `Regalo ${TAG}`, null, { balance: 5000 })
    const found = (await search(cashier(), `regalo ${TAG}`)).body.items[0]
    expect(found.id).toBe(gift)
    const spend = await cashier().post('/api/admin/loyalty/operate', { code: found.id, requestId: randomUUID(), op: 'spend', amount: 10 })
    expect(spend.status).toBeGreaterThanOrEqual(400)
    expect((await sql`select balance_cents from loyalty_cards where id = ${gift}`)[0].balance_cents).toBe(5000)
    const redeem = await cashier().post('/api/admin/loyalty/redeem', { code: found.id, requestId: randomUUID() })
    expect(redeem.status).toBeGreaterThanOrEqual(400)
  })
  it('POS: la tarjeta que se encontró por nombre se agrega (recibo firmado, modo celular)', async () => {
    const found = (await search(cashier(), `jose ${TAG}`)).body.items[0]
    const r = await cashier().post('/api/admin/pos/loyalty/scan', { cardId: found.id, via: 'phone' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body).toMatchObject({ via: 'phone', canRedeem: false, card: { id: mainCard } })
    expect(typeof r.body.token).toBe('string')
  })
})

describe('límites contra el barrido de clientes', () => {
  it('60 búsquedas por minuto por usuario: la 61 recibe 429; otro usuario de la misma tienda no se ve afectado', async () => {
    const u = await newCashier()
    const other = await newCashier()
    let last: any
    for (let i = 0; i < 60; i++) { last = await search(u.who, 'zzzqqq'); expect(last.status).toBe(200) }
    last = await search(u.who, 'zzzqqq')
    expect(last.status).toBe(429)
    expect(JSON.stringify(last.body)).toMatch(/Demasiadas solicitudes/)
    expect((await search(other.who, 'zzzqqq')).status).toBe(200)
    // The limit is per user: the admin of the same store is not counted with them.
    expect((await search(admin(), 'zzzqqq')).status).toBe(200)
  }, 60_000)

  it('más de 300 tarjetas distintas en 10 min: 429 y una sola fila de auditoría; QR, gerente y repetir la misma búsqueda no cuentan', async () => {
    // 32 groups of 10 cards: word "<tag>lote<xx>" is unique per group, each search returns 10 different cards.
    const group = (g: number) => `${TAG}g${String.fromCharCode(97 + Math.floor(g / 26))}${String.fromCharCode(97 + (g % 26))}`
    await sql`insert into loyalty_cards (tenant_id, program_id, customer_name, customer_email, serial_number, member_code, auth_token)
      select ${A().id}, ${programs.stamps}, ${TAG + 'g'} || chr(97 + (g / 26)) || chr(97 + (g % 26)) || ' Persona', gen_random_uuid()::text || '@loyalty-test.invalid',
             gen_random_uuid()::text, upper(substr(md5(random()::text || g::text || n::text), 1, 8)), md5(random()::text)
      from generate_series(0, 31) g, generate_series(1, 10) n`
    const u = await newCashier()
    const readers = await newCashier()
    // 30 groups = exactly 300 distinct cards: allowed.
    for (let g = 0; g < 30; g++) {
      const r = await search(u.who, group(g))
      expect(r.status, `grupo ${g}`).toBe(200)
      expect(r.body.items).toHaveLength(10)
    }
    // Same search again: already counted, still fine (60/min not reached: 31 requests so far).
    expect((await search(u.who, group(0))).status).toBe(200)
    // Card 301 crosses the limit: the results are NOT sent.
    const over = await search(u.who, group(30))
    expect(over.status).toBe(429)
    expect(over.body.error).toMatch(/Hiciste muchas búsquedas seguidas/)
    expect(over.body.items).toBeUndefined()
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(500)
    // Locked: everything is refused for this user, valid or not.
    expect((await search(u.who, group(31))).status).toBe(429)
    expect((await search(u.who, 'zzzqqq')).status).toBe(429)
    expect((await sql`select count(*)::int n from audit_log where tenant_id = ${A().id} and event_type = 'loyalty_search_lockout' and user_id = ${u.id}`)[0].n).toBe(1)
    const audit = (await sql`select payload from audit_log where event_type = 'loyalty_search_lockout' and user_id = ${u.id}`)[0].payload
    expect(JSON.stringify(audit)).not.toContain(TAG) // the text searched is not stored
    // The QR path of the same cashier is not blocked by this lock.
    const qr = await sql`select member_code from loyalty_cards where id = ${mainCard}`
    expect((await u.who.post('/api/admin/loyalty/scan', { cardId: qr[0].member_code, via: 'qr' })).status).toBe(200)
    // Manager/admin are exempt (they see the whole list anyway); other cashiers are not affected.
    for (let g = 0; g < 31; g++) expect((await search(admin(), group(g))).status).toBe(200)
    expect((await search(readers.who, group(0))).status).toBe(200)
    await sql`delete from loyalty_cards where customer_name like ${TAG + 'g%'}`
  }, 120_000)

  it('el bloqueo expira solo (se simula quitando la llave) y el cajero vuelve a buscar', async () => {
    const u = await newCashier()
    await redis.set(`loyalty:search-lock:${A().id}:${u.id}`, '1', 'PX', 60_000)
    expect((await search(u.who, `jose ${TAG}`)).status).toBe(429)
    await redis.del(`loyalty:search-lock:${A().id}:${u.id}`)
    expect((await search(u.who, `jose ${TAG}`)).status).toBe(200)
  })
})

describe('el cajero no puede gestionar (403 en el servidor)', () => {
  it('cada ruta de gestión de lealtad responde 403 con token de cajero y no cambia nada', async () => {
    const p = programs.stamps
    const gift = await newCard(A().id, programs.gift, `Gestion ${TAG}`, null, { balance: 5000 })
    const id = mainCard
    const before = await sql`select status, points, balance_cents from loyalty_cards where id in ${sql([id, gift])} order by id`
    const calls: [string, string, unknown?][] = [
      ['GET', '/api/admin/loyalty/cards'],
      ['GET', `/api/admin/loyalty/cards/${id}`],
      ['POST', `/api/admin/loyalty/cards/${id}/void`, {}],
      ['POST', `/api/admin/loyalty/cards/${id}/block`, {}],
      ['POST', `/api/admin/loyalty/cards/${id}/unblock`, {}],
      ['DELETE', `/api/admin/loyalty/cards/${id}`],
      ['POST', `/api/admin/loyalty/cards/${id}/adjust`, { points: 5, reason: 'x' }],
      ['POST', `/api/admin/loyalty/cards/${gift}/topup`, { requestId: randomUUID(), amount: 100 }],
      ['POST', `/api/admin/loyalty/cards/${gift}/balance-adjust`, { requestId: randomUUID(), amount: 100, reason: 'x' }],
      ['POST', `/api/admin/loyalty/movements/${randomUUID()}/reverse`, { requestId: randomUUID() }],
      ['POST', '/api/admin/loyalty/gift-cards', { programId: programs.gift, requestId: randomUUID(), amount: 100, customerName: 'X' }],
      ['POST', '/api/admin/loyalty/discount-cards', { programId: programs.discount, requestId: randomUUID(), customerName: 'X' }],
      ['GET', '/api/admin/loyalty/programs'],
      ['POST', '/api/admin/loyalty/programs', { name: 'X' }],
      ['PUT', `/api/admin/loyalty/programs/${p}`, { name: 'X' }],
      ['GET', '/api/admin/loyalty/program'],
      ['GET', `/api/admin/loyalty/programs/${p}/notice-stats`],
      ['GET', `/api/admin/loyalty/programs/${p}/expiry`],
      ['POST', `/api/admin/loyalty/programs/${programs.gift}/expiry`, {}],
      ['GET', '/api/admin/loyalty/campaigns'],
      ['POST', '/api/admin/loyalty/campaigns', { name: 'x' }],
    ]
    for (const [method, path, body] of calls) {
      const r = await call(method, path, { slug: A().slug, token: A().cashierToken, body })
      expect(r.status, `${method} ${path}`).toBe(403)
    }
    const after = await sql`select status, points, balance_cents from loyalty_cards where id in ${sql([id, gift])} order by id`
    expect(after).toEqual(before)
  })
})

describe('Entregar tarjeta', () => {
  const handoff = (who: ReturnType<typeof as>, id: string) => who.post(`/api/admin/loyalty/cards/${id}/handoff`, {})
  it('cajero: sellos, cupón disponible y descuento vigente sí (con auditoría del usuario)', async () => {
    const coupon = await newCard(A().id, programs.coupon, `Ok cupon ${TAG}`, null, { usesLeft: 1 })
    const discount = await newCard(A().id, programs.discount, `Ok desc ${TAG}`, null)
    for (const id of [mainCard, coupon, discount]) {
      const r = await handoff(cashier(), id)
      expect(r.status, JSON.stringify(r.body)).toBe(201)
      expect(r.body.url).toContain('/loyalty/recover/')
    }
    const rows = await sql`select user_id from audit_log where tenant_id = ${A().id} and event_type = 'loyalty_card_handoff' and entity_id = ${coupon}`
    expect(rows.map((x) => x.user_id)).toEqual([A().cashierId])
  })
  it('cajero: regalo y cashback no (403, sin enlace); admin sí', async () => {
    const gift = await newCard(A().id, programs.gift, `No regalo ${TAG}`, null, { balance: 1000 })
    const cashback = await newCard(A().id, programs.cashback, `No cashback ${TAG}`, null, { balance: 1000 })
    for (const id of [gift, cashback]) {
      const r = await handoff(cashier(), id)
      expect(r.status).toBe(403)
      expect(r.body.error).toBe('Solo un administrador o gerente puede entregar esta tarjeta.')
      expect((await sql`select count(*)::int n from loyalty_recovery_tokens where card_id = ${id}`)[0].n).toBe(0)
      expect((await handoff(admin(), id)).status).toBe(201)
    }
  })
  it('cajero: respeta cardDeliveryProblem (cupón usado, descuento vencido, bloqueada, anulada) y otra tienda es 404', async () => {
    const used = await newCard(A().id, programs.coupon, `Usado ${TAG}`, null, { usesLeft: 0 })
    const expired = await newCard(A().id, programs.discount, `Vencido ${TAG}`, null)
    await sql`update loyalty_cards set expires_at = now() - interval '2 days' where id = ${expired}`
    const blocked = await newCard(A().id, programs.stamps, `Blq ${TAG}`, null, { status: 'blocked' })
    const voided = await newCard(A().id, programs.stamps, `Anu ${TAG}`, null, { status: 'voided' })
    expect((await handoff(cashier(), used)).body.error).toMatch(/Este cupón ya se usó/)
    expect((await handoff(cashier(), expired)).body.error).toMatch(/descuento venció/)
    expect((await handoff(cashier(), blocked)).body.error).toMatch(/bloqueado/)
    expect((await handoff(cashier(), voided)).body.error).toMatch(/anulada/)
    for (const id of [used, expired, blocked, voided]) expect((await handoff(cashier(), id)).status).toBe(409)
    expect((await handoff(as(B(), 'cashier'), mainCard)).status).toBe(404)
    expect((await handoff(cashier(), 'no-es-uuid')).status).toBe(404)
  })
  it('cajero: puede consultar el estado del enlace que generó (la pantalla lo consulta cada pocos segundos)', async () => {
    const h = await handoff(cashier(), mainCard)
    const st = await cashier().get(`/api/admin/loyalty/cards/${mainCard}/handoff/${h.body.handoffId}`)
    expect(st.status).toBe(200)
    expect(st.body).toEqual({ status: 'pending' })
    expect((await as(B(), 'cashier').get(`/api/admin/loyalty/cards/${mainCard}/handoff/${h.body.handoffId}`)).status).toBe(404)
  })
})

describe('endpoint viejo (despliegue gradual)', () => {
  it('by-phone sigue respondiendo igual: 10 dígitos exactos, solo activas', async () => {
    const r = await cashier().get(`/api/admin/loyalty/cards/by-phone?phone=${PHONE}`)
    expect(r.status).toBe(200)
    expect(r.body.items.map((i: any) => i.id)).toContain(mainCard)
    expect((await cashier().get('/api/admin/loyalty/cards/by-phone?phone=3005')).status).toBe(400)
  })
})

describe('lista del admin (GET /cards?search=)', () => {
  it('encuentra por nombre sin acentos, por celular con formato y por correo, como antes', async () => {
    const byName = await admin().get(`/api/admin/loyalty/cards?search=${encodeURIComponent('jose ' + TAG)}`)
    expect(byName.body.items.map((i: any) => i.id)).toContain(mainCard)
    const byPhone = await admin().get(`/api/admin/loyalty/cards?search=${encodeURIComponent('+52 ' + PHONE)}`)
    expect(byPhone.body.items.map((i: any) => i.id)).toContain(mainCard)
    const email = (await sql`select customer_email from loyalty_cards where id = ${mainCard}`)[0].customer_email as string
    expect((await admin().get(`/api/admin/loyalty/cards?search=${encodeURIComponent(email)}`)).body.items.map((i: any) => i.id)).toContain(mainCard)
    // short text keeps working as before (substring), no minimum for the admin
    expect((await admin().get(`/api/admin/loyalty/cards?search=${encodeURIComponent(TAG.slice(0, 4))}`)).status).toBe(200)
  })
})
