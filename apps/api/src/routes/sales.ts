import type { FastifyInstance } from 'fastify'
import { db, sales, saleItems, products, auditLog, cashSessions } from '@storehub/db'
import { eq, and, sql } from 'drizzle-orm'
import { saleSchema, saleEditSchema } from '@storehub/schemas'
import { authenticate } from '../middleware/auth.js'
import { requirePermission, requireAnyPermission } from '../middleware/permissions.js'
import { priceSaleItems, applyActiveCampaigns, resolveManualDiscount, discountLimitFor, manualDiscountOverLimitMessage, MANUAL_DISCOUNT_DENIED } from '../lib/sale-pricing.js'
import { parseSaleCards, applyRewardUnits, isLateScan, verifyScanReceipt } from '../lib/loyalty/pos-logic.js'
import { stepTimer, warnIfSlowSteps } from '../lib/slow-log.js'
import { linkSaleCards, reverseSaleCards, stampPendingSaleCards, rejectPendingSaleCards, saleCards, cardWithoutPrize, attachCardLater, pendingAttachRequests, decideAttachRequest } from '../lib/loyalty/pos.js'

export async function saleRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  app.get('/api/admin/sales', { preHandler: requireAnyPermission('sales.view', 'sales.delete') }, async (request) => {
    const { page = '1', pageSize = '20', status: statusFilter, hasNotes } = request.query as Record<string, string>
    const limit = Math.min(Number(pageSize), 100)
    const offset = (Number(page) - 1) * limit

    // Only admins/managers (users.manage) see all sales; everyone else (cashiers)
    // sees only their own — protects revenue numbers from non-managers.
    const seesAll = request.user.permissions.includes('users.manage')

    const items = await db.query.sales.findMany({
      where: (s, { eq, and, isNotNull }) => {
        const conditions = [eq(s.tenantId, request.tenant.id)]
        if (!seesAll) conditions.push(eq(s.userId, request.user.id))
        if (statusFilter) conditions.push(eq(s.status, statusFilter as any))
        if (hasNotes === 'true') conditions.push(isNotNull(s.notes))
        return and(...conditions)
      },
      with: { user: { columns: { id: true, username: true, email: true } } },
      limit, offset,
      orderBy: (s, { desc }) => [desc(s.createdAt)],
    })
    return { items, page: Number(page), pageSize: limit }
  })

  app.get('/api/admin/sales/:id', { preHandler: requireAnyPermission('sales.view', 'sales.delete') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const sale = await db.query.sales.findFirst({
      where: (s, { eq, and }) => and(eq(s.id, id), eq(s.tenantId, request.tenant.id)),
      with: { items: { with: { product: { columns: { id: true, name: true } } } }, user: { columns: { id: true, username: true, email: true } } },
    })
    if (!sale) return reply.code(404).send({ error: 'Not found' })

    // Non-managers can only view their own sales
    if (!request.user.permissions.includes('users.manage') && sale.userId !== request.user.id) {
      return reply.code(403).send({ error: 'No tienes permiso para ver esta venta' })
    }

    // If cancelled, fetch the reason from audit log
    let cancelReason: string | null = null
    if (sale.status === 'cancelled') {
      const log = await db.query.auditLog.findFirst({
        where: (a, { eq, and }) => and(eq(a.entityId, id), eq(a.eventType, 'sale_deleted')),
        orderBy: (a, { desc }) => [desc(a.createdAt)],
      })
      cancelReason = (log?.payload as any)?.reason ?? null
    }

    return { ...sale, cancelReason, loyalty: await saleCards(sale.id) }
  })

  app.post('/api/admin/sales', { preHandler: requirePermission('sales.create') }, async (request, reply) => {
    const timer = stepTimer() // per-step times, logged only when the sale is slow (> 1 s)
    const body = saleSchema.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'Revisa los datos de la venta.' })

    const { items, paymentMethod, discount: requestedDiscount, tip, notes, saleDate, onBehalfOfUserId, clientRequestId } = body.data
    const tenantId = request.tenant.id

    // Same checkout sent twice (retry, double click): answer with the sale already registered.
    const findDuplicate = async () => clientRequestId
      ? db.query.sales.findFirst({ where: (s, { eq, and }) => and(eq(s.tenantId, tenantId), eq(s.clientRequestId, clientRequestId)) })
      : undefined
    const answerDuplicate = async (dup: typeof sales.$inferSelect) => reply.code(200).send({ ...dup, duplicate: true, loyalty: await saleCards(dup.id) })
    const earlier = await findDuplicate()
    if (earlier) return answerDuplicate(earlier)

    // Loyalty cards (POS): checked before anything is written, so the cashier can fix the cart (nothing was charged).
    const loyalty = parseSaleCards(body.data.loyaltyCards, tenantId, items.map((i) => i.quantity), 'strict')
    if (!loyalty.ok) return reply.code(400).send({ error: loyalty.error })
    if (loyalty.cards.length > 0 && (request.tenant.config as any)?.modules?.loyalty !== true) {
      return reply.code(400).send({ error: 'Lealtad no está activa en esta tienda' })
    }
    const rewardCards = loyalty.cards.filter((c) => c.rewardIndex !== undefined)
    if (rewardCards.some((c) => isLateScan(c.receipt.s) && !c.confirmLate)) {
      return reply.code(400).send({ error: 'La tarjeta del premio se escaneó hace más de 2 horas: confirma el canje o vuelve a escanearla.' })
    }
    if (rewardCards.length) {
      const without = await cardWithoutPrize(tenantId, rewardCards.map((c) => c.receipt.c))
      if (without) return reply.code(409).send({ error: `La tarjeta de ${without} ya no tiene un premio disponible. Quita el premio de la venta.` })
    }

    // Cash sessions gate: if the module is on, a session must be open to sell.
    // The open session's id is stamped on the sale so the close can reconcile cash.
    const cashSessionsEnabled = (request.tenant.config as any)?.modules?.cashSessions === true
    let activeCashSessionId: string | null = null
    if (cashSessionsEnabled) {
      const openSession = await db.query.cashSessions.findFirst({
        where: (c, { eq, and }) => and(eq(c.tenantId, tenantId), eq(c.status, 'open')),
      })
      if (!openSession) {
        return reply.code(409).send({ error: 'Debes abrir la caja antes de registrar ventas', code: 'CASH_SESSION_REQUIRED' })
      }
      activeCashSessionId = openSession.id
    }

    // "Cashier on shift": admins/managers can attribute the sale to another
    // sales-capable user. Anyone else can only sell as themselves.
    let userId = request.user.id
    if (onBehalfOfUserId && onBehalfOfUserId !== request.user.id) {
      if (!request.user.permissions.includes('users.manage')) {
        return reply.code(403).send({ error: 'No tienes permiso para registrar ventas a nombre de otro usuario' })
      }
      const target = await db.query.users.findFirst({
        where: (u, { eq, and }) => and(eq(u.id, onBehalfOfUserId), eq(u.tenantId, tenantId), eq(u.active, true)),
        with: { role: { columns: { permissions: true } } },
      })
      if (!target) return reply.code(400).send({ error: 'Cajero no encontrado' })
      const targetPerms = (target as any).role?.permissions as string[] | undefined
      if (!Array.isArray(targetPerms) || !targetPerms.includes('sales.create')) {
        return reply.code(400).send({ error: 'El usuario seleccionado no puede registrar ventas' })
      }
      userId = onBehalfOfUserId
    }

    const isBackdated = (() => {
      if (!saleDate) return false
      const tz = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
      const today = new Date().toLocaleDateString('en-CA', { timeZone: tz })
      const submitted = new Date(saleDate).toISOString().slice(0, 10)
      return submitted !== today
    })()

    // Admin/manager can backdate directly; others go through approval
    const canAutoApprove = request.user.permissions.includes('sales.backdate')
    const status = isBackdated && !canAutoApprove ? 'pending_approval' : 'approved'
    // Decision 2026-12-05: a backdated sale can carry cards (stamp on its day) but never redeem a prize.
    if (isBackdated && rewardCards.length) return reply.code(400).send({ error: 'En una venta con otra fecha no se puede canjear un premio de lealtad.' })

    // Server-side pricing: product and modifier prices come from the DB, never
    // from the browser (SEC-021). Shared with the Point register-sale flow (SEC-005).
    timer.mark('validar')
    const priced = await priceSaleItems({
      tenantId, items,
      canOverridePrice: request.user.permissions.includes('sales.override_price'),
      honorOverrides: true,
    })
    timer.mark('precio')
    if (!priced.ok) return reply.code(priced.status).send({ error: priced.error })

    const saleItemValues = priced.items.map(i => ({
      productId: i.productId, quantity: i.quantity, unitPrice: String(i.unitPrice),
      originalPrice: String(i.originalPrice), overrideReason: i.overrideReason,
      modifiers: i.modifiers, subtotal: String(i.subtotal),
    }))
    let total = priced.items.reduce((sum, i) => sum + i.subtotal, 0)

    // Loyalty prizes in the sale: free units at catalog price, left out of the campaigns (lib/loyalty/pos-logic.ts).
    const { campaignItems, rewardDiscount, unitAmount } = applyRewardUnits(priced.items, loyalty.rewardUnits)

    // Apply active offer campaigns (NxM, percentage) — server-side source of truth
    const { campaignDiscount, appliedCampaigns } = await applyActiveCampaigns({
      tenantId, items: campaignItems, date: saleDate ? new Date(saleDate) : undefined, log: request.log,
    })

    timer.mark('campañas')
    // Manual discount (SEC-024): needs sales.discount (read from the DB role on every request) and is capped AFTER
    // campaigns and prizes, so the total can never go below zero. Nothing has been written yet: a refusal is clean.
    const itemsTotal = Math.round(total * 100) / 100
    const manual = resolveManualDiscount({
      requested: requestedDiscount,
      maxAmount: itemsTotal - campaignDiscount - rewardDiscount,
      allowed: request.user.permissions.includes('sales.discount'),
      maxPercent: discountLimitFor(request.tenant.config, request.user.permissions),
      overLimit: 'refuse',
    })
    if (manual.outcome === 'denied') return reply.code(403).send({ error: MANUAL_DISCOUNT_DENIED })
    if (manual.outcome === 'over_limit') return reply.code(403).send({ error: manualDiscountOverLimitMessage(manual.limitPercent ?? 0, manual.limitAmount ?? 0) })
    if (manual.outcome === 'invalid') return reply.code(400).send({ error: 'El descuento no es válido.' })
    const discount = manual.amount

    total = Math.round((total - discount - campaignDiscount - rewardDiscount + tip) * 100) / 100

    const totalDiscount = Math.round((discount + campaignDiscount + rewardDiscount) * 100) / 100

    let sale: typeof sales.$inferSelect
    try {
    ;[sale] = await db.insert(sales).values({
      tenantId, userId, total: String(total), discount: String(totalDiscount), tip: String(tip),
      paymentMethod, notes: notes ?? null, status: status as any,
      cashSessionId: activeCashSessionId, clientRequestId: clientRequestId ?? null,
      saleDate: saleDate ? new Date(saleDate) : (() => {
        // Default to today's date in business timezone (midnight UTC of the calendar day)
        const tz = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
        const today = new Date().toLocaleDateString('en-CA', { timeZone: tz }) // "2026-07-08"
        return new Date(today + 'T00:00:00.000Z')
      })(),
    }).returning()
    } catch (e: any) {
      // The same checkout key committed by a concurrent request (unique index): answer with that sale.
      if (e?.code === '23505' || e?.cause?.code === '23505') {
        const dup = await findDuplicate()
        if (dup) return answerDuplicate(dup)
      }
      throw e
    }

    await db.insert(saleItems).values(saleItemValues.map(i => ({ ...i, saleId: sale.id })))

    if (status === 'approved') {
      for (const item of items) {
        await db.update(products).set({ stock: sql`${products.stock} - ${item.quantity}` }).where(eq(products.id, item.productId))
      }
    }

    // Every manual discount leaves a trace: who applied it, what was asked and what was honored.
    if (discount > 0) {
      await db.insert(auditLog).values({
        tenantId, userId: request.user.id, eventType: 'manual_discount', entityType: 'sale', entityId: sale.id,
        payload: {
          requested: manual.requested, applied: discount, clamped: manual.outcome === 'clamped', clampedBy: manual.clampedBy,
          percent: manual.percent, limitPercent: manual.limitPercent, limitAmount: manual.limitAmount,
          itemsTotal, campaignDiscount, rewardDiscount, appliedBy: request.user.id, saleUserId: userId,
        },
      })
    }

    for (const item of saleItemValues) {
      if (item.overrideReason) {
        await db.insert(auditLog).values({
          tenantId, userId, eventType: 'price_override', entityType: 'sale_item', entityId: sale.id,
          payload: { productId: item.productId, originalPrice: item.originalPrice, unitPrice: item.unitPrice, reason: item.overrideReason },
        })
      }
    }

    // Record applied campaigns for analytics/traceability
    if (appliedCampaigns.length > 0) {
      await db.insert(auditLog).values({
        tenantId, userId, eventType: 'campaign_applied', entityType: 'sale', entityId: sale.id,
        payload: { campaigns: appliedCampaigns, totalCampaignDiscount: campaignDiscount },
      })
    }

    timer.mark('guardar')
    // Stamps for the sale's loyalty cards (after the sale exists; never undoes it).
    const loyaltyResults = loyalty.cards.length
      ? await linkSaleCards({
        tenantId, sale, attachedBy: request.user.id, log: request.log,
        cards: loyalty.cards.map((c) => ({
          ...c, reward: c.rewardIndex !== undefined ? { productId: priced.items[c.rewardIndex].productId, amount: unitAmount[c.rewardIndex] } : undefined,
        })),
      })
      : []
    timer.mark('lealtad')
    warnIfSlowSteps(request.log, 'ventas: venta lenta', { saleId: sale.id, items: items.length, cards: loyalty.cards.length }, timer)

    return reply.code(201).send({ ...sale, appliedCampaigns, campaignDiscount, rewardDiscount, loyalty: loyaltyResults })
  })

  app.post('/api/admin/sales/:id/approve', { preHandler: requirePermission('sales.view') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const { status } = request.body as { status: string }
    if (!['approved', 'rejected'].includes(status)) return reply.code(400).send({ error: 'Invalid status' })

    const sale = await db.query.sales.findFirst({
      where: (s, { eq, and }) => and(eq(s.id, id), eq(s.tenantId, request.tenant.id)),
    })
    if (!sale) return reply.code(404).send({ error: 'Sale not found' })
    if (sale.status !== 'pending_approval' && sale.status !== 'pending_delete') return reply.code(400).send({ error: 'Sale is not pending' })

    if (sale.status === 'pending_delete') {
      // Approving a delete request → cancel the sale and revert stock
      if (status === 'approved') {
        await db.update(sales).set({ status: 'cancelled' as any }).where(eq(sales.id, id))
        const items = await db.query.saleItems.findMany({ where: (si, { eq }) => eq(si.saleId, id) })
        for (const item of items) {
          await db.update(products).set({ stock: sql`${products.stock} + ${item.quantity}` }).where(eq(products.id, item.productId))
        }
        await db.insert(auditLog).values({
          tenantId: request.tenant.id, userId: request.user.id,
          eventType: 'sale_deleted', entityType: 'sale', entityId: id,
          payload: { action: 'approved_delete', total: sale.total, approvedBy: request.user.id },
        })
        await reverseSaleCards(id, request.user.id, request.log)
      } else {
        // Rejected delete → revert to approved
        await db.update(sales).set({ status: 'approved' as any }).where(eq(sales.id, id))
        await db.insert(auditLog).values({
          tenantId: request.tenant.id, userId: request.user.id,
          eventType: 'sale_delete_rejected', entityType: 'sale', entityId: id,
          payload: { action: 'rejected_delete' },
        })
      }
    } else {
      // Regular approval (backdated sale)
      await db.update(sales).set({ status: status as any }).where(eq(sales.id, id))
      if (status === 'approved') {
        const items = await db.query.saleItems.findMany({ where: (si, { eq }) => eq(si.saleId, id) })
        for (const item of items) {
          await db.update(products).set({ stock: sql`${products.stock} - ${item.quantity}` }).where(eq(products.id, item.productId))
        }
        await stampPendingSaleCards(id, request.log) // loyalty stamps for the sale's day
      } else {
        await rejectPendingSaleCards(id)
      }
      await db.insert(auditLog).values({
        tenantId: request.tenant.id, userId: request.user.id,
        eventType: 'sale_backdated', entityType: 'sale', entityId: id,
        payload: { action: status },
      })
    }

    return { ok: true }
  })

  // PATCH /api/admin/sales/:id — admin/manager only, edit a few fields directly.
  // Editable: tip, paymentMethod, userId (cashier), saleDate. Items are NOT editable
  // (cashiers use delete + recreate). No approval flow — restricted to users.manage.
  app.patch('/api/admin/sales/:id', { preHandler: requirePermission('users.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = saleEditSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map(i => i.message).join(', ') })

    const tenantId = request.tenant.id
    const sale = await db.query.sales.findFirst({
      where: (s, { eq, and }) => and(eq(s.id, id), eq(s.tenantId, tenantId)),
    })
    if (!sale) return reply.code(404).send({ error: 'Venta no encontrada' })
    if (sale.status === 'cancelled') return reply.code(400).send({ error: 'No se puede editar una venta cancelada' })

    const { tip, paymentMethod, userId, saleDate } = parsed.data
    const updates: Record<string, any> = {}
    const changes: Record<string, { from: any; to: any }> = {}

    if (tip !== undefined && Number(tip) !== Number(sale.tip)) {
      // Recalculate total: total = (current total - old tip) + new tip
      const newTotal = Math.round((Number(sale.total) - Number(sale.tip) + tip) * 100) / 100
      updates.tip = String(tip)
      updates.total = String(newTotal)
      changes.tip = { from: Number(sale.tip), to: tip }
      changes.total = { from: Number(sale.total), to: newTotal }
    }

    if (paymentMethod !== undefined && paymentMethod !== sale.paymentMethod) {
      updates.paymentMethod = paymentMethod
      changes.paymentMethod = { from: sale.paymentMethod, to: paymentMethod }
    }

    if (userId !== undefined && userId !== sale.userId) {
      // Validate the target user exists, belongs to tenant, is active, and can sell
      const target = await db.query.users.findFirst({
        where: (u, { eq, and }) => and(eq(u.id, userId), eq(u.tenantId, tenantId), eq(u.active, true)),
        with: { role: { columns: { permissions: true } } },
      })
      const perms = (target as any)?.role?.permissions as string[] | undefined
      if (!target || !Array.isArray(perms) || !perms.includes('sales.create')) {
        return reply.code(400).send({ error: 'El cajero seleccionado no es válido' })
      }
      updates.userId = userId
      changes.userId = { from: sale.userId, to: userId }
    }

    if (saleDate !== undefined) {
      const newDate = new Date(saleDate)
      if (newDate.getTime() !== new Date(sale.saleDate).getTime()) {
        updates.saleDate = newDate
        changes.saleDate = { from: sale.saleDate, to: newDate.toISOString() }
      }
    }

    if (Object.keys(updates).length === 0) {
      return reply.code(400).send({ error: 'No hay cambios que aplicar' })
    }

    const [updated] = await db.update(sales).set(updates).where(and(eq(sales.id, id), eq(sales.tenantId, tenantId))).returning()

    await db.insert(auditLog).values({
      tenantId, userId: request.user.id,
      eventType: 'sale_edited', entityType: 'sale', entityId: id,
      payload: { changes, editedBy: request.user.id },
    })

    return updated
  })

  // DELETE /api/admin/sales/:id — admin/manager delete directly, cashier must use request-delete
  app.delete('/api/admin/sales/:id', { preHandler: requirePermission('sales.delete') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const { reason } = request.body as { reason?: string } || {}

    const sale = await db.query.sales.findFirst({
      where: (s, { eq, and }) => and(eq(s.id, id), eq(s.tenantId, request.tenant.id)),
    })
    if (!sale) return reply.code(404).send({ error: 'Sale not found' })
    if (sale.status === 'cancelled') return reply.code(400).send({ error: 'Sale is already cancelled' })

    // Check if user is admin/manager (has users.manage) — direct delete
    const canDirectDelete = request.user.permissions.includes('users.manage')
    if (!canDirectDelete) {
      return reply.code(403).send({ error: 'Use POST /api/admin/sales/:id/request-delete for approval flow' })
    }

    // Cancel the sale
    await db.update(sales).set({ status: 'cancelled' as any }).where(eq(sales.id, id))

    // Revert stock if sale was approved
    if (sale.status === 'approved') {
      const items = await db.query.saleItems.findMany({ where: (si, { eq }) => eq(si.saleId, id) })
      for (const item of items) {
        await db.update(products).set({ stock: sql`${products.stock} + ${item.quantity}` }).where(eq(products.id, item.productId))
      }
    }

    // Audit log
    await db.insert(auditLog).values({
      tenantId: request.tenant.id, userId: request.user.id,
      eventType: 'sale_deleted', entityType: 'sale', entityId: id,
      payload: { reason: reason ?? null, total: sale.total, deletedBy: request.user.id },
    })
    await reverseSaleCards(id, request.user.id, request.log)

    return { ok: true }
  })

  // POST /api/admin/sales/:id/request-delete — cashier requests deletion (goes to approval)
  app.post('/api/admin/sales/:id/request-delete', { preHandler: requirePermission('sales.delete') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const { reason } = request.body as { reason?: string } || {}

    const sale = await db.query.sales.findFirst({
      where: (s, { eq, and }) => and(eq(s.id, id), eq(s.tenantId, request.tenant.id)),
    })
    if (!sale) return reply.code(404).send({ error: 'Sale not found' })
    // Non-managers can only request deletion of their own sales
    if (!request.user.permissions.includes('users.manage') && sale.userId !== request.user.id) {
      return reply.code(403).send({ error: 'Solo puedes solicitar la eliminación de tus propias ventas' })
    }
    if (sale.status !== 'approved') return reply.code(400).send({ error: 'Only approved sales can be requested for deletion' })

    // Mark as pending_delete
    await db.update(sales).set({ status: 'pending_delete' as any }).where(eq(sales.id, id))

    // Audit log
    await db.insert(auditLog).values({
      tenantId: request.tenant.id, userId: request.user.id,
      eventType: 'sale_delete_requested', entityType: 'sale', entityId: id,
      payload: { reason: reason ?? null, requestedBy: request.user.id },
    })

    return { ok: true, message: 'Delete request sent for approval' }
  })

  // ─── Loyalty card added after the sale (part 4 of .kiro/specs/loyalty-pos.md) ───────────────────────────────
  // QR receipt from POST /api/admin/pos/loyalty/scan (the phone lookup also works, never for a prize). Directly within
  // 3 h by the sale's cashier, or by an admin; otherwise it waits in Aprobaciones.
  app.post('/api/admin/sales/:id/loyalty', { preHandler: requirePermission('sales.create') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const { token } = (request.body ?? {}) as { token?: string }
    if ((request.tenant.config as any)?.modules?.loyalty !== true) return reply.code(400).send({ error: 'Lealtad no está activa en esta tienda' })
    const v = verifyScanReceipt(token, request.tenant.id)
    if (!v.ok) return reply.code(400).send({ error: `Tarjeta de lealtad: ${v.reason}.` })
    const sale = await db.query.sales.findFirst({ where: (s, { eq, and }) => and(eq(s.id, id), eq(s.tenantId, request.tenant.id)) })
    if (!sale) return reply.code(404).send({ error: 'Venta no encontrada' })
    const isAdmin = request.user.permissions.includes('users.manage')
    const out = await attachCardLater({ tenantId: request.tenant.id, sale, receipt: v.receipt, user: { id: request.user.id, isAdmin }, log: request.log })
    if (!out.ok) return reply.code(out.code).send({ error: out.error })
    return reply.code(out.direct ? 201 : 202).send(out)
  })

  app.get('/api/admin/sales/loyalty-requests', { preHandler: requirePermission('users.manage') }, async (request) => {
    return { items: await pendingAttachRequests(request.tenant.id) }
  })

  app.post('/api/admin/sales/loyalty-requests/:rowId', { preHandler: requirePermission('users.manage') }, async (request, reply) => {
    const { rowId } = request.params as { rowId: string }
    const { approve } = (request.body ?? {}) as { approve?: boolean }
    if (typeof approve !== 'boolean') return reply.code(400).send({ error: 'Indica si se aprueba o se rechaza' })
    const out = await decideAttachRequest({ tenantId: request.tenant.id, rowId, approve, adminId: request.user.id, log: request.log })
    if (!out.ok) return reply.code(out.code).send({ error: out.error })
    return out
  })
}
