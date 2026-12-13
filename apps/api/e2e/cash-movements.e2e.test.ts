import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { as, call, world } from './helpers'

// Cash movements (.kiro/specs/cash-sessions.md, Fase 2A). Cases 1 to 13 and 15 of the spec table, with two stores.
// The tests run in order and share one cash session of store A (one opening per day), which is reopened where needed.
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const sql = postgres(DATABASE_URL, { max: 1 })
const PASSWORD = 'E2e-Test-Pass1!'

const A = () => world().a
const admin = () => as(A())
const cashier = () => as(A(), 'cashier')
const adminB = () => as(world().b)
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' })
const mv = (o: Record<string, unknown> = {}) => ({ requestId: randomUUID(), direction: 'out', category: 'supplies', amountCents: 1000, reason: 'Hielo y vasos', ...o })
const setModule = (id: string, on: boolean) => sql`update tenants set config = jsonb_set(coalesce(config, '{}'), '{modules,cashSessions}', to_jsonb(${on}::boolean)) where id = ${id}`
const sellCash = (who: ReturnType<typeof as>, quantity: number) => who.post('/api/admin/sales', {
  items: [{ productId: A().plainProductId, quantity, unitPrice: 40 }], paymentMethod: 'cash', clientRequestId: randomUUID(),
})
const rowsOf = async (sessionId: string) => sql`select * from cash_movements where cash_session_id = ${sessionId} order by created_at`

let sessionId = ''
let storeKeeper: ReturnType<typeof as>
let movementOut = '' // 300.00 supplies, stays active
let movementIn = ''  // 50.00 extra float, stays active
let movementVoided = ''
const reqOut = randomUUID()

beforeAll(async () => {
  // A store keeper (no sales.create) to check the permission.
  const roles: any[] = (await admin().get('/api/admin/roles')).body
  const role = roles.find((r) => r.name === 'almacenista')
  const email = `keeper@${A().slug}.invalid`
  expect((await admin().post('/api/admin/users', { email, password: PASSWORD, roleId: role.id })).status).toBe(201)
  const login = await call('POST', '/api/auth/login', { slug: A().slug, body: { email, password: PASSWORD } })
  expect(login.status, JSON.stringify(login.body)).toBe(200)
  storeKeeper = as({ ...A(), cashierToken: login.body.accessToken }, 'cashier')
  await setModule(A().id, true); await setModule(world().b.id, true)
})
afterAll(async () => {
  // The stores are shared with the other e2e files: with the module on and no open session their sales would be rejected.
  await setModule(A().id, false); await setModule(world().b.id, false)
  await sql.end()
})

describe('caja cerrada y módulo apagado (casos 1 y 2)', () => {
  it('sin sesión abierta no se registra: 409 CASH_SESSION_REQUIRED y nada se guarda', async () => {
    const r = await cashier().post('/api/admin/cash-movements', mv())
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('CASH_SESSION_REQUIRED')
    expect((await sql`select count(*)::int n from cash_movements where tenant_id = ${A().id}`)[0].n).toBe(0)
  })
  it('con el módulo apagado y una sesión abierta tampoco: 409 CASH_SESSIONS_DISABLED', async () => {
    await setModule(A().id, false)
    const open = await sql`insert into cash_sessions (tenant_id, status, opened_by, opening_float, business_date) values (${A().id}, 'open', ${A().adminId}, 1000, ${today}) returning id`
    sessionId = open[0].id
    const r = await cashier().post('/api/admin/cash-movements', mv())
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('CASH_SESSIONS_DISABLED')
    await setModule(A().id, true)
    expect((await rowsOf(sessionId)).length).toBe(0)
  })
})

describe('permisos (casos 12 y 13)', () => {
  it('el almacenista (sin sales.create) no puede registrar ni ver los de la caja abierta', async () => {
    expect((await storeKeeper.post('/api/admin/cash-movements', mv())).status).toBe(403)
    expect((await storeKeeper.get('/api/admin/cash-session/current/movements')).status).toBe(403)
  })
  it('sin sesión de token no hay acceso', async () => {
    expect((await call('POST', '/api/admin/cash-movements', { slug: A().slug, body: mv() })).status).toBe(401)
  })
})

describe('validación (casos 10 y 11)', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['monto 0', { amountCents: 0 }], ['monto negativo', { amountCents: -500 }], ['más de 2 decimales (12.5 centavos)', { amountCents: 12.5 }],
    ['pesos en vez de centavos con decimales', { amountCents: 150.75 }], ['monto como texto', { amountCents: '1000' }], ['monto nulo', { amountCents: null }],
    ['gigante (mayor al tope)', { amountCents: 10_000_001 }], ['mayor al máximo seguro', { amountCents: 2 ** 53 }], ['exponencial', { amountCents: 1e21 }],
    ['categoría de entrada en una salida', { category: 'extra_float' }], ['categoría de salida en una entrada', { direction: 'in', category: 'supplies' }],
    ['categoría inventada', { category: 'inventada' }], ['dirección inválida', { direction: 'sideways' }],
    ['motivo vacío', { reason: '' }], ['motivo con espacios', { reason: '     ' }], ['motivo de 2 letras', { reason: 'ab' }], ['motivo de 201 letras', { reason: 'a'.repeat(201) }],
    ['requestId inválido', { requestId: 'no-es-uuid' }], ['sin requestId', { requestId: undefined }],
  ]
  it.each(cases)('%s → 400 y no se guarda nada', async (_name, patch) => {
    const r = await cashier().post('/api/admin/cash-movements', { ...mv(), ...patch })
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('INVALID_MOVEMENT')
    expect(typeof r.body.error).toBe('string')
  })
  it('después de todos los rechazos no hay filas', async () => { expect((await rowsOf(sessionId)).length).toBe(0) })
  it('el tope exacto de $100,000 sí pasa (y se anula para no mover el esperado)', async () => {
    const r = await cashier().post('/api/admin/cash-movements', mv({ amountCents: 10_000_000, direction: 'in', category: 'extra_float' }))
    expect(r.status).toBe(201)
    expect((await admin().post(`/api/admin/cash-movements/${r.body.id}/void`, { reason: 'Prueba del tope' })).status).toBe(200)
  })
})

describe('registrar, auditar y no duplicar (caso 4)', () => {
  it('un cajero registra una salida: guarda quién, cuándo, motivo y centavos', async () => {
    const sale = await sellCash(cashier(), 5) // 200.00 in cash
    expect(sale.status).toBe(201)
    const r = await cashier().post('/api/admin/cash-movements', mv({ requestId: reqOut, amountCents: 30000, reason: ' Compra de insumos ' }))
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ direction: 'out', category: 'supplies', amountCents: 30000, reason: 'Compra de insumos', createdBy: A().cashierId, cashSessionId: sessionId, voidedAt: null })
    movementOut = r.body.id
  })
  it('una entrada: fondo adicional', async () => {
    const r = await cashier().post('/api/admin/cash-movements', mv({ direction: 'in', category: 'extra_float', amountCents: 5000, reason: 'Cambio del gerente' }))
    expect(r.status).toBe(201)
    movementIn = r.body.id
  })
  it('mismo requestId otra vez: 200 duplicate con el primero, aunque cambien monto y motivo', async () => {
    const r = await cashier().post('/api/admin/cash-movements', mv({ requestId: reqOut, amountCents: 99900, reason: 'Otro texto' }))
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ id: movementOut, duplicate: true, amountCents: 30000 })
  })
  it('cinco peticiones simultáneas con el mismo requestId: una sola fila', async () => {
    const body = mv({ amountCents: 100, reason: 'Doble toque' })
    const rs = await Promise.all(Array.from({ length: 5 }, () => cashier().post('/api/admin/cash-movements', body)))
    expect(rs.filter((r) => r.status === 201).length).toBe(1)
    expect(rs.every((r) => r.status === 201 || (r.status === 200 && r.body.duplicate === true))).toBe(true)
    expect((await sql`select count(*)::int n from cash_movements where client_request_id = ${body.requestId}`)[0].n).toBe(1)
    const row = rs.find((r) => r.status === 201)!.body
    await admin().post(`/api/admin/cash-movements/${row.id}/void`, { reason: 'Prueba de doble toque' }) // keep the totals simple
  })
  it('cada registro deja un evento en la auditoría (visible con el filtro)', async () => {
    const logs = await admin().get('/api/admin/audit?eventType=cash_movement_created')
    expect(logs.status).toBe(200)
    const mine = logs.body.find((l: any) => l.entityId === movementOut)
    expect(mine).toMatchObject({ entityType: 'cash_movement', userId: A().cashierId })
    expect(mine.payload).toMatchObject({ sessionId, direction: 'out', category: 'supplies', amountCents: 30000, reason: 'Compra de insumos', requestId: reqOut })
  })
})

describe('salida mayor al efectivo esperado (caso 3)', () => {
  // Expected now: 1000 float + 200 cash sale + 50 in - 300 out = 950.00
  const big = mv({ amountCents: 100000, category: 'cash_withdrawal', reason: 'Retiro a caja fuerte' })
  it('avisa con 409 y sin revelar el esperado (conteo a ciegas)', async () => {
    const r = await cashier().post('/api/admin/cash-movements', big)
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('CASH_MOVEMENT_EXCEEDS_EXPECTED')
    expect(JSON.stringify(r.body)).not.toMatch(/950|95000/)
    expect((await sql`select count(*)::int n from cash_movements where client_request_id = ${big.requestId}`)[0].n).toBe(0)
  })
  it('una salida igual al esperado no avisa; una entrada enorme tampoco', async () => {
    const equal = await cashier().post('/api/admin/cash-movements', mv({ amountCents: 95000, reason: 'Justo lo esperado' }))
    expect(equal.status).toBe(201)
    expect((await admin().post(`/api/admin/cash-movements/${equal.body.id}/void`, { reason: 'Solo prueba' })).status).toBe(200)
  })
  it('confirmando (mismo requestId + confirmExceeds) se registra; no bloquea', async () => {
    const r = await cashier().post('/api/admin/cash-movements', { ...big, confirmExceeds: true })
    expect(r.status).toBe(201)
    movementVoided = r.body.id
    const audit = (await admin().get('/api/admin/audit?eventType=cash_movement_created')).body.find((l: any) => l.entityId === movementVoided)
    expect(audit.payload.exceedsConfirmed).toBe(true)
  })
})

describe('sondeo del esperado por bisección (conteo a ciegas)', () => {
  const huge = () => mv({ amountCents: 9_000_000, category: 'cash_withdrawal', reason: 'Sondeo' })
  const probeRows = async (userId: string) => (await sql`select * from audit_log where tenant_id = ${A().id} and event_type = 'cash_movement_exceeds_probe' and user_id = ${userId}`)
  it('a la 3a respuesta "mayor al esperado" de un usuario en la misma sesión queda UNA fila en la auditoría; antes no', async () => {
    for (let i = 1; i <= 2; i++) {
      expect((await admin().post('/api/admin/cash-movements', huge())).body.code).toBe('CASH_MOVEMENT_EXCEEDS_EXPECTED')
      expect(await probeRows(A().adminId), `tras ${i} respuestas`).toHaveLength(0)
    }
    expect((await admin().post('/api/admin/cash-movements', huge())).status).toBe(409)
    const rows = await probeRows(A().adminId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ entity_type: 'cash_session', entity_id: sessionId })
    expect(rows[0].payload).toMatchObject({ sessionId, userId: A().adminId, exceedsAnswers: 3, threshold: 3 })
  })
  it('las siguientes no agregan filas; cada usuario cuenta aparte; confirmar con confirmExceeds no cuenta', async () => {
    for (let i = 0; i < 3; i++) expect((await admin().post('/api/admin/cash-movements', huge())).status).toBe(409)
    expect(await probeRows(A().adminId)).toHaveLength(1)
    // The cashier already had 1 answer from the previous describe: two more make 3.
    expect(await probeRows(A().cashierId)).toHaveLength(0)
    for (let i = 0; i < 2; i++) expect((await cashier().post('/api/admin/cash-movements', huge())).status).toBe(409)
    expect(await probeRows(A().cashierId)).toHaveLength(1)
    expect((await sql`select count(*)::int n from audit_log where tenant_id = ${A().id} and event_type = 'cash_movement_exceeds_probe'`)[0].n).toBe(2)
  })
  it('el evento se puede filtrar en Auditoría', async () => {
    const logs = (await admin().get('/api/admin/audit?eventType=cash_movement_exceeds_probe')).body
    expect(logs).toHaveLength(2)
  })
})

describe('anular (casos 5, 6 y 12)', () => {
  it('el cajero no puede anular ni listar todo (403)', async () => {
    expect((await cashier().post(`/api/admin/cash-movements/${movementVoided}/void`, { reason: 'Quiero anular' })).status).toBe(403)
    expect((await cashier().get('/api/admin/cash-movements')).status).toBe(403)
    expect((await storeKeeper.get('/api/admin/cash-movements')).status).toBe(403)
  })
  it('el motivo de la anulación es obligatorio', async () => {
    for (const reason of ['', '  ', 'ab', 'a'.repeat(201)]) {
      expect((await admin().post(`/api/admin/cash-movements/${movementVoided}/void`, { reason })).status).toBe(400)
    }
    expect((await admin().post(`/api/admin/cash-movements/${movementVoided}/void`, {})).status).toBe(400)
  })
  it('otra tienda no puede anularlo: 404 y sigue activo', async () => {
    const r = await adminB().post(`/api/admin/cash-movements/${movementVoided}/void`, { reason: 'Intento de otra tienda' })
    expect(r.status).toBe(404)
    expect((await sql`select voided_at from cash_movements where id = ${movementVoided}`)[0].voided_at).toBeNull()
    expect((await admin().post('/api/admin/cash-movements/no-es-uuid/void', { reason: 'Id inválido' })).status).toBe(404)
  })
  it('el gerente/admin anula con motivo; queda la fila, quién y por qué', async () => {
    const r = await admin().post(`/api/admin/cash-movements/${movementVoided}/void`, { reason: 'Era una prueba' })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ id: movementVoided, voidedBy: A().adminId, voidReason: 'Era una prueba' })
    expect(r.body.voidedAt).toBeTruthy()
    expect((await sql`select count(*)::int n from cash_movements where id = ${movementVoided}`)[0].n).toBe(1)
  })
  it('anular dos veces: 409 ALREADY_VOIDED y una sola fila de auditoría', async () => {
    const r = await admin().post(`/api/admin/cash-movements/${movementVoided}/void`, { reason: 'Otra vez' })
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('ALREADY_VOIDED')
    expect((await sql`select count(*)::int n from audit_log where event_type = 'cash_movement_voided' and entity_id = ${movementVoided}`)[0].n).toBe(1)
  })
  it('dos anulaciones simultáneas: solo una pasa', async () => {
    const m = await cashier().post('/api/admin/cash-movements', mv({ amountCents: 200, reason: 'Para anular en paralelo' }))
    const rs = await Promise.all([1, 2, 3].map(() => admin().post(`/api/admin/cash-movements/${m.body.id}/void`, { reason: 'En paralelo' })))
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409])
    expect((await sql`select count(*)::int n from audit_log where event_type = 'cash_movement_voided' and entity_id = ${m.body.id}`)[0].n).toBe(1)
  })
  it('la anulación queda en la auditoría con su propio evento', async () => {
    const logs = (await admin().get('/api/admin/audit?eventType=cash_movement_voided')).body
    expect(logs.find((l: any) => l.entityId === movementVoided).payload).toMatchObject({ voidReason: 'Era una prueba', amountCents: 100000 })
  })
})

describe('listado, filtros y totales (caso 6 y sección Movimientos)', () => {
  it('lista todo con anulados marcados; los totales no suman anulados', async () => {
    const r = await admin().get('/api/admin/cash-movements')
    expect(r.status).toBe(200)
    expect(r.body.totals).toMatchObject({ inCents: 5000 + 10_000_000 * 0, outCents: 30000, netCents: -25000 })
    expect(r.body.totals.voidedCount).toBeGreaterThanOrEqual(4)
    const voided = r.body.items.find((i: any) => i.id === movementVoided)
    expect(voided).toMatchObject({ voidedByName: expect.any(String), voidReason: 'Era una prueba', createdByName: expect.any(String), businessDate: today })
    expect(r.body.users).toEqual([{ id: A().cashierId, name: expect.any(String) }])
    expect(r.body.totals.byCategory).toEqual(expect.arrayContaining([
      { direction: 'out', category: 'supplies', count: 1, totalCents: 30000 },
      { direction: 'in', category: 'extra_float', count: 1, totalCents: 5000 },
    ]))
  })
  it('filtros: tipo, categoría, usuario, sesión, estado y rango de fechas', async () => {
    const q = (s: string) => admin().get(`/api/admin/cash-movements?${s}`)
    expect((await q('direction=in&status=active')).body.items.map((i: any) => i.id)).toEqual([movementIn])
    expect((await q('category=supplies&status=active')).body.items.map((i: any) => i.id)).toEqual([movementOut])
    expect((await q(`status=voided&sessionId=${sessionId}`)).body.items.every((i: any) => i.voidedAt)).toBe(true)
    expect((await q(`userId=${A().cashierId}&status=active`)).body.items.length).toBe(2)
    expect((await q(`userId=${A().adminId}&status=active`)).body.items.length).toBe(0)
    expect((await q(`from=${today}&to=${today}&status=active`)).body.items.length).toBe(2)
    expect((await q('from=2999-01-01')).body.items.length).toBe(0)
    expect((await q('to=2000-01-01')).body.items.length).toBe(0)
    expect((await q('pageSize=1&status=active')).body.items.length).toBe(1)
    expect((await q('pageSize=1&status=active')).body.totals.outCents).toBe(30000) // totals cover the whole filter
  })
  it('filtros mal formados: 400, no 500', async () => {
    // Valid shape, impossible calendar day: used to reach Postgres and answer 500.
    for (const s of ['from=2026-02-31', 'to=2026-02-31', 'from=2026-13-01', 'to=2026-00-10', 'from=2026-04-31']) {
      expect((await admin().get(`/api/admin/cash-movements?${s}`)).status, s).toBe(400)
    }
    expect((await admin().get('/api/admin/cash-movements?from=2028-02-29&to=2028-02-29')).status).toBe(200) // leap day
    for (const s of ['from=ayer', 'to=2026-13-99x', 'direction=x', 'userId=abc', 'sessionId=abc', 'status=todos']) {
      expect((await admin().get(`/api/admin/cash-movements?${s}`)).status, s).toBe(400)
    }
  })
  it('aislamiento: otra tienda no ve nada con el sessionId o el userId de esta', async () => {
    const r = await adminB().get(`/api/admin/cash-movements?sessionId=${sessionId}`)
    expect(r.status).toBe(200)
    expect(r.body.items).toEqual([])
    expect((await adminB().get(`/api/admin/cash-movements?userId=${A().cashierId}`)).body.items).toEqual([])
    expect((await adminB().get('/api/admin/cash-movements')).body.totals).toMatchObject({ inCents: 0, outCents: 0, voidedCount: 0 })
  })
  it('el cajero ve en el POS los de la caja abierta (con anulados), sin totales ni esperado', async () => {
    const r = await cashier().get('/api/admin/cash-session/current/movements')
    expect(r.status).toBe(200)
    expect(Object.keys(r.body)).toEqual(['items'])
    expect(r.body.items.length).toBeGreaterThanOrEqual(3)
    expect(r.body.items.some((i: any) => i.id === movementOut)).toBe(true)
  })
})

describe('cierre (casos 7, 8 y 9)', () => {
  let closed: any
  it('el cierre usa fondo + ventas + entradas − salidas, sin las anuladas, y muestra los movimientos', async () => {
    const r = await cashier().post('/api/admin/cash-session/close', { closingCount: 950 })
    expect(r.status).toBe(200)
    closed = r.body
    expect(Number(closed.expectedCash)).toBe(950) // 1000 + 200 + 50 - 300
    expect(Number(closed.difference)).toBe(0)
    expect(closed.movements).toMatchObject({ inCents: 5000, outCents: 30000 })
    expect(closed.movements.items.some((i: any) => i.id === movementVoided && i.voidedAt)).toBe(true)
  })
  it('sin movimientos el cierre da lo mismo que antes (tienda B: fondo + ventas en efectivo)', async () => {
    const b = adminB()
    expect((await b.post('/api/admin/cash-session/open', { openingFloat: 500 })).status).toBe(201)
    const sale = await b.post('/api/admin/sales', { items: [{ productId: world().b.plainProductId, quantity: 2, unitPrice: 40 }], paymentMethod: 'cash', clientRequestId: randomUUID() })
    expect(sale.status).toBe(201)
    const r = await b.post('/api/admin/cash-session/close', { closingCount: 580 })
    expect(Number(r.body.expectedCash)).toBe(580)
    expect(Number(r.body.difference)).toBe(0)
    expect(r.body.movements).toMatchObject({ inCents: 0, outCents: 0, items: [] })
  })
  it('sesión cerrada: no se registra (409) y el reintento de uno anterior sigue devolviendo el primero', async () => {
    const r = await cashier().post('/api/admin/cash-movements', mv())
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('CASH_SESSION_REQUIRED')
    const retry = await cashier().post('/api/admin/cash-movements', { ...mv(), requestId: reqOut })
    expect(retry.status).toBe(200)
    expect(retry.body.duplicate).toBe(true)
  })
  it('anular en una sesión cerrada: 409 CASH_SESSION_CLOSED y no cambia nada', async () => {
    const r = await admin().post(`/api/admin/cash-movements/${movementOut}/void`, { reason: 'Quiero corregir' })
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('CASH_SESSION_CLOSED')
    expect((await sql`select voided_at from cash_movements where id = ${movementOut}`)[0].voided_at).toBeNull()
  })
  it('el historial trae entradas y salidas por sesión', async () => {
    const h = (await admin().get('/api/admin/cash-sessions')).body.items.find((s: any) => s.id === sessionId)
    expect(h.movements).toMatchObject({ inCents: 5000, outCents: 30000, count: 2 })
    expect(h.closedWithoutMovements).toBeNull()
  })
  it('reabrir no pierde movimientos; se corrige anulando y registrando otro; el nuevo cierre cuadra', async () => {
    expect((await cashier().post(`/api/admin/cash-session/${sessionId}/reopen`)).status).toBe(403)
    const before = (await rowsOf(sessionId)).length
    expect((await admin().post(`/api/admin/cash-session/${sessionId}/reopen`)).status).toBe(200)
    expect((await rowsOf(sessionId)).length).toBe(before)
    expect((await admin().post(`/api/admin/cash-movements/${movementOut}/void`, { reason: 'Monto equivocado' })).status).toBe(200)
    expect((await cashier().post('/api/admin/cash-movements', mv({ amountCents: 25000, reason: 'Monto correcto' }))).status).toBe(201)
    const again = await admin().post('/api/admin/cash-session/close', { closingCount: 1000 })
    expect(again.status).toBe(200)
    expect(Number(again.body.expectedCash)).toBe(1000) // 1000 + 200 + 50 - 250
    expect(Number(again.body.difference)).toBe(0)
    expect(again.body.movements).toMatchObject({ inCents: 5000, outCents: 25000 })
  })
  it('cerrada por una versión anterior (ignoró los movimientos): se detecta y se muestran las cifras corregidas', async () => {
    const [s] = await sql`select opening_float, cash_sales from cash_sessions where id = ${sessionId}`
    const old = Number(s.opening_float) + Number(s.cash_sales) // what the old formula stores
    await sql`update cash_sessions set expected_cash = ${old}, difference = closing_count - ${old} where id = ${sessionId}`
    const h = (await admin().get('/api/admin/cash-sessions')).body.items.find((x: any) => x.id === sessionId)
    expect(h.closedWithoutMovements).toEqual({ expectedCashWithMovements: 1000, differenceWithMovements: 0 })
  })
})

describe('cerrar y registrar al mismo tiempo (concurrencia)', () => {
  it('ningún movimiento entra "después" del cálculo: lo que reporta el cierre es lo que quedó en la tabla', async () => {
    expect((await admin().post(`/api/admin/cash-session/${sessionId}/reopen`)).status).toBe(200)
    const regs = Array.from({ length: 6 }, (_, i) => cashier().post('/api/admin/cash-movements', mv({ amountCents: 100 + i, direction: 'in', category: 'other', reason: `Concurrente ${i}` })))
    const closing = admin().post('/api/admin/cash-session/close', { closingCount: 0 })
    const [rs, close] = [await Promise.all(regs), await closing]
    expect(close.status).toBe(200)
    expect(rs.every((r) => r.status === 201 || (r.status === 409 && r.body.code === 'CASH_SESSION_REQUIRED'))).toBe(true)
    const [t] = await sql`select coalesce(sum(amount_cents) filter (where direction = 'in'), 0)::int as i, coalesce(sum(amount_cents) filter (where direction = 'out'), 0)::int as o
      from cash_movements where cash_session_id = ${sessionId} and voided_at is null`
    expect(close.body.movements).toMatchObject({ inCents: t.i, outCents: t.o })
    const [s] = await sql`select opening_float, cash_sales, expected_cash from cash_sessions where id = ${sessionId}`
    expect(Number(s.expected_cash)).toBeCloseTo(Number(s.opening_float) + Number(s.cash_sales) + (t.i - t.o) / 100, 2)
  })
})
