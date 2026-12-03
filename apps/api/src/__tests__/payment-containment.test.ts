import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

vi.mock('@storehub/db', () => ({ db: {} }))

import { publicRoutes } from '../routes/public.js'
import { webhookRoutes } from '../routes/webhooks.js'

describe('contención de pagos en línea SEC-004/006', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('External calls are forbidden during containment'))
  })

  async function paymentApp() {
    const app = Fastify()
    app.addHook('preHandler', async (request) => {
      request.tenant = { id: 'tenant-a', config: {} } as any
    })
    await app.register(publicRoutes)
    await app.register(webhookRoutes)
    return app
  }

  it('no crea un checkout con precios del navegador', async () => {
    const app = await paymentApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/checkout',
      payload: { items: [{ name: 'Producto', quantity: 1, unitPrice: 0.01 }], backUrl: 'https://store.invalid' },
    })

    expect(response.statusCode).toBe(503)
    expect(response.json().code).toBe('PAYMENTS_SECURITY_CONTAINMENT')
    expect(fetch).not.toHaveBeenCalled()
    await app.close()
  })

  it('acusa recibo de pagos sin crear ventas y solicita conciliación manual', async () => {
    const app = await paymentApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/webhooks/mercadopago',
      payload: { type: 'payment', data: { id: 'payment-a' } },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      ok: true,
      reconciliationRequired: true,
      code: 'PAYMENT_RECONCILIATION_REQUIRED',
    })
    expect(fetch).not.toHaveBeenCalled()
    await app.close()
  })

  it('sigue ignorando notificaciones que no son pagos', async () => {
    const app = await paymentApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/webhooks/mercadopago',
      payload: { type: 'merchant_order', data: { id: 'order-a' } },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ ok: true, ignored: true })
    await app.close()
  })
})
