import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { as, call, world, settleUsers } from './helpers'

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PASSWORD = 'E2e-Test-Pass1!'

function line(productId: string, unitPrice: number, extra?: { id: string; price: number; quantity?: number }, overrideReason?: string) {
  return {
    productId, quantity: 1, unitPrice,
    ...(overrideReason ? { overrideReason } : {}),
    ...(extra ? { modifiers: [{ id: extra.id, name: 'Shot extra', price: extra.price, quantity: extra.quantity }] } : {}),
  }
}

async function stockOf(store: ReturnType<typeof world>['a'], productId: string) {
  const r = await as(store).get('/api/admin/products')
  return r.body.items.find((p: any) => p.id === productId).stock as number
}

describe('precios calculados en el servidor (SEC-021)', () => {
  it('venta con el precio correcto: se registra y descuenta stock', async () => {
    const { a } = world()
    const before = await stockOf(a, a.plainProductId)
    const r = await as(a, 'cashier').post('/api/admin/sales', { items: [line(a.plainProductId, 40)], paymentMethod: 'cash' })
    expect(r.status).toBe(201)
    expect(Number(r.body.total)).toBe(40)
    expect(await stockOf(a, a.plainProductId)).toBe(before - 1)
  })

  it('el cajero con un precio alterado recibe un rechazo en español y no se vende nada', async () => {
    const { a } = world()
    const before = await stockOf(a, a.productId)
    const r = await as(a, 'cashier').post('/api/admin/sales', { items: [line(a.productId, 1)], paymentMethod: 'cash' })
    expect(r.status).toBe(403)
    expect(r.body.error).toBe('El precio de «Café E2E» cambió. Quítalo del carrito y vuelve a agregarlo.')
    expect(await stockOf(a, a.productId)).toBe(before)
  })

  it('el cajero que además manda un motivo sigue sin poder cambiar el precio', async () => {
    const { a } = world()
    const r = await as(a, 'cashier').post('/api/admin/sales', { items: [line(a.productId, 1, undefined, 'amigo')], paymentMethod: 'cash' })
    expect(r.status).toBe(403)
    expect(r.body.error).toBe('No tienes permiso para cambiar el precio de «Café E2E».')
  })

  it('el admin puede cambiar el precio solo con motivo, y queda en auditoría', async () => {
    const { a } = world()
    const noReason = await as(a).post('/api/admin/sales', { items: [line(a.productId, 80)], paymentMethod: 'cash' })
    expect(noReason.status).toBe(400)
    expect(noReason.body.error).toBe('Escribe el motivo del cambio de precio de «Café E2E».')

    const ok = await as(a).post('/api/admin/sales', { items: [line(a.productId, 80, undefined, 'Cliente frecuente')], paymentMethod: 'cash' })
    expect(ok.status).toBe(201)
    expect(Number(ok.body.total)).toBe(80)
  })

  it('un extra suma su precio', async () => {
    const { a } = world()
    const r = await as(a, 'cashier').post('/api/admin/sales', {
      items: [line(a.productId, a.productPrice + a.extraPrice, { id: a.extraId, price: a.extraPrice, quantity: 1 })], paymentMethod: 'cash',
    })
    expect(r.status).toBe(201)
    expect(Number(r.body.total)).toBe(105)
  })

  it('extra ×2 cuesta el doble: 100 + 2×5 = 110', async () => {
    const { a } = world()
    const ok = await as(a, 'cashier').post('/api/admin/sales', {
      items: [line(a.productId, 110, { id: a.extraId, price: a.extraPrice, quantity: 2 })], paymentMethod: 'cash',
    })
    expect(ok.status).toBe(201)
    expect(Number(ok.body.total)).toBe(110)

    // The same extra sent twice as separate entries is merged into ×2.
    const repeated = await as(a, 'cashier').post('/api/admin/sales', {
      items: [{ productId: a.productId, quantity: 1, unitPrice: 110, modifiers: [
        { id: a.extraId, name: 'Shot extra', price: 5 }, { id: a.extraId, name: 'Shot extra', price: 5 },
      ] }],
      paymentMethod: 'cash',
    })
    expect(repeated.status).toBe(201)
    expect(Number(repeated.body.total)).toBe(110)
  })

  it('extra ×2 cobrado como ×1 (105) se rechaza', async () => {
    const { a } = world()
    const r = await as(a, 'cashier').post('/api/admin/sales', {
      items: [line(a.productId, 105, { id: a.extraId, price: a.extraPrice, quantity: 2 })], paymentMethod: 'cash',
    })
    expect(r.status).toBe(403)
    expect(r.body.error).toContain('cambió')
  })

  it('un extra con precio inventado por el cliente no cuenta: manda el precio del servidor', async () => {
    const { a } = world()
    const r = await as(a, 'cashier').post('/api/admin/sales', {
      items: [line(a.productId, 100, { id: a.extraId, price: 0, quantity: 1 })], paymentMethod: 'cash',
    })
    expect(r.status).toBe(403)
  })

  it('stock insuficiente se rechaza con el mensaje en español', async () => {
    const { a } = world()
    const r = await as(a, 'cashier').post('/api/admin/sales', {
      items: [{ productId: a.plainProductId, quantity: 900, unitPrice: 40 }], paymentMethod: 'cash',
    })
    expect(r.status).toBe(400)
    expect(r.body.error).toMatch(/^No hay suficiente stock de «Galleta E2E»\. Quedan \d+\.$/)
  })
})

// SEC-024 / DC-1 (decision D-3): manual discount needs the permission sales.discount and is capped after campaigns.
describe('descuento manual (SEC-024)', () => {
  const sql = postgres(DATABASE_URL, { max: 1 })
  let roleId = ''
  let userId = ''
  let token = ''
  let campaignId = ''
  // Own products with plenty of stock, so this block never uses up the stock the other files rely on.
  let cheapId = ''
  let priceyId = ''
  const tag = Date.now().toString(36)

  const sellAs = (t: string, body: Record<string, unknown>) => {
    const { a } = world()
    return call('POST', '/api/admin/sales', { slug: a.slug, token: t, body: { paymentMethod: 'cash', ...body } })
  }
  const cashierSale = (body: Record<string, unknown>) => sellAs(world().a.cashierToken, body)
  const adminSale = (body: Record<string, unknown>) => sellAs(world().a.adminToken, body)
  const auditOf = async (saleId: string) => {
    const r = await as(world().a).get('/api/admin/audit?eventType=manual_discount')
    return (r.body as any[]).filter((e) => e.entityId === saleId)
  }
  const setRolePermissions = (perms: string[]) => sql`UPDATE roles SET permissions = ${sql.json(perms)} WHERE id = ${roleId}`

  beforeAll(async () => {
    const { a } = world()
    // A dedicated role and user, so the shared cashier role of the suite is never modified.
    const [role] = await sql`INSERT INTO roles (tenant_id, name, permissions) VALUES (${a.id}, ${'e2e-descuento'}, ${sql.json(['sales.create'])}) RETURNING id`
    roleId = role.id
    const cheap: any = await as(a).post('/api/admin/products', { categoryId: a.categoryId, name: 'Descuento barato', price: 40, stock: 1000 })
    const pricey: any = await as(a).post('/api/admin/products', { categoryId: a.categoryId, name: 'Descuento caro', price: 100, stock: 1000 })
    cheapId = cheap.body.id
    priceyId = pricey.body.id
    const email = `descuento-${tag}@${a.slug}.invalid`
    const created: any = await as(a).post('/api/admin/users', { email, password: PASSWORD, roleId })
    expect(created.status).toBe(201)
    userId = created.body.id
    await settleUsers({ email })
    const login: any = await call('POST', '/api/auth/login', { slug: a.slug, body: { email, password: PASSWORD } })
    expect(login.status).toBe(200)
    token = login.body.accessToken
  })

  afterAll(async () => {
    const { a } = world()
    if (campaignId) await as(a).del(`/api/admin/campaigns/${campaignId}`)
    // The user and role belong to the e2e store: the suite teardown deletes them with the store.
    await sql.end()
  })

  it('ataque auditado: un vendedor sin sales.discount con descuento de $5,000 sobre $100 recibe 403 y no queda venta ni baja el stock', async () => {
    const { a } = world()
    const before = await stockOf(a, priceyId)
    const r = await sellAs(token, { items: [line(priceyId, 100)], discount: 5000 }) // role e2e-descuento: sales.create only
    expect(r.status).toBe(403)
    expect(r.body.error).toBe('No tienes permiso para aplicar descuentos. Pídele a un encargado que lo haga.')
    expect(await stockOf(a, priceyId)).toBe(before)
  })

  it('el cajero sigue vendiendo normal: sin descuento o con descuento 0', async () => {
    const { a } = world()
    for (const body of [{}, { discount: 0 }]) {
      const r = await cashierSale({ items: [line(cheapId, 40)], ...body })
      expect(r.status).toBe(201)
      expect(Number(r.body.total)).toBe(40)
      expect(Number(r.body.discount)).toBe(0)
    }
  })

  it('descuentos no válidos (negativo, texto, nulo): 400 también para el admin', async () => {
    const { a } = world()
    for (const discount of [-50, '10', null]) {
      const r = await adminSale({ items: [line(cheapId, 40)], discount })
      expect(r.status).toBe(400)
    }
  })

  it('el admin aplica un descuento normal: total y descuento correctos y fila de auditoría', async () => {
    const { a } = world()
    const r = await adminSale({ items: [line(cheapId, 40)], discount: 10 })
    expect(r.status).toBe(201)
    expect(Number(r.body.total)).toBe(30)
    expect(Number(r.body.discount)).toBe(10)
    const [event] = await auditOf(r.body.id)
    expect(event.payload).toMatchObject({ requested: 10, applied: 10, clamped: false, appliedBy: a.adminId })
  })

  it('el admin con un descuento mayor al total: se limita, total $0 nunca negativo, y se audita lo pedido', async () => {
    const { a } = world()
    const r = await adminSale({ items: [line(priceyId, 100)], discount: 5000 })
    expect(r.status).toBe(201)
    expect(Number(r.body.total)).toBe(0)
    expect(Number(r.body.discount)).toBe(100)
    const [event] = await auditOf(r.body.id)
    expect(event.payload).toMatchObject({ requested: 5000, applied: 100, clamped: true })
  })

  it('descuento igual al total: venta de $0; con propina el total es la propina', async () => {
    const { a } = world()
    const free = await adminSale({ items: [line(cheapId, 40)], discount: 40 })
    expect(free.status).toBe(201)
    expect(Number(free.body.total)).toBe(0)
    const tipped = await adminSale({ items: [line(cheapId, 40)], discount: 400, tip: 5 })
    expect(Number(tipped.body.total)).toBe(5)
  })

  it('centavos: 3 productos de $40 con descuento $33.33 deja $86.67 sin decimales sueltos', async () => {
    const { a } = world()
    const r = await adminSale({ items: [{ productId: cheapId, quantity: 3, unitPrice: 40 }], discount: 33.33 })
    expect(r.status).toBe(201)
    expect(Number(r.body.total)).toBe(86.67)
    expect(Number(r.body.discount)).toBe(33.33)
  })

  it('con campaña activa el tope se calcula después de la campaña (nunca negativo)', async () => {
    const { a } = world()
    const camp = await as(a).post('/api/admin/campaigns', {
      name: 'Mitad E2E', type: 'percentage', config: { percent: 50 }, productIds: [cheapId],
    })
    expect(camp.status).toBe(201)
    campaignId = camp.body.id
    // $40 con 50 % de oferta: la campaña quita $20 y el descuento manual solo puede quitar los otros $20
    const r = await adminSale({ items: [line(cheapId, 40)], discount: 35 })
    expect(r.status).toBe(201)
    expect(Number(r.body.total)).toBe(0)
    expect(Number(r.body.discount)).toBe(40)
    const [event] = await auditOf(r.body.id)
    expect(event.payload).toMatchObject({ requested: 35, applied: 20, clamped: true, campaignDiscount: 20 })
    // Un descuento menor al tope se suma a la campaña
    const small = await adminSale({ items: [line(cheapId, 40)], discount: 5 })
    expect(Number(small.body.total)).toBe(15)
    // El vendedor sin permiso con campaña sigue vendiendo normal y no puede descontar
    expect((await sellAs(token, { items: [line(cheapId, 40)] })).status).toBe(201)
    expect((await sellAs(token, { items: [line(cheapId, 40)], discount: 1 })).status).toBe(403)
    await as(a).del(`/api/admin/campaigns/${campaignId}`)
    campaignId = ''
  })

  it('un rol con sales.override_price pero sin sales.discount no puede descontar', async () => {
    const { a } = world()
    await setRolePermissions(['sales.create', 'sales.override_price'])
    const r = await sellAs(token, { items: [line(cheapId, 40)], discount: 5 })
    expect(r.status).toBe(403)
  })

  it('el permiso se lee de la base en cada petición: se concede y se retira sin cerrar sesión', async () => {
    const { a } = world()
    await setRolePermissions(['sales.create', 'sales.discount'])
    const granted = await sellAs(token, { items: [line(cheapId, 40)], discount: 5 })
    expect(granted.status).toBe(201)
    expect(Number(granted.body.total)).toBe(35)
    // The user is who applied it, and the audit says so
    const [event] = await auditOf(granted.body.id)
    expect(event.userId).toBe(userId)

    // Mid-session the owner removes the permission: the same (still valid) token is refused right away.
    await setRolePermissions(['sales.create'])
    const revoked = await sellAs(token, { items: [line(cheapId, 40)], discount: 5 })
    expect(revoked.status).toBe(403)
    expect((await sellAs(token, { items: [line(cheapId, 40)] })).status).toBe(201)
  })

  it('venta con fecha pasada: el cajero sin permiso no descuenta; con permiso queda pendiente y audita', async () => {
    const { a } = world()
    const saleDate = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString()
    const denied = await sellAs(token, { items: [line(cheapId, 40)], discount: 5, saleDate })
    expect(denied.status).toBe(403)

    await setRolePermissions(['sales.create', 'sales.discount'])
    const r = await sellAs(token, { items: [line(cheapId, 40)], discount: 5, saleDate })
    expect(r.status).toBe(201)
    expect(r.body.status).toBe('pending_approval')
    expect(Number(r.body.total)).toBe(35)
    expect((await auditOf(r.body.id)).length).toBe(1)
    await setRolePermissions(['sales.create'])
  })

  it('un reintento con la misma clave devuelve la venta ya registrada, no un segundo descuento', async () => {
    const { a } = world()
    const clientRequestId = crypto.randomUUID()
    const first = await adminSale({ items: [line(cheapId, 40)], discount: 10, clientRequestId })
    const again = await adminSale({ items: [line(cheapId, 40)], discount: 10, clientRequestId })
    expect(first.status).toBe(201)
    expect(again.status).toBe(200)
    expect(again.body.id).toBe(first.body.id)
    expect((await auditOf(first.body.id)).length).toBe(1)
  })

  it('editar una venta ya hecha no toca el descuento: el cajero no puede editar y el admin solo cambia propina, pago o cajero', async () => {
    const { a } = world()
    const sale = await adminSale({ items: [line(cheapId, 40)], discount: 10 })
    const patch = (who: string, body: Record<string, unknown>) => call('PATCH', `/api/admin/sales/${sale.body.id}`, { slug: a.slug, token: who, body })
    expect((await patch(a.cashierToken, { discount: 0 })).status).toBe(403)
    // A discount field sent by an admin is ignored by the edit schema; only the tip changes.
    const edited = await patch(a.adminToken, { discount: 0, tip: 3 })
    expect(edited.status).toBe(200)
    const check = await as(a).get(`/api/admin/sales/${sale.body.id}`)
    expect(Number(check.body.discount)).toBe(10)
    expect(Number(check.body.total)).toBe(33)
  })
})
