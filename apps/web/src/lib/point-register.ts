// Registers a Point sale after the terminal confirmed payment. The server
// verifies the order with Mercado Pago and is idempotent, so retrying the
// REGISTRATION is safe; the charge itself is never retried (a Point charge is
// final once approved). Retries happen only on transient failures (409
// still-processing, 502 MP unreachable, network errors) — a definitive
// rejection (400 canceled/mismatch/unknown/forged) stops immediately and the
// caller shows the server's message as is, never a cart-editing instruction.
export interface RegisterPointSaleBody {
  orderId: string
  items: Array<{ productId: string; name: string; quantity: number; price: number; modifiers?: any[] }>
  total: number
  discount?: number
  tip?: number
  onBehalfOfUserId?: string
  // Loyalty scan receipts of the cart (stamp when the sale is registered).
  loyaltyCards?: Array<{ token: string; confirmLate?: boolean }>
}

// With the internal flag point_server_order ON only the order id travels: the server registers from the cart it froze at
// charge time (lib/point-server-order.ts), so there is nothing here for a price change or a closed tab to break.
export type RegisterPointSaleRequest = RegisterPointSaleBody | { orderId: string }

export async function registerPointSale(
  apiCall: (url: string, options: Record<string, unknown>) => Promise<any>,
  token: string,
  body: RegisterPointSaleRequest,
  delayMs = 2000,
): Promise<{ ok: boolean; message?: string }> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await apiCall('/api/admin/point/register-sale', { method: 'POST', token, body: JSON.stringify(body) })
      return { ok: true }
    } catch (e: any) {
      const transient = e?.status === undefined || e?.status === 409 || e?.status === 502
      if (!transient) return { ok: false, message: e?.message }
      await new Promise(r => setTimeout(r, delayMs))
    }
  }
  return { ok: false }
}
