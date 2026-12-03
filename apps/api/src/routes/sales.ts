import type { FastifyInstance } from 'fastify'
import { db, sales, saleItems, products, auditLog, cashSessions } from '@storehub/db'
import { eq, and, sql } from 'drizzle-orm'
import { saleSchema, saleEditSchema } from '@storehub/schemas'
import { authenticate } from '../middleware/auth.js'
import { requirePermission, requireAnyPermission } from '../middleware/permissions.js'
import { loadActiveCampaigns } from '../lib/campaign-loader.js'
import { calculateCampaigns } from '../lib/campaigns.js'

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

    return { ...sale, cancelReason }
  })

  app.post('/api/admin/sales', { preHandler: requirePermission('sales.create') }, async (request, reply) => {
    const body = saleSchema.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'Revisa los datos de la venta.' })

    const { items, paymentMethod, discount, tip, notes, saleDate, onBehalfOfUserId } = body.data
    const tenantId = request.tenant.id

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

    let total = 0
    const saleItemValues = []
    for (const item of items) {
      const product = await db.query.products.findFirst({ where: (p, { eq, and }) => and(eq(p.id, item.productId), eq(p.tenantId, tenantId)) })
      if (!product) return reply.code(400).send({ error: 'Uno de los productos del carrito ya no está disponible. Quítalo y vuelve a agregarlo.' })
      if (product.stock < item.quantity) return reply.code(400).send({ error: `No hay suficiente stock de «${product.name}». Quedan ${product.stock}.` })

      const originalPrice = Number(product.price)

      // Merge repeated entries of the same option into one with the summed
      // quantity (e.g. "extra shot" ×2). A modifier without quantity counts as 1.
      const requestedModifiers = new Map<string, { id: string; name: string; quantity: number }>()
      for (const m of item.modifiers ?? []) {
        const qty = m.quantity ?? 1
        const displayName = m.name || m.id
        if (!Number.isInteger(qty) || qty < 1 || qty > 10) {
          return reply.code(400).send({ error: `Cantidad no válida para el extra «${displayName}».` })
        }
        const existing = requestedModifiers.get(m.id)
        if (existing) {
          existing.quantity += qty
          if (existing.quantity > 10) {
            return reply.code(400).send({ error: `Cantidad no válida para el extra «${displayName}».` })
          }
        } else {
          requestedModifiers.set(m.id, { id: m.id, name: displayName, quantity: qty })
        }
      }

      const selectedModifiers: Array<{ id: string; name: string; price: number; quantity: number }> = []
      if (requestedModifiers.size > 0) {
        const options = await db.query.modifierOptions.findMany({
          where: (o, { inArray }) => inArray(o.id, [...requestedModifiers.keys()]),
          with: { group: { with: { productLinks: true, categoryLinks: true } } },
        })
        const optionsById = new Map(options.map(o => [o.id, o]))
        for (const requested of requestedModifiers.values()) {
          const option = optionsById.get(requested.id)
          const valid = option?.active && option.group.active && option.group.tenantId === tenantId && (
            option.group.productLinks.some(link => link.productId === product.id) ||
            option.group.categoryLinks.some(link => link.categoryId === product.categoryId)
          )
          if (!option || !valid) {
            return reply.code(400).send({ error: `El extra «${requested.name}» ya no está disponible para «${product.name}». Quítalo y vuelve a agregarlo.` })
          }
          selectedModifiers.push({ id: option.id, name: option.name, price: Number(option.price), quantity: requested.quantity })
        }
      }

      const expectedUnitPrice = originalPrice + selectedModifiers.reduce((sum, modifier) => sum + modifier.price * modifier.quantity, 0)
      const hasOverride = Math.round(item.unitPrice * 100) !== Math.round(expectedUnitPrice * 100)
      if (hasOverride) {
        if (!request.user.permissions.includes('sales.override_price')) {
          if (!item.overrideReason?.trim()) {
            // Usually a stale cart: the price changed while the item was in it
            return reply.code(403).send({ error: `El precio de «${product.name}» cambió. Quítalo del carrito y vuelve a agregarlo.` })
          }
          return reply.code(403).send({ error: `No tienes permiso para cambiar el precio de «${product.name}».` })
        }
        if (!item.overrideReason?.trim()) {
          return reply.code(400).send({ error: `Escribe el motivo del cambio de precio de «${product.name}».` })
        }
      }

      const unitPrice = Math.round((hasOverride ? item.unitPrice : expectedUnitPrice) * 100) / 100
      const subtotal = Math.round(unitPrice * item.quantity * 100) / 100
      total += subtotal

      saleItemValues.push({ productId: item.productId, quantity: item.quantity, unitPrice: String(unitPrice), originalPrice: String(originalPrice), overrideReason: hasOverride ? item.overrideReason!.trim() : null, modifiers: selectedModifiers, subtotal: String(subtotal) })
    }

    // Apply active offer campaigns (NxM, percentage) — server-side source of truth
    let campaignDiscount = 0
    let appliedCampaigns: Array<{ campaignId: string; name: string; type: string; discount: number }> = []
    try {
      const { resolved, campaignDays } = await loadActiveCampaigns(tenantId)
      if (resolved.length > 0) {
        const tz = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
        const dayStr = (saleDate ? new Date(saleDate) : new Date()).toLocaleDateString('en-US', { timeZone: tz, weekday: 'short' })
        const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
        const dayOfWeek = dayMap[dayStr] ?? new Date().getDay()
        const cartLines = saleItemValues.map(i => ({ productId: i.productId, unitPrice: Number(i.unitPrice), quantity: i.quantity }))
        const { totalDiscount, results } = calculateCampaigns(cartLines, resolved, dayOfWeek, campaignDays)
        campaignDiscount = totalDiscount
        appliedCampaigns = results
      }
    } catch (e) {
      request.log.warn({ err: e }, 'Campaign calculation failed; proceeding without campaign discount')
    }

    total = total - discount - campaignDiscount + tip

    const totalDiscount = discount + campaignDiscount

    const [sale] = await db.insert(sales).values({
      tenantId, userId, total: String(total), discount: String(totalDiscount), tip: String(tip),
      paymentMethod, notes: notes ?? null, status: status as any,
      cashSessionId: activeCashSessionId,
      saleDate: saleDate ? new Date(saleDate) : (() => {
        // Default to today's date in business timezone (midnight UTC of the calendar day)
        const tz = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
        const today = new Date().toLocaleDateString('en-CA', { timeZone: tz }) // "2026-07-08"
        return new Date(today + 'T00:00:00.000Z')
      })(),
    }).returning()

    await db.insert(saleItems).values(saleItemValues.map(i => ({ ...i, saleId: sale.id })))

    if (status === 'approved') {
      for (const item of items) {
        await db.update(products).set({ stock: sql`${products.stock} - ${item.quantity}` }).where(eq(products.id, item.productId))
      }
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

    return reply.code(201).send({ ...sale, appliedCampaigns, campaignDiscount })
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
}
