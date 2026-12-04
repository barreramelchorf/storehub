import { describe, it, expect } from 'vitest'
import { as, call, world } from './helpers'

describe('aislamiento entre tiendas', () => {
  it('un token de la tienda A usado en la tienda B recibe 403', async () => {
    const { a, b } = world()
    for (const path of ['/api/admin/products', '/api/admin/sales', '/api/admin/users', '/api/admin/loyalty/cards']) {
      const r = await call('GET', path, { slug: b.slug, token: a.adminToken })
      expect(r.status, path).toBe(403)
      expect(r.body.error).toBe('No tienes acceso a esta tienda')
    }
  })

  it('lo mismo con el token del cajero y con escrituras', async () => {
    const { a, b } = world()
    const sale = await call('POST', '/api/admin/sales', {
      slug: b.slug, token: a.cashierToken,
      body: { items: [{ productId: b.productId, quantity: 1, unitPrice: b.productPrice }], paymentMethod: 'cash' },
    })
    expect(sale.status).toBe(403)
    const charge = await call('POST', '/api/admin/point/charge', { slug: b.slug, token: a.cashierToken, body: { amount: 10 } })
    expect(charge.status).toBe(403)
  })

  it('sin token es 401', async () => {
    const { a } = world()
    const r = await call('GET', '/api/admin/products', { slug: a.slug })
    expect(r.status).toBe(401)
  })

  it('el admin de A no ve ni vende productos de B desde su propia tienda', async () => {
    const { a, b } = world()
    const get = await as(a).get(`/api/admin/products/${b.productId}`)
    expect(get.status).toBe(404)

    const sale = await as(a).post('/api/admin/sales', {
      items: [{ productId: b.productId, quantity: 1, unitPrice: b.productPrice }], paymentMethod: 'cash',
    })
    expect(sale.status).toBe(400)
    expect(sale.body.error).toContain('ya no está disponible')

    const products = await as(a).get('/api/admin/products')
    const ids = products.body.items.map((p: any) => p.id)
    expect(ids).not.toContain(b.productId)
  })

  it('un extra de B no se puede usar en una venta de A', async () => {
    const { a, b } = world()
    const sale = await as(a).post('/api/admin/sales', {
      items: [{
        productId: a.productId, quantity: 1, unitPrice: a.productPrice + b.extraPrice,
        modifiers: [{ id: b.extraId, name: 'Shot extra', price: b.extraPrice, quantity: 1 }],
      }],
      paymentMethod: 'cash',
    })
    expect(sale.status).toBe(400)
    expect(sale.body.error).toContain('ya no está disponible')
  })

  it('el admin de A no puede usar «Entregar tarjeta» en la tienda B', async () => {
    const { a, b } = world()
    const r = await call('POST', '/api/admin/loyalty/cards/00000000-0000-0000-0000-000000000000/handoff', {
      slug: b.slug, token: a.adminToken, body: {},
    })
    expect(r.status).toBe(403)
  })
})
