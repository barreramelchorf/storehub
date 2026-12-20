import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { call, as, world } from './helpers'

// AI-2 / AI-6 (security batch L07): ids of ANOTHER store, in the URL or in the body, must be refused and must change
// nothing. Every request below is made by the administrator of store B against rows of store A. After the whole walk
// the database rows of store A are compared with a snapshot taken before it.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PASSWORD = 'E2e-Test-Pass1!'
const sql = postgres(DATABASE_URL, { max: 1 })
const NOPE = '00000000-0000-4000-8000-000000000000'
const tag = Date.now().toString(36)

afterAll(async () => { await sql.end() })

/** One md5 per table that has rows of the store, so any change (even in a column nobody looks at) shows up. */
async function snapshot(tenantId: string): Promise<Record<string, string>> {
  const direct = await sql`
    select table_name from information_schema.columns
    where table_schema = 'public' and column_name = 'tenant_id' and table_name <> 'tenants' order by 1`
  const out: Record<string, string> = {}
  for (const { table_name } of direct) {
    const [r] = await sql.unsafe(
      `select coalesce(md5(string_agg(t::text, '|' order by t::text)), '') as h from "${table_name}" t where tenant_id = $1`, [tenantId]) as any
    out[table_name] = r.h
  }
  const joined: Record<string, string> = {
    modifier_options: 'select t::text as x from modifier_options t join modifier_groups g on g.id = t.group_id where g.tenant_id = $1',
    product_modifier_groups: 'select t::text as x from product_modifier_groups t join modifier_groups g on g.id = t.group_id where g.tenant_id = $1',
    category_modifier_groups: 'select t::text as x from category_modifier_groups t join modifier_groups g on g.id = t.group_id where g.tenant_id = $1',
    campaign_products: 'select t::text as x from campaign_products t join campaigns c on c.id = t.campaign_id where c.tenant_id = $1',
    campaign_categories: 'select t::text as x from campaign_categories t join campaigns c on c.id = t.campaign_id where c.tenant_id = $1',
  }
  for (const [name, q] of Object.entries(joined)) {
    const rows = await sql.unsafe(q, [tenantId]) as any[]
    out[name] = rows.map((r) => r.x).sort().join('|')
  }
  const [t] = await sql`select md5(t::text) as h from tenants t where id = ${tenantId}`
  out.tenants = t.h
  return out
}

describe('ids de otra tienda: se rechazan y no cambian nada', () => {
  const { a, b } = world()
  const attacker = () => as(b)
  const owner = () => as(a)
  let aCategory = '', aProduct = '', aGroup = '', aOption = '', aCampaign = '', aRole = '', aUser = '', aSale = '', aSession = ''
  let bGroup = '', bCategory = '', bProduct = '', bUser = ''
  let before: Record<string, string> = {}

  beforeAll(async () => {
    aCategory = (await owner().post('/api/admin/categories', { name: `Cat A ${tag}` })).body.id
    aProduct = (await owner().post('/api/admin/products', { categoryId: aCategory, name: `Prod A ${tag}`, price: 10, stock: 5 })).body.id
    aGroup = (await owner().post('/api/admin/modifiers', { name: `Grupo A ${tag}` })).body.id
    aOption = (await owner().post(`/api/admin/modifiers/${aGroup}/options`, { name: 'Extra A', price: 10 })).body.id
    expect((await owner().post(`/api/admin/modifiers/${aGroup}/assign`, { productIds: [aProduct] })).status).toBe(200)
    expect((await owner().post(`/api/admin/modifiers/${aGroup}/assign-category`, { categoryIds: [aCategory] })).status).toBe(200)
    const camp = await owner().post('/api/admin/campaigns', {
      name: `Oferta A ${tag}`, type: 'percentage', config: { percent: 10 }, productIds: [aProduct], categoryIds: [aCategory],
    })
    expect(camp.status).toBe(201)
    aCampaign = camp.body.id
    const roles = (await owner().get('/api/admin/roles')).body
    aRole = roles.find((r: any) => r.name === 'cajero').id
    aUser = a.cashierId

    // A cash session and a sale in A, so the walk has real ids for those routes too.
    const open = await owner().post('/api/admin/cash-session/open', { openingFloat: 0 })
    aSession = open.body.id ?? (await owner().get('/api/admin/cash-session/current')).body?.id
    const sale = await owner().post('/api/admin/sales', {
      items: [{ productId: a.plainProductId, quantity: 1, unitPrice: 40 }], paymentMethod: 'cash',
    })
    aSale = sale.body.id

    bGroup = (await attacker().post('/api/admin/modifiers', { name: `Grupo B ${tag}` })).body.id
    bCategory = b.categoryId
    bProduct = b.productId
    bUser = b.cashierId
    before = await snapshot(a.id)
  })

  it('los datos de prueba existen', () => {
    for (const id of [aCategory, aProduct, aGroup, aOption, aCampaign, aRole, aSale]) expect(id).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('extras: ninguna ruta con el id de un extra, grupo, producto o categoría de A funciona desde B', async () => {
    const calls: Array<[string, string, unknown?]> = [
      ['PUT', `/api/admin/modifiers/options/${aOption}`, { price: 0 }],
      ['DELETE', `/api/admin/modifiers/options/${aOption}`],
      ['PUT', `/api/admin/modifiers/${aGroup}`, { name: 'hackeado', active: false }],
      ['DELETE', `/api/admin/modifiers/${aGroup}`],
      ['POST', `/api/admin/modifiers/${aGroup}/options`, { name: 'inyectado', price: 1 }],
      ['POST', `/api/admin/modifiers/${aGroup}/assign`, { productIds: [bProduct] }],
      ['POST', `/api/admin/modifiers/${aGroup}/assign-category`, { categoryIds: [bCategory] }],
      ['DELETE', `/api/admin/modifiers/${aGroup}/assign/${aProduct}`],
      ['DELETE', `/api/admin/modifiers/${aGroup}/assign-category/${aCategory}`],
      ['GET', `/api/admin/products/${aProduct}/modifiers`],
      ['GET', `/api/admin/categories/${aCategory}/modifiers`],
    ]
    for (const [method, path, body] of calls) {
      const r = await call(method, path, { slug: b.slug, token: b.adminToken, body })
      expect(r.status, `${method} ${path}`).toBe(404)
      expect(JSON.stringify(r.body), `${method} ${path}`).not.toMatch(/uuid|syntax|violates/i)
    }
  })

  it('extras: un grupo propio no puede enlazarse a productos o categorías de A (ni mezclados con los propios)', async () => {
    const bad: Array<[string, unknown]> = [
      [`/api/admin/modifiers/${bGroup}/assign`, { productIds: [aProduct] }],
      [`/api/admin/modifiers/${bGroup}/assign`, { productIds: [bProduct, aProduct] }],
      [`/api/admin/modifiers/${bGroup}/assign`, { productIds: [NOPE] }],
      [`/api/admin/modifiers/${bGroup}/assign`, { productIds: ['no-es-uuid'] }],
      [`/api/admin/modifiers/${bGroup}/assign-category`, { categoryIds: [aCategory] }],
      [`/api/admin/modifiers/${bGroup}/assign-category`, { categoryIds: [bCategory, aCategory] }],
      [`/api/admin/modifiers/${bGroup}/assign-category`, { categoryIds: [NOPE] }],
    ]
    for (const [path, body] of bad) {
      const r = await attacker().post(path, body)
      expect(r.status, `${path} ${JSON.stringify(body)}`).toBe(400)
      expect(r.body.error).toMatch(/ya no existe en tu tienda/)
    }
    // Nothing was linked, not even the own product of the mixed request.
    const links = await sql`select count(*)::int as n from product_modifier_groups where group_id = ${bGroup}`
    const catLinks = await sql`select count(*)::int as n from category_modifier_groups where group_id = ${bGroup}`
    expect(links[0].n).toBe(0)
    expect(catLinks[0].n).toBe(0)
  })

  it('extras: el POS de A no ve nada de B aunque un enlace cruzado viejo exista en la base', async () => {
    // A leftover row from before the fix: B's group linked to A's product. It must be ignored on read.
    await sql`insert into product_modifier_groups (product_id, group_id) values (${aProduct}, ${bGroup})`
    try {
      const r = await owner().get(`/api/admin/products/${aProduct}/modifiers`)
      expect(r.status).toBe(200)
      expect(r.body.map((g: any) => g.id)).toEqual([aGroup])
      const pub = await call('GET', `/api/public/products/${aProduct}/modifiers`, { slug: a.slug })
      expect(pub.body.map((g: any) => g.id)).toEqual([aGroup])
    } finally {
      await sql`delete from product_modifier_groups where product_id = ${aProduct} and group_id = ${bGroup}`
    }
  })

  it('productos: categoría de otra tienda o inexistente en el cuerpo da 400; el producto de A no se toca', async () => {
    for (const categoryId of [aCategory, NOPE]) {
      const create = await attacker().post('/api/admin/products', { categoryId, name: 'Robo', price: 1, stock: 1 })
      expect(create.status).toBe(400)
      expect(create.body.error).toBe('Elige una categoría válida.')
      const edit = await attacker().put(`/api/admin/products/${bProduct}`, { categoryId })
      expect(edit.status).toBe(400)
    }
    const stillB = await attacker().get(`/api/admin/products/${bProduct}`)
    expect(stillB.body.categoryId).toBe(bCategory)
    for (const [method, path, body] of [
      ['GET', `/api/admin/products/${aProduct}`], ['PUT', `/api/admin/products/${aProduct}`, { name: 'hackeado' }],
      ['DELETE', `/api/admin/products/${aProduct}`], ['PUT', `/api/admin/categories/${aCategory}`, { name: 'x' }],
      ['DELETE', `/api/admin/categories/${aCategory}`],
    ] as Array<[string, string, unknown?]>) {
      const r = await call(method, path, { slug: b.slug, token: b.adminToken, body })
      expect(r.status, `${method} ${path}`).toBe(404)
    }
  })

  it('campañas: productos o categorías de otra tienda en el cuerpo dan 400; las campañas de A no se tocan', async () => {
    const base = { name: 'Robo', type: 'percentage', config: { percent: 50 } }
    expect((await attacker().post('/api/admin/campaigns', { ...base, productIds: [aProduct], categoryIds: [] })).status).toBe(400)
    expect((await attacker().post('/api/admin/campaigns', { ...base, productIds: [], categoryIds: [aCategory] })).status).toBe(400)
    expect((await attacker().post('/api/admin/campaigns', { ...base, productIds: [NOPE], categoryIds: [] })).status).toBe(400)
    const own = await attacker().post('/api/admin/campaigns', { ...base, productIds: [bProduct], categoryIds: [bCategory] })
    expect(own.status).toBe(201)
    const ownId = own.body.id
    const bad = await attacker().put(`/api/admin/campaigns/${ownId}`, { ...base, productIds: [aProduct], categoryIds: [] })
    expect(bad.status).toBe(400)
    const links = await sql`select count(*)::int as n from campaign_products where campaign_id = ${ownId}`
    expect(links[0].n).toBe(1) // the own product it had stays
    expect((await attacker().put(`/api/admin/campaigns/${aCampaign}`, { ...base, productIds: [], categoryIds: [] })).status).toBe(404)
    expect((await attacker().del(`/api/admin/campaigns/${aCampaign}`)).status).toBe(404)
    await sql`delete from campaigns where id = ${ownId}`
  })

  it('usuarios: el rol de otra tienda, inventado o mal escrito da 400 «Elige un rol válido.»; nunca 500', async () => {
    const stamp = `${tag}${Math.random().toString(36).slice(2, 6)}`
    for (const roleId of [aRole, NOPE, 'no-es-uuid']) {
      const create = await attacker().post('/api/admin/users', { email: `x-${stamp}@cross-test.invalid`, password: PASSWORD, roleId })
      expect(create.status, String(roleId)).toBe(400)
      expect(create.body.error).toBe('Elige un rol válido.')
      const edit = await attacker().put(`/api/admin/users/${bUser}`, { roleId })
      expect(edit.status, String(roleId)).toBe(400)
      expect(edit.body.error).toBe('Elige un rol válido.')
    }
    const created = await sql`select count(*)::int as n from users where email like ${'x-' + stamp + '%'}`
    expect(created[0].n).toBe(0)
    const stillRole = await sql`select r.tenant_id from users u join roles r on r.id = u.role_id where u.id = ${bUser}`
    expect(stillRole[0].tenant_id).toBe(b.id)
    for (const [method, path] of [
      ['PUT', `/api/admin/users/${aUser}`], ['DELETE', `/api/admin/users/${aUser}`], ['POST', `/api/admin/users/${aUser}/reactivate`],
    ]) {
      const r = await call(method, path, { slug: b.slug, token: b.adminToken, body: { email: 'otro@cross-test.invalid' } })
      expect(r.status, `${method} ${path}`).toBe(404)
    }
  })

  it('el resto de rutas con :id (ventas, caja, lealtad, documentos) responden 404 con el token de B', async () => {
    const calls: Array<[string, string, unknown?]> = [
      ['GET', `/api/admin/sales/${aSale}`],
      ['DELETE', `/api/admin/sales/${aSale}`, { reason: 'x' }],
      ['POST', `/api/admin/sales/${aSale}/request-delete`, { reason: 'x' }],
      ['POST', `/api/admin/sales/${aSale}/approve`, { status: 'approved' }],
      ['PATCH', `/api/admin/sales/${aSale}`, { tip: 5 }],
      ['POST', `/api/admin/cash-session/${aSession}/reopen`],
      ['POST', `/api/admin/cash-movements/${aSession}/void`, { reason: 'motivo de prueba' }],
      ['GET', `/api/admin/loyalty/cards/${NOPE}`],
      ['POST', `/api/admin/loyalty/cards/${NOPE}/void`, {}],
      ['POST', `/api/admin/loyalty/cards/${NOPE}/block`],
      ['POST', `/api/admin/loyalty/cards/${NOPE}/unblock`],
      ['POST', `/api/admin/loyalty/cards/${NOPE}/adjust`, { points: 1, note: 'x' }],
      ['DELETE', `/api/admin/loyalty/cards/${NOPE}`],
      ['PUT', `/api/admin/loyalty/programs/${NOPE}`, {}],
      ['GET', `/api/admin/loyalty/campaigns/${NOPE}`],
      ['POST', `/api/admin/loyalty/campaigns/${NOPE}/cancel`],
      ['PUT', `/api/admin/documents/${NOPE}`, { name: 'x' }],
      ['DELETE', `/api/admin/documents/${NOPE}`],
    ]
    for (const [method, path, body] of calls) {
      const r = await call(method, path, { slug: b.slug, token: b.adminToken, body })
      // PUT /loyalty/programs and PATCH /sales need a valid body first: a 400 there is also a refusal, never a success.
      expect([400, 404], `${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`).toContain(r.status)
      expect(JSON.stringify(r.body)).not.toMatch(/violates|syntax|constraint/i)
    }
    const sale = await owner().get(`/api/admin/sales/${aSale}`)
    expect(sale.body.status).toBe('approved')
  })

  it('un guardado sin ningún campo responde 400, no 500 con texto de la base', async () => {
    for (const path of [`/api/admin/users/${bUser}`, `/api/admin/products/${bProduct}`, `/api/admin/categories/${bCategory}`, `/api/admin/documents/${NOPE}`]) {
      const r = await attacker().put(path, {})
      expect(r.status, path).toBe(400)
      expect(r.body.error).toBe('No hay cambios que guardar.')
    }
  })

  it('la prueba de arriba no cambió ni una fila de la tienda A', async () => {
    expect(await snapshot(a.id)).toEqual(before)
  })

  describe('lo legítimo sigue funcionando', () => {
    it('el cajero de A ve los extras de su producto y vende con ellos en el POS', async () => {
      const mods = await as(a, 'cashier').get(`/api/admin/products/${a.productId}/modifiers`)
      expect(mods.status).toBe(200)
      const options = mods.body.flatMap((g: any) => g.options)
      expect(options.map((o: any) => o.id)).toContain(a.extraId)
      const list = await as(a, 'cashier').get('/api/admin/products')
      expect(list.body.items.find((p: any) => p.id === a.productId).hasModifiers).toBe(true)

      const sale = await as(a, 'cashier').post('/api/admin/sales', {
        items: [{ productId: a.productId, quantity: 1, unitPrice: a.productPrice + a.extraPrice,
          modifiers: [{ id: a.extraId, name: 'Shot extra', price: a.extraPrice, quantity: 1 }] }],
        paymentMethod: 'cash',
      })
      expect(sale.status).toBe(201)
      expect(Number(sale.body.total)).toBe(a.productPrice + a.extraPrice)
    })

    it('el cajero de A ve las extras de una categoría de A', async () => {
      const r = await as(a, 'cashier').get(`/api/admin/categories/${aCategory}/modifiers`)
      expect(r.status).toBe(200)
      expect(r.body).toEqual([aGroup])
    })

    it('el administrador de A edita, enlaza y desenlaza sus propios extras', async () => {
      const put = await owner().put(`/api/admin/modifiers/options/${aOption}`, { price: 12 })
      expect(put.status).toBe(200)
      expect(Number(put.body.price)).toBe(12)
      const prod = await owner().post('/api/admin/products', { categoryId: aCategory, name: `Otro A ${tag}`, price: 3, stock: 1 })
      expect(prod.status).toBe(201)
      expect((await owner().post(`/api/admin/modifiers/${aGroup}/assign`, { productIds: [prod.body.id] })).status).toBe(200)
      expect((await owner().del(`/api/admin/modifiers/${aGroup}/assign/${prod.body.id}`)).status).toBe(200)
      expect((await owner().del(`/api/admin/modifiers/${aGroup}/assign-category/${aCategory}`)).status).toBe(200)
      expect((await owner().post(`/api/admin/modifiers/${aGroup}/assign-category`, { categoryIds: [aCategory] })).status).toBe(200)
      const mv = await owner().put(`/api/admin/products/${prod.body.id}`, { categoryId: a.categoryId })
      expect(mv.status).toBe(200)
      const camp = await owner().put(`/api/admin/campaigns/${aCampaign}`, {
        name: 'Oferta A', type: 'percentage', config: { percent: 15 }, productIds: [aProduct], categoryIds: [],
      })
      expect(camp.status).toBe(200)
      const user = await owner().post('/api/admin/users', { email: `ok-${tag}@cross-test.invalid`, password: PASSWORD, roleId: aRole })
      expect(user.status).toBe(201)
      expect((await owner().put(`/api/admin/users/${user.body.id}`, { roleId: aRole })).status).toBe(200)
    })
  })

  describe('lectura de extras con permiso', () => {
    it('un usuario sin inventory.view, inventory.manage ni sales.create recibe 403 en las dos lecturas', async () => {
      const [role] = await sql`insert into roles (tenant_id, name, permissions) values (${a.id}, ${'solo-lealtad-' + tag}, ${sql.json(['loyalty.scan'])}) returning id`
      const email = `solo-${tag}@cross-test.invalid`
      const created = await owner().post('/api/admin/users', { email, password: PASSWORD, roleId: role.id })
      expect(created.status).toBe(201)
      const login = await call('POST', '/api/auth/login', { slug: a.slug, body: { email, password: PASSWORD } })
      expect(login.status).toBe(200)
      const token = login.body.accessToken
      const mustChange = await call('GET', `/api/admin/products/${a.productId}/modifiers`, { slug: a.slug, token })
      expect(mustChange.status).toBe(403)
      const cat = await call('GET', `/api/admin/categories/${a.categoryId}/modifiers`, { slug: a.slug, token })
      expect(cat.status).toBe(403)
    })
  })
})
