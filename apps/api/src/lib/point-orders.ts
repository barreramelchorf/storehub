/**
 * Server-side verification of Mercado Pago Point orders (SEC-005).
 *
 * register-sale used to trust the browser: any authenticated cashier could
 * register an approved card sale from arbitrary client data. Before writing
 * the sale we now fetch the order from Mercado Pago with the tenant's own
 * access token (which also scopes the lookup to the tenant's MP account) and
 * require an approved payment that covers the sale total.
 *
 * Mercado Pago can take a moment to report the final state, so a
 * "still processing" answer is retried briefly — never rejected outright.
 * With POINT_MOCK=true (staging) the in-memory simulator answers instead.
 */

import { pointMockEnabled, getMockOrder } from './point-mock.js'

export type PointVerification =
  | { ok: true; amount: number }
  | { ok: false; reason: 'not_found' | 'rejected' | 'pending' | 'amount_mismatch' | 'unavailable' }

const MP_ORDERS_URL = 'https://api.mercadopago.com/v1/orders'
const VERIFY_ATTEMPTS = 3
const VERIFY_RETRY_DELAY_MS = 500

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// Underpaid (by more than the cent tolerance) is the only amount problem that
// rejects the sale. An approved payment HIGHER than the sale total is real
// money already collected (e.g. a tip prompt on the device); rejecting it
// would leave an unrecorded paid sale, so the caller records the difference.
function isUnderpaid(paid: unknown, expected: number): boolean {
  const n = Number(paid)
  if (!Number.isFinite(n)) return true
  return Math.round(n * 100) < Math.round(expected * 100)
}

function isApproved(orderStatus: unknown, paymentStatus: unknown): boolean {
  return orderStatus === 'processed' || paymentStatus === 'processed' || paymentStatus === 'approved'
}

function isRejected(orderStatus: unknown, paymentStatus: unknown): boolean {
  return orderStatus === 'canceled' || orderStatus === 'expired'
    || paymentStatus === 'rejected' || paymentStatus === 'cancelled' || paymentStatus === 'canceled'
}

export async function verifyPointOrder(args: {
  orderId: string
  accessToken?: string
  terminalId?: string
  expectedTotal: number
}): Promise<PointVerification> {
  const { orderId, accessToken, terminalId, expectedTotal } = args

  // Staging simulator: same checks, no network and no real credentials.
  if (pointMockEnabled()) {
    const mock = getMockOrder(orderId)
    if (!mock) return { ok: false, reason: 'not_found' }
    if (mock.status === 'canceled') return { ok: false, reason: 'rejected' }
    if (mock.paymentStatus !== 'processed') return { ok: false, reason: 'pending' }
    if (isUnderpaid(mock.amount, expectedTotal)) return { ok: false, reason: 'amount_mismatch' }
    return { ok: true, amount: Number(mock.amount) }
  }

  if (!accessToken) return { ok: false, reason: 'unavailable' }

  for (let attempt = 1; attempt <= VERIFY_ATTEMPTS; attempt++) {
    let status: number
    let data: any
    try {
      const res = await fetch(`${MP_ORDERS_URL}/${orderId}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      })
      status = res.status
      data = await res.json().catch(() => null)
    } catch {
      return { ok: false, reason: 'unavailable' }
    }

    // 404 with the tenant's token means the order does not exist in this MP
    // account (forged id, or an order belonging to another tenant's account).
    if (status === 404) return { ok: false, reason: 'not_found' }
    if (status < 200 || status >= 300) return { ok: false, reason: 'unavailable' }

    const payment = data?.transactions?.payments?.[0]
    const orderStatus = data?.status
    const paymentStatus = payment?.status

    if (isApproved(orderStatus, paymentStatus)) {
      // When MP reports the terminal, it must be the tenant's own terminal.
      const orderTerminal = data?.config?.point?.terminal_id
      if (terminalId && orderTerminal && orderTerminal !== terminalId) {
        return { ok: false, reason: 'not_found' }
      }
      const paid = payment?.paid_amount ?? payment?.amount
      if (isUnderpaid(paid, expectedTotal)) return { ok: false, reason: 'amount_mismatch' }
      return { ok: true, amount: Number(paid) }
    }

    if (isRejected(orderStatus, paymentStatus)) return { ok: false, reason: 'rejected' }

    // Still processing — MP may lag; retry briefly before reporting pending.
    if (attempt < VERIFY_ATTEMPTS) await sleep(VERIFY_RETRY_DELAY_MS)
  }

  return { ok: false, reason: 'pending' }
}
