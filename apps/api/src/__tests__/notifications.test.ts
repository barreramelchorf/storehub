import { describe, it, expect, vi } from 'vitest'

// Only the pure text/percent helpers are tested here; the queries run in e2e/notifications.e2e.test.ts against Postgres.
vi.mock('@storehub/db', () => ({ db: {}, auditLog: {}, sales: {}, users: {}, notificationSeen: {}, products: {}, pointOrders: {} }))
vi.mock('../lib/point-server-order.js', () => ({ findPointOrder: vi.fn(), registerFrozenPointOrder: vi.fn() }))
import { alertText, discountPercent, describeLines } from '../routes/notifications.js'

const sale = { id: 's1', total: 90, tip: 0, discount: 10, createdAt: new Date() }

describe('avisos de Point de la orden del servidor (L21)', () => {
  it('venta registrada sola: informativo, texto fijo', () => {
    const r = alertText('point_reconciled', { paid: 50, registeredTotal: 50 }, sale)
    expect(r).toEqual({ severity: 'normal', text: 'Se registró sola una venta de Point: la pantalla no alcanzó a registrarla.' })
  })
  it('propina inusual: importante, con el monto y lo habitual', () => {
    const r = alertText('point_tip_unusual', { tip: 500, limit: 200 }, sale)
    expect(r.severity).toBe('high')
    expect(r.text).toBe('Propina inusual: $500.00 (lo habitual es hasta $200.00).')
    expect(alertText('point_tip_unusual', {}, null).text).toBe('Propina inusual.')
  })
  it('cobro sin confirmar: importante, con el monto si lo hay', () => {
    expect(alertText('point_charge_unconfirmed', { total: 150 }, null))
      .toEqual({ severity: 'high', text: 'Cobro sin confirmar de $150.00: Mercado Pago no confirmó el envío a la terminal. Revisa la terminal.' })
    expect(alertText('point_charge_unconfirmed', {}, null).text).toBe('Cobro sin confirmar: Mercado Pago no confirmó el envío a la terminal. Revisa la terminal.')
  })
})

describe('texto de los avisos de Point', () => {
  it('cobro hecho y no registrado: importante, con el monto', () => {
    const r = alertText('point_paid_not_registered', { paidAmount: 1000 }, null, { canRegister: true })
    expect(r.severity).toBe('high')
    expect(r.text).toContain('$1,000.00')
    expect(r.text).toContain('«Registrar venta»')
  })
  it('sin monto no inventa uno', () => {
    expect(alertText('point_paid_not_registered', {}, null).text).not.toContain('$')
  })
  it('sin carrito congelado: dice qué productos registrar en el Punto de Venta', () => {
    expect(alertText('point_paid_not_registered', { paidAmount: 123.5 }, null, { products: '2 × Latte, 1 × Galleta' }))
      .toEqual({ severity: 'high', text: 'Cobro de $123.50 sin venta registrada. Regístrala desde el Punto de Venta con estos productos: 2 × Latte, 1 × Galleta.' })
    expect(alertText('point_paid_not_registered', { paidAmount: 123.5 }, null, { products: null }).text)
      .toBe('Cobro de $123.50 sin venta registrada. Regístrala desde el Punto de Venta; no tenemos el detalle de los productos.')
  })
  it('ya registrada: ya no pide hacer nada', () => {
    const r = alertText('point_paid_not_registered', { paidAmount: 70 }, sale, { canRegister: false })
    expect(r).toEqual({ severity: 'normal', text: 'Se cobró $70.00 en la terminal y la venta no se registró sola. Ya quedó registrada.' })
  })
})

describe('productos de un cobro sin registrar', () => {
  const id = '11111111-1111-4111-8111-111111111111'
  it('usa el nombre guardado o el de la tienda, y avisa del producto que ya no existe', () => {
    const names = new Map([[id, 'Latte']])
    const text = describeLines({ lines: [{ productId: id, quantity: '2' }, { name: 'Galleta', quantity: 1 }, { productId: '22222222-2222-4222-8222-222222222222', quantity: 3 }] }, names)
    expect(text).toBe('2 × Latte, 1 × Galleta, 3 × (producto ya no existe)')
  })
  it('un payload sin líneas o con basura no rompe nada', () => {
    expect(describeLines({}, new Map())).toBeNull()
    expect(describeLines({ lines: [null, 'x', { productId: 5, quantity: 'abc' }] }, new Map())).toBe('(producto ya no existe)')
  })
  it('cobro de menos: dice lo cobrado y el total', () => {
    expect(alertText('point_underpaid', { paid: 0.01, registeredTotal: 1000, causes: [] }, { ...sale, total: 1000 }).text)
      .toBe('Venta de $1,000.00: se cobró $0.01 y el total era $1,000.00.')
  })
  it('un payload raro no rompe nada', () => {
    expect(alertText('point_underpaid', { paid: 'x' }, null).text).toContain('se cobró menos')
    expect(alertText('otra_cosa', {}, null).text).toBeTruthy()
  })
})

describe('porcentaje del descuento', () => {
  it('usa el de la auditoría si viene', () => expect(discountPercent({ percent: 12.34 }, 5, sale)).toBe(12.3))
  it('si falta, lo calcula con la venta (10 de 100 = 10%)', () => expect(discountPercent({}, 10, sale)).toBe(10))
  it('la propina no cuenta como parte de la venta', () => expect(discountPercent({}, 10, { ...sale, total: 95, tip: 5 })).toBe(10))
  it('sin venta o con base 0, no inventa un porcentaje', () => {
    expect(discountPercent({}, 10, null)).toBeNull()
    expect(discountPercent({}, 10, { ...sale, total: 0, discount: 0 })).toBeNull()
  })
})
