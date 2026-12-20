import type { FastifyInstance } from 'fastify'
import { db, sales, saleItems, products, cashSessions, auditLog } from '@storehub/db'
import { eq, and, sql } from 'drizzle-orm'
import type { FastifyReply } from 'fastify'
import { authenticate } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'
import crypto from 'crypto'
import { pointMockEnabled, createMockOrder, getMockOrder, resolveMockOrder, cancelMockOrder } from '../lib/point-mock.js'
import { verifyPointOrder } from '../lib/point-orders.js'
import { priceSaleItems, applyActiveCampaigns, checkSaleQuantities } from '../lib/sale-pricing.js'
import { POINT_ORDER_ID_PATTERN, MAX_LINE_QUANTITY } from '@storehub/schemas'
import { parseSaleCards, applyRewardUnits } from '../lib/loyalty/pos-logic.js'
import { linkSaleCards } from '../lib/loyalty/pos.js'
import { stepTimer, warnIfSlowSteps } from '../lib/slow-log.js'

const PAID_NOT_REGISTERED_ERROR = 'El cobro sí se hizo en la terminal. No vuelvas a cobrar: avísale al administrador para registrar la venta.'
const INVALID_ORDER_ERROR = 'La orden de pago no es válida.'

// A Point order id is only ever a letter/digit/"_"/"-" string of 1-64 characters (see POINT_ORDER_ID_PATTERN). It is
// checked, never normalized: "ORD#a" and "ORD" are the same order for Mercado Pago but different strings for the
// unique index, so "fixing" the first into the second would hide the problem instead of refusing it.
function validPointOrderId(value: unknown): value is string {
  return typeof value === 'string' && POINT_ORDER_ID_PATTERN.test(value)
}

// Same answers for every way a verification can fail, whether the cart was valid or not.
function replyForFailedVerification(reply: FastifyReply, reason: string) {
  switch (reason) {
    case 'pending':
      return reply.code(409).send({ error: 'El pago aún se está procesando. Espera unos segundos y vuelve a intentarlo.', code: 'POINT_ORDER_PENDING' })
    case 'rejected':
      return reply.code(400).send({ error: 'El pago fue cancelado o rechazado en la terminal.' })
    case 'amount_mismatch':
      return reply.code(400).send({ error: 'El monto cobrado no coincide con el total de la venta. Avísale al administrador.' })
    case 'unavailable':
      return reply.code(502).send({ error: 'No pudimos verificar el pago con Mercado Pago. Espera unos segundos y vuelve a intentarlo.' })
    default:
      return reply.code(400).send({ error: 'No encontramos la orden de pago en Mercado Pago. Si el cobro sí se realizó, avísale al administrador.' })
  }
}

// What the admin needs to register by hand a sale whose cart could not be read: the order id, what was paid and the
// lines as the browser sent them (ids and quantities only, truncated). One row per order: retries do not add more.
async function auditPaidOrderNotRegistered(args: {
  tenantId: string; userId: string; orderId: string; reason: string; detail?: string; paidAmount?: number; body: any
}) {
  const { tenantId, userId, orderId, reason, detail, paidAmount, body } = args
  const already = await db.query.auditLog.findFirst({
    where: (a, { eq, and }) => and(eq(a.tenantId, tenantId), eq(a.eventType, 'point_paid_not_registered'), eq(a.entityId, orderId)),
  })
  if (already) return
  const lines = Array.isArray(body?.items) ? body.items.slice(0, 50).map((i: any) => ({
    productId: String(i?.productId ?? '').slice(0, 40),
    quantity: String(i?.quantity ?? '').slice(0, 20),
  })) : []
  await db.insert(auditLog).values({
    tenantId, userId, eventType: 'point_paid_not_registered', entityType: 'point_order', entityId: orderId,
    payload: { orderId, reason, detail, paidAmount, lines, clientTotal: String(body?.total ?? '').slice(0, 20), tip: String(body?.tip ?? '').slice(0, 20) },
  })
}

export async function pointRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  // Create a Point order (sends payment to terminal)
  app.post('/api/admin/point/charge', { preHandler: requirePermission('sales.create') }, async (request, reply) => {
    const { amount, description, items } = request.body as { amount: number; description?: string; items?: any[] }
    if (!amount || amount <= 0) return reply.code(400).send({ error: 'amount is required and must be positive' })

    // Staging simulator
    if (pointMockEnabled()) {
      const { orderId, status } = createMockOrder(amount)
      request.log.info({ orderId, amount }, '[point-mock] Order created (simulator)')
      return { orderId, status, externalReference: `mock-${orderId}`, items }
    }

    const config = request.tenant.config as any
    const accessToken = config?.payments?.pointAccessToken
    const terminalId = config?.payments?.pointTerminalId

    if (!accessToken || !terminalId) {
      return reply.code(400).send({ error: 'Terminal Point no configurada. Agrega el Access Token y Terminal ID en Configuración → Pagos.' })
    }

    const externalReference = `pos-${crypto.randomUUID().slice(0, 8)}`
    try {
      const res = await fetch('https://api.mercadopago.com/v1/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${accessToken}`,
          'X-Idempotency-Key': crypto.randomUUID(),
        },
        body: JSON.stringify({
          type: 'point',
          external_reference: `pos-${crypto.randomUUID().slice(0, 8)}`,
          expiration_time: 'PT5M',
          transactions: { payments: [{ amount: amount.toFixed(2) }] },
          config: {
            point: { terminal_id: terminalId, print_on_terminal: 'no_ticket' },
            payment_method: { default_type: 'credit_card' },
          },
          description: description ?? 'Venta POS',
        }),
      })

      const data = await res.json()
      if (!res.ok) {
        request.log.error({ status: res.status, data }, '[point] Failed to create order')
        return reply.code(400).send({ error: data.message ?? 'Error al enviar cobro a la terminal' })
      }

      request.log.info({ orderId: data.id, terminalId, amount }, '[point] Order sent to terminal')
      return { orderId: data.id, status: data.status, externalReference, items }
    } catch (e: any) {
      request.log.error({ error: e.message }, '[point] Error creating order')
      return reply.code(500).send({ error: 'Error de conexión con Mercado Pago' })
    }
  })

  // Poll order status
  app.get('/api/admin/point/status/:orderId', { preHandler: requirePermission('sales.create') }, async (request, reply) => {
    const { orderId } = request.params as { orderId: string }
    if (!validPointOrderId(orderId)) return reply.code(400).send({ error: INVALID_ORDER_ERROR })

    // Staging simulator
    if (pointMockEnabled()) {
      const mock = getMockOrder(orderId)
      if (!mock) return reply.code(400).send({ error: 'Order not found' })
      return mock
    }

    const config = request.tenant.config as any
    const accessToken = config?.payments?.pointAccessToken
    if (!accessToken) return reply.code(400).send({ error: 'MP not configured' })

    try {
      const res = await fetch(`https://api.mercadopago.com/v1/orders/${encodeURIComponent(orderId)}`, {
        headers: { 'Authorization': `Bearer ${accessToken}` },
      })
      const data = await res.json()
      if (!res.ok) return reply.code(400).send({ error: 'Order not found' })

      return {
        status: data.status,
        statusDetail: data.status_detail,
        paymentStatus: data.transactions?.payments?.[0]?.status,
        amount: data.transactions?.payments?.[0]?.paid_amount ?? data.transactions?.payments?.[0]?.amount,
      }
    } catch {
      return reply.code(500).send({ error: 'Error checking status' })
    }
  })

  // Cancel a Point order
  app.post('/api/admin/point/cancel/:orderId', { preHandler: requirePermission('sales.create') }, async (request, reply) => {
    const { orderId } = request.params as { orderId: string }
    if (!validPointOrderId(orderId)) return reply.code(400).send({ error: INVALID_ORDER_ERROR })

    // Staging simulator
    if (pointMockEnabled()) {
      cancelMockOrder(orderId)
      return { status: 'canceled' }
    }

    const config = request.tenant.config as any
    const accessToken = config?.payments?.pointAccessToken
    if (!accessToken) return reply.code(400).send({ error: 'MP not configured' })

    try {
      const res = await fetch(`https://api.mercadopago.com/v1/orders/${encodeURIComponent(orderId)}/cancel`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${accessToken}`,
          'X-Idempotency-Key': crypto.randomUUID(),
        },
      })
      const data = await res.json()
      return { status: data.status ?? 'canceled' }
    } catch {
      return reply.code(500).send({ error: 'Error canceling order' })
    }
  })

  // [Simulator only] Manually resolve a mock order as paid or canceled
  app.post('/api/admin/point/mock-resolve/:orderId', { preHandler: requirePermission('sales.create') }, async (request, reply) => {
    if (!pointMockEnabled()) return reply.code(404).send({ error: 'Not found' })
    const { orderId } = request.params as { orderId: string }
    if (!validPointOrderId(orderId)) return reply.code(400).send({ error: INVALID_ORDER_ERROR })
    const { outcome } = request.body as { outcome: 'paid' | 'canceled' }
    if (outcome !== 'paid' && outcome !== 'canceled') return reply.code(400).send({ error: 'outcome must be paid or canceled' })
    const ok = resolveMockOrder(orderId, outcome)
    if (!ok) return reply.code(400).send({ error: 'Order not found' })
    return { ok: true, outcome }
  })

  // Expose whether the mock is active (so the POS can show test controls)
  app.get('/api/admin/point/mock-status', async () => {
    return { mockEnabled: pointMockEnabled() }
  })

  // Get polling interval (so frontend knows how often to poll)
  app.get('/api/admin/point/config', async () => {
    return { pollingInterval: Number(process.env.POINT_POLLING_INTERVAL ?? '3000') }
  })

  // Register sale after Point payment is confirmed (called from frontend after polling)
  app.post('/api/admin/point/register-sale', { preHandler: requirePermission('sales.create') }, async (request, reply) => {
    const timer = stepTimer() // per-step times, logged only when the registration is slow (> 1 s)
    const rawBody = (request.body && typeof request.body === 'object' ? request.body : {}) as any
    const { orderId, items, total, discount, onBehalfOfUserId, loyaltyCards } = rawBody as {
      orderId: string; items: Array<{ productId: string; name: string; quantity: number; price: number; modifiers?: any[] }>
      total: number; discount?: number; onBehalfOfUserId?: string
      loyaltyCards?: Array<{ token: string; confirmLate?: boolean }>
    }
    // A tip that is not a finite number would make the expected total infinite and a paid order unregistrable.
    const tip = Number.isFinite(Number(rawBody.tip)) ? Number(rawBody.tip) : 0

    // SEC-005/DC-5: the order id must have the exact shape Mercado Pago uses. The browser got it from our own
    // /charge answer, so a malformed one never comes from the POS: refuse it, and leave a trace in case money moved.
    if (!validPointOrderId(orderId)) {
      request.log.warn({ orderId: String(orderId).slice(0, 80) }, '[point] register-sale rejected: malformed orderId')
      await db.insert(auditLog).values({
        tenantId: request.tenant.id, userId: request.user.id, eventType: 'point_register_rejected', entityType: 'point_order',
        entityId: 'invalid', payload: { reason: 'invalid_order_id', orderId: JSON.stringify(orderId ?? null)?.slice(0, 80) },
      })
      return reply.code(400).send({ error: PAID_NOT_REGISTERED_ERROR })
    }
    if (!Array.isArray(items) || !items.length) return reply.code(400).send({ error: 'orderId and items required' })

    // "Cashier on shift" attribution (admin/manager only)
    let effectiveUserId = request.user.id
    if (onBehalfOfUserId && onBehalfOfUserId !== request.user.id) {
      if (!request.user.permissions.includes('users.manage')) {
        return reply.code(403).send({ error: 'No tienes permiso para registrar ventas a nombre de otro usuario' })
      }
      const target = await db.query.users.findFirst({
        where: (u, { eq, and }) => and(eq(u.id, onBehalfOfUserId), eq(u.tenantId, request.tenant.id), eq(u.active, true)),
        with: { role: { columns: { permissions: true } } },
      })
      const targetPerms = (target as any)?.role?.permissions as string[] | undefined
      if (!target || !Array.isArray(targetPerms) || !targetPerms.includes('sales.create')) {
        return reply.code(400).send({ error: 'Cajero inválido' })
      }
      effectiveUserId = onBehalfOfUserId
    }

    // Idempotency: a Point order can only be registered once. The unique index
    // on sales.point_order_id is the hard guarantee; this lookup is the fast path.
    const existing = await db.query.sales.findFirst({
      where: (s, { eq, and }) => and(eq(s.tenantId, request.tenant.id), eq(s.pointOrderId, orderId)),
    })
    if (existing) return { ok: true, saleId: existing.id, duplicate: true }

    const tenantId = request.tenant.id

    // DC-4: quantities and ids are checked before any pricing. A broken cart for an order that WAS paid must not be
    // lost: confirm the payment with Mercado Pago (without an amount to compare, only "is it paid?") and leave an
    // audit row so the admin can register the sale by hand. An unpaid, canceled or unknown order is refused as usual.
    const shape = checkSaleQuantities(items)
    if (!shape.ok) {
      request.log.warn({ orderId, error: shape.error }, '[point] register-sale with an invalid cart')
      const cfg = request.tenant.config as any
      const paid = await verifyPointOrder({ orderId, accessToken: cfg?.payments?.pointAccessToken, terminalId: cfg?.payments?.pointTerminalId, expectedTotal: 0 })
      if (!paid.ok) return replyForFailedVerification(reply, paid.reason)
      await auditPaidOrderNotRegistered({ tenantId, userId: request.user.id, orderId, reason: 'invalid_quantities', detail: shape.error, paidAmount: paid.amount, body: rawBody })
      request.log.error({ orderId, paidAmount: paid.amount }, '[point] PAID order with an invalid cart was NOT registered; admin must register it (audit row point_paid_not_registered)')
      return reply.code(400).send({ error: PAID_NOT_REGISTERED_ERROR })
    }

    // SEC-005: price the sale on the server — product and modifier prices come
    // from the DB, never from the browser. Lenient mode: the terminal charge is
    // final, so stock shortages and items changed mid-sale are registered (and
    // logged) instead of rejected. Only forgery (a product or modifier that
    // doesn't exist or belongs to another tenant) is rejected.
    timer.mark('validar')
    const priced = await priceSaleItems({
      tenantId, items,
      canOverridePrice: false,
      honorOverrides: false,
      lenient: true,
      log: request.log,
    })
    if (!priced.ok) {
      request.log.warn({ orderId, status: priced.status, error: priced.error }, '[point] register-sale rejected by server-side pricing (payment already made)')
      // The cashier already collected the money: never invite a second charge
      // or a cart edit after a paid Point order.
      return reply.code(priced.status).send({ error: PAID_NOT_REGISTERED_ERROR })
    }

    // Campaign discounts are computed on the server too; the POS computes the
    // same discounts client-side only to display them and set the charge amount.
    timer.mark('precio')
    // Loyalty cards: the customer already paid, so a card problem never blocks the sale (lenient: bad receipts,
    // repeated cards and stamp cards beyond the paid units are dropped and logged). A prize the POS applied to the
    // charge is honored here (same calculation as the POS and the normal checkout) so the amounts match.
    const loyaltyOn = (request.tenant.config as any)?.modules?.loyalty === true
    const parsedCards = loyaltyOn && loyaltyCards?.length
      ? parseSaleCards(loyaltyCards, tenantId, priced.items.map((i) => i.quantity), 'lenient')
      : null
    const rewardUnits = parsedCards?.ok ? parsedCards.rewardUnits : priced.items.map(() => 0)
    const { campaignItems, rewardDiscount, unitAmount } = applyRewardUnits(priced.items, rewardUnits)
    const { campaignDiscount, appliedCampaigns } = await applyActiveCampaigns({
      tenantId, items: campaignItems, log: request.log,
    })
    timer.mark('campañas')

    const itemsTotal = Math.round(priced.items.reduce((sum, i) => sum + i.subtotal, 0) * 100) / 100

    // Manual discount: honored (the money was already collected with it), but
    // clamped to a sane range and audited below when the user lacks the
    // sales.override_price permission.
    const requestedDiscount = Number(discount ?? 0)
    const manualDiscount = Number.isFinite(requestedDiscount)
      ? Math.min(Math.max(requestedDiscount, 0), itemsTotal)
      : 0
    if (manualDiscount !== requestedDiscount) {
      request.log.warn({ orderId, requestedDiscount, manualDiscount }, '[point] Manual discount clamped to a valid range')
    }

    const posTip = Math.max(tip, 0)
    const totalDiscount = Math.round((manualDiscount + campaignDiscount + rewardDiscount) * 100) / 100
    const expectedTotal = Math.round((itemsTotal - totalDiscount + posTip) * 100) / 100

    // The payment was already made with the client's total. If it differs from
    // the server's (stale cart, price changed mid-sale), keep the money as the
    // source of truth: register with server prices and reconcile below.
    if (Math.round(Number(total) * 100) !== Math.round(expectedTotal * 100)) {
      request.log.warn({ orderId, clientTotal: Number(total), expectedTotal }, '[point] Client total differs from server-calculated total (stale cart)')
    }

    // SEC-005: verify the order with Mercado Pago before writing anything.
    // The lookup uses the tenant's own access token, so an order id from
    // another MP account simply doesn't resolve here.
    const config = request.tenant.config as any
    const verification = await verifyPointOrder({
      orderId,
      accessToken: config?.payments?.pointAccessToken,
      terminalId: config?.payments?.pointTerminalId,
      expectedTotal,
    })
    timer.mark('verificar con Mercado Pago')
    if (!verification.ok) {
      if (verification.reason !== 'pending') {
        request.log.warn({ orderId, reason: verification.reason }, '[point] register-sale rejected by order verification')
      }
      return replyForFailedVerification(reply, verification.reason)
    }

    const tz = 'America/Mexico_City'

    // If the terminal collected MORE than the expected total (e.g. a tip prompt
    // on the device, or a stale cart where a price went up), keep the sale
    // consistent with the money received: record the difference as tip and
    // raise the total accordingly. Underpayment was already rejected above.
    let finalTotal = expectedTotal
    let finalTip = posTip
    const overpaid = Math.round((verification.amount - expectedTotal) * 100) / 100
    if (overpaid > 0) {
      request.log.warn({ orderId, expected: finalTotal, paid: verification.amount, overpaid }, '[point] Paid amount exceeds sale total; recording difference as tip')
      finalTip = Math.round((finalTip + overpaid) * 100) / 100
      finalTotal = Math.round((finalTotal + overpaid) * 100) / 100
    }

    const today = new Date().toLocaleDateString('en-CA', { timeZone: tz })

    // If cash sessions module is on, link this terminal sale to the open session
    // (card doesn't affect expected cash, but keeps the session's card snapshot accurate).
    let cashSessionId: string | null = null
    if ((request.tenant.config as any)?.modules?.cashSessions === true) {
      const openSession = await db.query.cashSessions.findFirst({
        where: (c, { eq, and }) => and(eq(c.tenantId, tenantId), eq(c.status, 'open')),
      })
      cashSessionId = openSession?.id ?? null
    }

    try {
      const [sale] = await db.insert(sales).values({
        tenantId,
        userId: effectiveUserId,
        total: String(finalTotal),
        discount: String(totalDiscount),
        tip: String(finalTip),
        paymentMethod: 'card',
        notes: `point:${orderId}`,
        pointOrderId: orderId,
        status: 'approved',
        cashSessionId,
        saleDate: new Date(today + 'T00:00:00.000Z'),
      }).returning()

      await db.insert(saleItems).values(priced.items.map(i => ({
        saleId: sale.id,
        productId: i.productId,
        quantity: i.quantity,
        unitPrice: String(i.unitPrice),
        originalPrice: String(i.originalPrice),
        subtotal: String(i.subtotal),
        modifiers: i.modifiers,
      })))

      // Deduct stock
      for (const item of priced.items) {
        await db.update(products).set({ stock: sql`${products.stock} - ${item.quantity}` }).where(eq(products.id, item.productId))
      }

      // Record applied campaigns for analytics/traceability
      if (appliedCampaigns.length > 0) {
        await db.insert(auditLog).values({
          tenantId, userId: effectiveUserId, eventType: 'campaign_applied', entityType: 'sale', entityId: sale.id,
          payload: { campaigns: appliedCampaigns, totalCampaignDiscount: campaignDiscount },
        })
      }

      // Manual discounts on Point sales are honored (the money was already
      // collected with them) but audited when the user can't override prices.
      if (manualDiscount > 0 && !request.user.permissions.includes('sales.override_price')) {
        await db.insert(auditLog).values({
          tenantId, userId: effectiveUserId, eventType: 'point_manual_discount', entityType: 'sale', entityId: sale.id,
          payload: { orderId, manualDiscount, itemsTotal, appliedBy: effectiveUserId },
        })
      }

      request.log.info({ orderId, saleId: sale.id, total: finalTotal }, '[point] Sale registered from POS')

      // Loyalty cards: the customer already paid, so a card problem never blocks the sale (lenient: bad receipts,
      // repeated cards and cards beyond the paid units are dropped and logged).
      timer.mark('guardar')
      let loyalty: Awaited<ReturnType<typeof linkSaleCards>> = []
      if (parsedCards?.ok) {
        if (parsedCards.warnings.length) request.log.warn({ orderId, saleId: sale.id, warnings: parsedCards.warnings }, '[point] loyalty cards dropped')
        loyalty = await linkSaleCards({
          tenantId, sale, attachedBy: request.user.id, log: request.log,
          cards: parsedCards.cards.map((c) => ({
            ...c, reward: c.rewardIndex !== undefined ? { productId: priced.items[c.rewardIndex].productId, amount: unitAmount[c.rewardIndex] } : undefined,
          })),
        })
      }
      timer.mark('lealtad')
      warnIfSlowSteps(request.log, 'ventas: registro de Point lento', { saleId: sale.id, orderId, cards: loyalty.length }, timer)
      return { ok: true, saleId: sale.id, ...(loyalty.length ? { loyalty } : {}) }
    } catch (e: any) {
      // Unique index on point_order_id: a concurrent or retried registration of
      // the same order is not an error — return the sale that already exists.
      if (e?.code === '23505') {
        const dup = await db.query.sales.findFirst({
          where: (s, { eq, and }) => and(eq(s.tenantId, tenantId), eq(s.pointOrderId, orderId)),
        })
        if (dup) return { ok: true, saleId: dup.id, duplicate: true }
      }
      throw e
    }
  })

  // Print custom ticket on terminal (after payment, or a pre-payment bill/cuenta)
  app.post('/api/admin/point/print-ticket', { preHandler: requirePermission('sales.create') }, async (request, reply) => {
    const { items, total, tenantName, discount, tip, paymentMethod, isBill } = (request.body ?? {}) as {
      items: Array<{ name: string; quantity: number; price: number; modifiers?: Array<{ name: string; price: number; quantity?: number }> }>
      total: number; tenantName: string; discount?: number; tip?: number; paymentMethod?: string; isBill?: boolean
    }

    // The ticket text is built from these numbers (toFixed, quantity × price): refuse anything that is not one.
    // No order id travels here, the ticket is printed from the cart the POS shows.
    const validLines = Array.isArray(items) && items.length > 0 && items.every(i =>
      i && typeof i === 'object' && Number.isInteger(i.quantity) && i.quantity >= 1 && i.quantity <= MAX_LINE_QUANTITY
      && Number.isFinite(i.price) && (i.modifiers === undefined || i.modifiers === null || (Array.isArray(i.modifiers)
        && i.modifiers.every(m => m && Number.isFinite(m.price) && (m.quantity === undefined || Number.isInteger(m.quantity)))))
      && typeof i.name === 'string')
    const validNumber = (n: unknown) => n === undefined || n === null || (typeof n === 'number' && Number.isFinite(n))
    if (!validLines || !Number.isFinite(total) || typeof tenantName !== 'string' || !validNumber(discount) || !validNumber(tip)) {
      return reply.code(400).send({ error: 'No se pudo imprimir: revisa los datos del ticket.' })
    }

    // Staging simulator — just log, don't call MP
    if (pointMockEnabled()) {
      request.log.info({ tenantName, total, itemCount: items?.length, isBill: !!isBill }, `[point-mock] Print ${isBill ? 'bill/cuenta' : 'ticket'} (simulator, not printed)`)
      return { ok: true, actionId: `mock-print-${Date.now()}` }
    }

    const config = request.tenant.config as any
    const accessToken = config?.payments?.pointAccessToken
    const terminalId = config?.payments?.pointTerminalId
    if (!accessToken || !terminalId) return reply.code(400).send({ error: 'Point not configured' })

    // Build ticket content with MP tags
    const now = new Date()
    const dateStr = now.toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City', day: '2-digit', month: '2-digit', year: 'numeric' })
    const timeStr = now.toLocaleTimeString('es-MX', { timeZone: 'America/Mexico_City', hour: '2-digit', minute: '2-digit' })

    let content = `{center}{w}${tenantName}{/w}{br}{br}`
    if (isBill) content += `{center}{b}CUENTA{/b}{br}`
    content += `{s}${dateStr} ${timeStr}{/s}{br}`
    content += `--------------------------------{br}`

    for (const item of items) {
      content += `{s}${item.quantity}x ${item.name}{/s}{br}`
      if (item.modifiers?.length) {
        for (const m of item.modifiers) {
          const qty = m.quantity ?? 1
          const label = qty > 1 ? `${m.name} ×${qty}` : m.name
          content += `{s}   + ${label} $${(m.price * qty).toFixed(2)}{/s}{br}`
        }
      }
      content += `{s}   $${(item.price * item.quantity).toFixed(2)}{/s}{br}`
    }

    content += `--------------------------------{br}`
    if (discount && discount > 0) content += `{s}Descuento: -$${discount.toFixed(2)}{/s}{br}`
    if (tip && tip > 0) content += `{s}Propina: +$${tip.toFixed(2)}{/s}{br}`
    content += `{b}TOTAL: $${total.toFixed(2)}{/b}{br}`
    if (isBill) {
      content += `{br}{center}{s}Esta cuenta no es un{/s}{br}`
      content += `{center}{s}comprobante de pago{/s}{br}`
    } else {
      content += `{s}Pago: ${paymentMethod === 'card' ? 'Tarjeta' : paymentMethod ?? 'Tarjeta'}{/s}{br}`
      content += `{br}{center}{s}¡Gracias por su compra!{/s}{br}`
    }

    // Pad to minimum 100 chars
    while (content.length < 100) content += ' '

    try {
      const res = await fetch('https://api.mercadopago.com/terminals/v1/actions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${accessToken}`,
          'X-Idempotency-Key': crypto.randomUUID(),
        },
        body: JSON.stringify({
          type: 'print',
          external_reference: `ticket-${crypto.randomUUID().slice(0, 8)}`,
          config: { point: { terminal_id: terminalId, subtype: 'custom' } },
          content,
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        request.log.error({ data }, '[point] Print ticket failed')
        return reply.code(400).send({ error: 'Error al imprimir ticket' })
      }
      return { ok: true, actionId: data.id }
    } catch (e: any) {
      request.log.error({ error: e.message }, '[point] Print error')
      return reply.code(500).send({ error: 'Error de conexión' })
    }
  })
}
