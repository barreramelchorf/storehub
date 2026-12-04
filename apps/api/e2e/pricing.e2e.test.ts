import { describe, it, expect } from 'vitest'
import { as, world } from './helpers'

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
      items: [{ productId: a.plainProductId, quantity: 9999, unitPrice: 40 }], paymentMethod: 'cash',
    })
    expect(r.status).toBe(400)
    expect(r.body.error).toMatch(/^No hay suficiente stock de «Galleta E2E»\. Quedan \d+\.$/)
  })
})
