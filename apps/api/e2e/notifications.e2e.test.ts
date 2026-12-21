import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { as, call, world, settleUsers } from './helpers'

// "Notificaciones": Point alerts and cashier discounts, listed from audit rows written by the real routes. Rows come from
// the real Point / sales flows (with the Point simulator); only a "paid and not registered" row is inserted by hand, because
// its real trigger (a cart that cannot be read after the charge) is covered in point.e2e.test.ts.
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PLATFORM_KEY = process.env.E2E_PLATFORM_KEY ?? 'dev-platform-key-not-a-secret'
const PASSWORD = 'E2e-Test-Pass1!'
const sql = postgres(DATABASE_URL, { max: 1 })
const tag = Date.now().toString(36)

let discountToken = ''
let discountUserId = ''
let roleId = ''
let noDiscountToken = ''
let productId = ''
let stockBefore = 0
const admin = () => as(world().a)
const cashier = () => as(world().a, 'cashier') // role "cajero": no sales.discount, no override_price
const list = async (group: string, query = '', who: 'admin' | 'cashier' = 'admin', store = world().a) =>
  as(store, who).get(`/api/admin/notifications?group=${group}${query}`)
const summary = async () => (await admin().get('/api/admin/notifications/summary')).body as { alerts: number; discounts: number; total: number }

// Whoever charges here has NO sales.discount (the default cashier role has it since the cashier limit): a discount is ignored.
const noDiscount = () => ({ post: (path: string, body?: unknown) => call('POST', path, { slug: world().a.slug, token: noDiscountToken, body: body ?? {} }) })
async function pointPay(paid: number, body: Record<string, unknown>) {
  const c = await noDiscount().post('/api/admin/point/charge', { amount: paid })
  expect(c.status).toBe(200)
  const orderId = c.body.orderId as string
  expect((await noDiscount().post(`/api/admin/point/mock-resolve/${orderId}`, { outcome: 'paid' })).status).toBe(200)
  const r = await noDiscount().post('/api/admin/point/register-sale', { orderId, total: paid, items: [{ productId: world().a.plainProductId, name: 'Galleta E2E', price: 40, quantity: 2 }], ...body })
  return { orderId, r }
}

beforeAll(async () => {
  const { a } = world()
  stockBefore = Number((await sql`select stock from products where id = ${a.plainProductId}`)[0].stock)
  const [role] = await sql`INSERT INTO roles (tenant_id, name, permissions) VALUES (${a.id}, ${'e2e-notif-' + tag}, ${sql.json(['sales.create', 'sales.discount'])}) RETURNING id`
  roleId = role.id
  const email = `notif-${tag}@${a.slug}.invalid`
  const created: any = await admin().post('/api/admin/users', { email, password: PASSWORD, roleId })
  expect(created.status).toBe(201)
  discountUserId = created.body.id
  await settleUsers({ email })
  const login: any = await call('POST', '/api/auth/login', { slug: a.slug, body: { email, password: PASSWORD } })
  expect(login.status).toBe(200)
  discountToken = login.body.accessToken
  const [plain] = await sql`INSERT INTO roles (tenant_id, name, permissions) VALUES (${a.id}, ${'e2e-notif-sin-descuento-' + tag}, ${sql.json(['sales.create'])}) RETURNING id`
  const plainEmail = `notif-plain-${tag}@${a.slug}.invalid`
  expect((await admin().post('/api/admin/users', { email: plainEmail, password: PASSWORD, roleId: plain.id })).status).toBe(201)
  await settleUsers({ email: plainEmail })
  noDiscountToken = ((await call('POST', '/api/auth/login', { slug: a.slug, body: { email: plainEmail, password: PASSWORD } })) as any).body.accessToken
  const p: any = await admin().post('/api/admin/products', { categoryId: a.categoryId, name: `Notif ${tag}`, price: 100, stock: 1000 })
  productId = p.body.id
  // Earlier suites leave unseen alerts behind: start from an empty list so the first page holds only what these tests create.
  await admin().post('/api/admin/notifications/seen-all', { group: 'alerts' })
  await as(world().b).post('/api/admin/notifications/seen-all', { group: 'alerts' })
})
afterAll(async () => {
  await sql`update products set stock = ${stockBefore} where id = ${world().a.plainProductId}`
  await sql.end()
})

describe('permisos y producto', () => {
  it('el cajero recibe 403 en todas las rutas nuevas y sin sesión 401', async () => {
    const { a } = world()
    expect((await list('alerts', '', 'cashier')).status).toBe(403)
    expect((await list('discounts', '', 'cashier')).status).toBe(403)
    expect((await cashier().get('/api/admin/notifications/summary')).status).toBe(403)
    expect((await cashier().post('/api/admin/notifications/seen', { ids: [randomUUID()] })).status).toBe(403)
    expect((await cashier().post('/api/admin/notifications/seen-all', { group: 'alerts' })).status).toBe(403)
    expect((await call('GET', '/api/admin/notifications?group=alerts', { slug: a.slug })).status).toBe(401)
  })

  it('una tienda de solo Lealtad recibe 403 pos_not_contracted: no tiene cobros de Point ni descuentos', async () => {
    const slug = `e2e-notif-lo-${tag}`
    const email = `admin@${slug}.invalid`
    const created = await call('POST', '/api/platform/tenants', { headers: { 'x-platform-key': PLATFORM_KEY }, body: { name: 'E2E Notif Lealtad', slug, adminEmail: email, adminPassword: PASSWORD, products: ['loyalty'] } })
    expect(created.status).toBe(201)
    try {
      await settleUsers({ tenantId: created.body.tenant.id })
      const login: any = await call('POST', '/api/auth/login', { slug, body: { email, password: PASSWORD } })
      expect(login.status).toBe(200)
      for (const path of ['/api/admin/notifications?group=alerts', '/api/admin/notifications/summary']) {
        const r = await call('GET', path, { slug, token: login.body.accessToken })
        expect({ path, status: r.status, code: r.body.code }).toEqual({ path, status: 403, code: 'pos_not_contracted' })
      }
    } finally {
      await sql`delete from tenants where id = ${created.body.tenant.id}`
    }
  })

  it('datos de entrada inválidos: grupo desconocido y ids mal formados responden 400', async () => {
    expect((await admin().get('/api/admin/notifications?group=otro')).status).toBe(400)
    expect((await admin().get('/api/admin/notifications')).status).toBe(400)
    expect((await admin().post('/api/admin/notifications/seen', { ids: ['no-es-uuid'] })).status).toBe(400)
    expect((await admin().post('/api/admin/notifications/seen', { ids: [] })).status).toBe(400)
    expect((await admin().post('/api/admin/notifications/seen', { ids: Array.from({ length: 101 }, () => randomUUID()) })).status).toBe(400)
    expect((await admin().post('/api/admin/notifications/seen-all', { group: 'otro' })).status).toBe(400)
  })
})

describe('cobros de Point con algo raro', () => {
  let ignoredSaleId = ''
  let paidNotRegisteredId = ''

  it('un descuento sin permiso en Point: la venta se registra y el aviso dice qué pasó, con enlace a la venta', async () => {
    const before = await summary()
    const { r } = await pointPay(50, { discount: 30 })
    expect(r.status).toBe(200)
    ignoredSaleId = r.body.saleId
    const res = await list('alerts')
    expect(res.status).toBe(200)
    const mine = res.body.items.filter((i: any) => i.sale?.id === ignoredSaleId)
    expect(mine.map((i: any) => i.eventType).sort()).toEqual(['point_discount_ignored', 'point_underpaid'])
    const ignored = mine.find((i: any) => i.eventType === 'point_discount_ignored')
    expect(ignored.text).toContain('Se ignoró un descuento')
    expect(ignored.text).toContain('$30.00')
    const under = mine.find((i: any) => i.eventType === 'point_underpaid')
    expect(under.severity).toBe('high')
    expect(under.text).toBe('Venta de $80.00: se cobró $50.00 y el total era $80.00 (se ignoró un descuento sin permiso).')
    expect(under.sale).toMatchObject({ id: ignoredSaleId })
    expect(under.seen).toBe(false)
    expect((await summary()).alerts).toBe(before.alerts + 2)
  })

  it('un cobro pagado y no registrado aparece como importante, sin venta', async () => {
    const { a } = world()
    const orderId = `ORD${tag.toUpperCase()}PNR`
    const [row] = await sql`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload)
      values (${a.id}, ${a.cashierId}, 'point_paid_not_registered', 'point_order', ${orderId}, ${sql.json({ orderId, reason: 'invalid_quantities', paidAmount: 123.5 })}) returning id`
    paidNotRegisteredId = row.id
    const item = (await list('alerts')).body.items.find((i: any) => i.id === paidNotRegisteredId)
    expect(item).toMatchObject({ severity: 'high', sale: null, seen: false })
    expect(item.text).toBe('Se cobró $123.50 en la terminal y la venta no quedó registrada. El cliente ya pagó: regístrala a mano.')
  })

  it('un registro rechazado por orden inventada queda como aviso', async () => {
    const before = (await list('alerts')).body.total
    const r = await cashier().post('/api/admin/point/register-sale', { orderId: 'no es una orden', items: [{ productId: world().a.plainProductId, name: 'x', price: 40, quantity: 1 }], total: 40 })
    expect(r.status).toBe(400)
    const res = await list('alerts')
    expect(res.body.total).toBe(before + 1)
    expect(res.body.items[0]).toMatchObject({ eventType: 'point_register_rejected', severity: 'high' })
  })

  it('otra tienda nunca ve estas filas, y la tienda B tampoco las de A', async () => {
    const { a, b } = world()
    const [row] = await sql`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload)
      values (${b.id}, ${b.cashierId}, 'point_paid_not_registered', 'point_order', ${'ORDB' + tag}, ${sql.json({ paidAmount: 9 })}) returning id`
    const ofA = (await list('alerts', '&state=all&pageSize=50')).body.items.map((i: any) => i.id)
    expect(ofA).not.toContain(row.id)
    const ofB = (await list('alerts', '&state=all&pageSize=50', 'admin', b)).body.items.map((i: any) => i.id)
    expect(ofB).toContain(row.id)
    expect(ofB.filter((id: string) => ofA.includes(id))).toEqual([])
    // B's admin cannot mark A's rows as seen (and A's admin cannot mark B's).
    expect((await as(b).post('/api/admin/notifications/seen', { ids: [paidNotRegisteredId] })).body.marked).toBe(0)
    expect((await admin().post('/api/admin/notifications/seen', { ids: [row.id] })).body.marked).toBe(0)
    expect((await summary()).alerts).toBeGreaterThan(0)
    void a
  })

  it('marcar como visto baja el contador, el aviso pasa a "vistos" y repetirlo no cambia nada', async () => {
    const before = await summary()
    const r = await admin().post('/api/admin/notifications/seen', { ids: [paidNotRegisteredId] })
    expect(r.status).toBe(200)
    expect(r.body.marked).toBe(1)
    expect((await summary()).alerts).toBe(before.alerts - 1)
    expect((await list('alerts')).body.items.map((i: any) => i.id)).not.toContain(paidNotRegisteredId)
    const seen = (await list('alerts', '&state=seen')).body.items.find((i: any) => i.id === paidNotRegisteredId)
    expect(seen.seen).toBe(true)
    expect((await admin().post('/api/admin/notifications/seen', { ids: [paidNotRegisteredId] })).body.marked).toBe(0)
    expect((await summary()).alerts).toBe(before.alerts - 1)
  })

  it('un id que no es de aviso (una venta) no se marca', async () => {
    const [sale] = await sql`select id from audit_log where tenant_id = ${world().a.id} and event_type not like 'point\_%' and event_type <> 'manual_discount' limit 1`
    if (!sale) return
    expect((await admin().post('/api/admin/notifications/seen', { ids: [sale.id] })).body.marked).toBe(0)
  })

  it('el filtro de fechas deja fuera lo que no cae en el rango', async () => {
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString()
    expect((await list('alerts', `&state=all&from=${encodeURIComponent(tomorrow)}`)).body.total).toBe(0)
    const yesterday = new Date(Date.now() - 86_400_000).toISOString()
    expect((await list('alerts', `&state=all&from=${encodeURIComponent(yesterday)}`)).body.total).toBeGreaterThan(0)
    expect((await list('alerts', `&state=all&to=${encodeURIComponent(yesterday)}`)).body.total).toBe(0)
  })

  it('la paginación tiene tope: pageSize enorme se limita a 50 y las páginas no se repiten', async () => {
    const { a } = world()
    for (let i = 0; i < 55; i++) {
      await sql`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload)
        values (${a.id}, ${a.cashierId}, 'point_prize_ignored', 'sale', ${randomUUID()}, ${sql.json({ requested: 1, applied: 0 })})`
    }
    const big = await list('alerts', '&state=all&pageSize=100000')
    expect(big.body.pageSize).toBe(50)
    expect(big.body.items).toHaveLength(50)
    expect(big.body.total).toBeGreaterThan(55)
    const p1 = (await list('alerts', '&state=all&pageSize=10&page=1')).body.items.map((i: any) => i.id)
    const p2 = (await list('alerts', '&state=all&pageSize=10&page=2')).body.items.map((i: any) => i.id)
    expect(p1).toHaveLength(10)
    expect(p2).toHaveLength(10)
    expect(p1.filter((id: string) => p2.includes(id))).toEqual([])
    expect((await list('alerts', '&state=all&page=99999999')).body.page).toBe(1000)
    // "Marcar todo" empties the unseen list for the group, and only for this store.
    expect((await admin().post('/api/admin/notifications/seen-all', { group: 'alerts' })).status).toBe(200)
    expect((await summary()).alerts).toBe(0)
    expect((await list('alerts')).body.total).toBe(0)
    const { b } = world()
    expect((await as(b).get('/api/admin/notifications/summary')).body.alerts).toBeGreaterThanOrEqual(1)
  })
})

describe('descuentos de cajeros', () => {
  const sell = (token: string, discount: number) =>
    call('POST', '/api/admin/sales', { slug: world().a.slug, token, body: { paymentMethod: 'cash', discount, items: [{ productId, quantity: 1, unitPrice: 100 }] } })

  it('un descuento de quien no puede cambiar precios aparece con quién, monto, porcentaje y la venta', async () => {
    const r = await sell(discountToken, 10)
    expect(r.status).toBe(201)
    const item = (await list('discounts')).body.items.find((i: any) => i.sale?.id === r.body.id)
    expect(item).toMatchObject({ eventType: 'manual_discount', amount: 10, percent: 10, seen: false })
    expect(item.who).toContain(`notif-${tag}`)
    expect(item.sale).toMatchObject({ id: r.body.id, total: 90 })
  })

  it('el descuento de un administrador (tiene sales.override_price) no aparece', async () => {
    const r = await sell(world().a.adminToken, 5)
    expect(r.status).toBe(201)
    const all = (await list('discounts', '&state=all&pageSize=50')).body.items
    expect(all.some((i: any) => i.sale?.id === r.body.id)).toBe(false)
  })

  it('si la auditoría no trae el porcentaje, se calcula con la venta; si lo trae, se respeta', async () => {
    const { a } = world()
    const r = await sell(discountToken, 25)
    const [row] = await sql`select id, payload from audit_log where entity_id = ${r.body.id} and event_type = 'manual_discount'`
    // The route stores the percent; an older row did not: remove it to read what the panel computes from the sale.
    const { percent: _p, ...withoutPercent } = row.payload as Record<string, any>
    await sql`update audit_log set payload = ${sql.json(withoutPercent)} where id = ${row.id}`
    const computed = (await list('discounts')).body.items.find((i: any) => i.id === row.id)
    expect(computed.percent).toBe(25)
    await sql`update audit_log set payload = ${sql.json({ ...withoutPercent, percent: 12.5 })} where id = ${row.id}`
    expect((await list('discounts')).body.items.find((i: any) => i.id === row.id).percent).toBe(12.5)
    void a
  })

  it('se juzga por el rol que tenía quien lo dio: el cajero que luego es ascendido a administrador conserva sus descuentos viejos como de cajero', async () => {
    const { a } = world()
    const before = (await list('discounts', '&state=all&pageSize=50')).body.total
    expect(before).toBeGreaterThan(0)
    const old = await sell(discountToken, 7)
    expect(old.status).toBe(201)
    const [oldRow] = await sql`select id, payload from audit_log where entity_id = ${old.body.id} and event_type = 'manual_discount'`
    expect(typeof oldRow.payload.limitPercent).toBe('number') // Kiro 29: el tope de cajero quedó guardado en la fila
    const [adminRole] = await sql`select role_id from users where id = ${a.adminId}`
    await sql`update users set role_id = ${adminRole.role_id} where id = ${discountUserId}`
    try {
      // Ascendido: ya no tiene límite, así que el descuento NUEVO no es de cajero...
      const nowAdmin = await sell(discountToken, 8)
      expect(nowAdmin.status).toBe(201)
      const [newRow] = await sql`select id, payload from audit_log where entity_id = ${nowAdmin.body.id} and event_type = 'manual_discount'`
      expect(newRow.payload.limitPercent).toBeNull()
      const ids = (await list('discounts', '&state=all&pageSize=50')).body.items.map((i: any) => i.id)
      expect(ids).not.toContain(newRow.id)
      // ...pero el viejo sigue contando como de cajero, igual que todos los demás.
      expect(ids).toContain(oldRow.id)
      expect((await list('discounts', '&state=all&pageSize=50')).body.total).toBe(before + 1)
      // Una fila vieja SIN el campo sigue al rol de ahora: ascendido, ya no aparece.
      const { limitPercent: _l, limitAmount: _a, ...legacy } = oldRow.payload as Record<string, any>
      await sql`update audit_log set payload = ${sql.json(legacy)} where id = ${oldRow.id}`
      expect((await list('discounts', '&state=all&pageSize=50')).body.items.map((i: any) => i.id)).not.toContain(oldRow.id)
    } finally {
      await sql`update users set role_id = ${roleId} where id = ${discountUserId}`
    }
    // De vuelta a cajero, la fila sin campo vuelve a contar por el rol actual.
    expect((await list('discounts', '&state=all&pageSize=50')).body.items.map((i: any) => i.id)).toContain(oldRow.id)
  })

  it('un descuento recortado por el tope (clampedBy limit) o con tope guardado cuenta como de cajero aunque quien lo dio sea administrador hoy; limitPercent null no', async () => {
    const { a } = world()
    const row = async (payload: object) => (await sql`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload)
      values (${a.id}, ${a.adminId}, 'manual_discount', 'sale', ${randomUUID()}, ${sql.json({ applied: 5, appliedBy: a.adminId, ...payload })}) returning id`)[0].id as string
    const clamped = await row({ clamped: true, clampedBy: 'limit' })
    const limited = await row({ limitPercent: 20, clampedBy: null })
    const noLimit = await row({ limitPercent: null, clampedBy: null })
    const byTotal = await row({ limitPercent: null, clamped: true, clampedBy: 'total' })
    const ids = (await list('discounts', '&state=all&pageSize=50')).body.items.map((i: any) => i.id)
    expect(ids).toContain(clamped)
    expect(ids).toContain(limited)
    expect(ids).not.toContain(noLimit)
    expect(ids).not.toContain(byTotal)
  })

  it('muestra el nombre de usuario de quien dio el descuento y nunca su correo', async () => {
    const r = await sell(discountToken, 3)
    await sql`update users set username = ${'Lucia' + tag} where id = ${discountUserId}`
    const named = (await list('discounts')).body.items.find((i: any) => i.sale?.id === r.body.id)
    expect(named.who).toBe('Lucia' + tag)
    expect(JSON.stringify(named)).not.toContain('@')
    await sql`update users set username = null where id = ${discountUserId}`
    const bare = (await list('discounts')).body.items.find((i: any) => i.sale?.id === r.body.id)
    expect(bare.who).toBe(`notif-${tag}`)
    expect(JSON.stringify(bare)).not.toContain('@')
  })

  it('los descuentos de cajeros tienen su propio contador y NO suman al total de la campana ni del menú', async () => {
    await admin().post('/api/admin/notifications/seen-all', { group: 'alerts' })
    const before = await summary()
    expect((await sell(discountToken, 4)).status).toBe(201)
    const after = await summary()
    expect(after.discounts).toBe(before.discounts + 1)
    expect(after.total).toBe(before.total)
    expect(after.total).toBe(after.alerts)
    await sql`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload)
      values (${world().a.id}, ${world().a.cashierId}, 'point_tip_unusual', 'sale', ${randomUUID()}, ${sql.json({ tip: 300, limit: 200 })})`
    const withAlert = await summary()
    expect(withAlert.total).toBe(after.total + 1)
    expect(withAlert.discounts).toBe(after.discounts)
  })

  it('otra tienda no ve estos descuentos y marcar todo solo afecta a la tienda propia', async () => {
    const { b } = world()
    expect((await as(b).get('/api/admin/notifications?group=discounts&state=all')).body.total).toBe(0)
    const before = (await summary()).discounts
    expect(before).toBeGreaterThan(0)
    expect((await as(b).post('/api/admin/notifications/seen-all', { group: 'discounts' })).body.marked).toBe(0)
    expect((await summary()).discounts).toBe(before)
    const r = await admin().post('/api/admin/notifications/seen-all', { group: 'discounts' })
    expect(r.body.marked).toBe(before)
    expect((await summary()).discounts).toBe(0)
  })
})

describe('avisos nuevos de Point', () => {
  it('las tres filas nuevas se listan con su texto y su importancia, y cuentan en el contador de avisos', async () => {
    const { a } = world()
    const ins = async (eventType: string, entityType: string, entityId: string, payload: object) =>
      (await sql`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload)
        values (${a.id}, ${a.cashierId}, ${eventType}, ${entityType}, ${entityId}, ${sql.json(payload as any)}) returning id`)[0].id as string
    const [sale] = await sql`select id from sales where tenant_id = ${a.id} order by created_at desc limit 1`
    const before = (await summary()).alerts
    const ids = [
      await ins('point_reconciled', 'sale', sale.id, { orderId: 'X', paid: 10 }),
      await ins('point_tip_unusual', 'sale', sale.id, { orderId: 'X', tip: 500, limit: 200 }),
      await ins('point_charge_unconfirmed', 'point_order', randomUUID(), { total: 40 }),
    ]
    expect((await summary()).alerts).toBe(before + 3)
    const items = (await list('alerts', '&pageSize=50')).body.items.filter((i: any) => ids.includes(i.id))
    const by = (t: string) => items.find((i: any) => i.eventType === t)
    expect(by('point_reconciled')).toMatchObject({ severity: 'normal', text: 'Se registró sola una venta de Point: la pantalla no alcanzó a registrarla.', sale: { id: sale.id } })
    expect(by('point_tip_unusual')).toMatchObject({ severity: 'high', text: 'Propina inusual: $500.00 (lo habitual es hasta $200.00).', sale: { id: sale.id } })
    expect(by('point_charge_unconfirmed')).toMatchObject({ severity: 'high', sale: null })
    expect(by('point_charge_unconfirmed').text).toContain('Revisa la terminal.')
    // Se pueden marcar como vistos como cualquier otro aviso.
    expect((await admin().post('/api/admin/notifications/seen', { ids })).body.marked).toBe(3)
    expect((await summary()).alerts).toBe(before)
  })
})

describe('Por aprobar sigue igual', () => {
  it('las rutas de aprobación conservan su permiso: el cajero no ve las solicitudes de tarjeta', async () => {
    expect((await cashier().get('/api/admin/sales/loyalty-requests')).status).toBe(403)
    expect((await admin().get('/api/admin/sales?status=pending_approval')).status).toBe(200)
  })
})
