import { describe, expect, it, vi } from 'vitest'
import { registerPointSale } from '../point-register'

// Guards the rule "a Point charge is final": after the terminal approves the
// payment, the POS may retry the REGISTRATION on transient failures, but it
// must never retry the charge, and a definitive rejection must surface the
// server's message as is — never a cart-editing instruction that would invite
// charging the customer twice.

function failingApi(error: any) {
  return vi.fn().mockRejectedValue(error)
}

const body = { orderId: 'order-1', items: [{ productId: 'p', name: 'Latte', quantity: 1, price: 100 }], total: 100 }

describe('registerPointSale (el cobro Point es final)', () => {
  it('un rechazo definitivo (400) no reintenta y devuelve el mensaje del servidor tal cual', async () => {
    const api = failingApi({ status: 400, message: 'El cobro sí se hizo en la terminal. No vuelvas a cobrar: avísale al administrador para registrar la venta.' })

    const result = await registerPointSale(api, 'tok', body, 0)

    expect(api).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ ok: false, message: 'El cobro sí se hizo en la terminal. No vuelvas a cobrar: avísale al administrador para registrar la venta.' })
  })

  it('reintenta el registro (no el cobro) en 409 y 502 hasta que el servidor confirma', async () => {
    const api = vi.fn()
      .mockRejectedValueOnce({ status: 409, message: 'pending' })
      .mockRejectedValueOnce({ status: 502, message: 'unavailable' })
      .mockResolvedValueOnce({ ok: true, saleId: 's1' })

    const result = await registerPointSale(api, 'tok', body, 0)

    expect(api).toHaveBeenCalledTimes(3)
    expect(result).toEqual({ ok: true })
  })

  it('un error de red (sin status) es transitorio y se reintenta', async () => {
    const api = vi.fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({ ok: true, saleId: 's1' })

    const result = await registerPointSale(api, 'tok', body, 0)

    expect(api).toHaveBeenCalledTimes(2)
    expect(result).toEqual({ ok: true })
  })

  it('tras 5 fallos transitorios se rinde sin mensaje (el POS muestra el aviso genérico de pago acreditado)', async () => {
    const api = failingApi({ status: 502, message: 'unavailable' })

    const result = await registerPointSale(api, 'tok', body, 0)

    expect(api).toHaveBeenCalledTimes(5)
    expect(result).toEqual({ ok: false })
  })
})
