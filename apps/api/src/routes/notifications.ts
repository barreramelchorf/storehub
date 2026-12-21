import type { FastifyInstance } from 'fastify'
import { db, auditLog, sales, users, notificationSeen } from '@storehub/db'
import { and, eq, gte, lt, inArray, isNull, isNotNull, desc, sql, type SQL } from 'drizzle-orm'
import { authenticate } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'

/**
 * "Notificaciones" (admin panel). Two groups built from audit rows that other routes already write; the third group
 * ("Por aprobar") keeps using the approval routes in sales.ts untouched.
 *
 *  - alerts: Point charges where the server ignored or adjusted something (batches L05/L06/L21, routes/point.ts and
 *    lib/point-server-order.ts). They need someone to look: they count in the bell and in the menu badge.
 *  - discounts: manual discounts given by a cashier (event `manual_discount`, L04). Informative: they have their own
 *    counter inside the section and do NOT count in the bell or the menu badge.
 *
 * Same permission as approvals in the menu and in the loyalty card requests (`users.manage`); POS product (the route is
 * registered inside the POS group and classified as `pos` in lib/product-routes.ts). Every query filters by tenant.
 * "Seen" is one mark per audit row, shared by the whole store (migration 0053).
 */

export const ALERT_EVENTS = ['point_paid_not_registered', 'point_register_rejected', 'point_underpaid', 'point_discount_ignored', 'point_prize_ignored',
  'point_reconciled', 'point_tip_unusual', 'point_charge_unconfirmed'] as const
const DISCOUNT_EVENT = 'manual_discount'
const MAX_PAGE_SIZE = 50
const MAX_PAGE = 1000
const MAX_IDS = 100

type Group = 'alerts' | 'discounts'

const OVERRIDE_PRICE = 'sales.override_price'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const money = (n: unknown) => Number(n).toLocaleString('es-MX', { style: 'currency', currency: 'MXN' })
const num = (v: unknown): number | null => (typeof v === 'number' || typeof v === 'string') && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null
const isoDate = (v: unknown): Date | null => {
  if (typeof v !== 'string' || !v) return null
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}

/**
 * Audit rows of the group, for this store.
 *
 * Discounts: is it a CASHIER's discount? The role the person had WHEN they gave it decides, and the audit row remembers it:
 * `limitPercent` is a number for someone under the cashier limit and null for admin/manager (no limit); `clampedBy: 'limit'`
 * also means a cashier limit cut it. Such rows count as cashier discounts and a later promotion does not change that.
 * Rows without the field (written before it existed) fall back to the person's CURRENT role: the person who APPLIED the
 * discount (`appliedBy`; `user_id` is the cashier on shift in Point sales) must not have `sales.override_price`; a user
 * that no longer exists counts as "without".
 */
const hasLimitField = sql`jsonb_exists(${auditLog.payload}, 'limitPercent')`
const storedAsCashier = sql`(jsonb_typeof(${auditLog.payload}->'limitPercent') = 'number' or ${auditLog.payload}->>'clampedBy' = 'limit')`

function groupCondition(group: Group, tenantId: string): SQL {
  if (group === 'alerts') return and(eq(auditLog.tenantId, tenantId), inArray(auditLog.eventType, [...ALERT_EVENTS]))!
  return and(
    eq(auditLog.tenantId, tenantId),
    eq(auditLog.eventType, DISCOUNT_EVENT),
    sql`(${storedAsCashier} or (not ${hasLimitField} and not exists (
      select 1 from users u join roles r on r.id = u.role_id
      where u.tenant_id = ${tenantId}
        and u.id::text = coalesce(${auditLog.payload}->>'appliedBy', ${auditLog.userId}::text)
        and r.permissions @> ${JSON.stringify(OVERRIDE_PRICE)}::jsonb
    )))`,
  )!
}

function parseGroup(v: unknown): Group | null {
  return v === 'alerts' || v === 'discounts' ? v : null
}

function rangeConditions(from: Date | null, to: Date | null): SQL[] {
  const c: SQL[] = []
  if (from) c.push(gte(auditLog.createdAt, from))
  if (to) c.push(lt(auditLog.createdAt, to))
  return c
}

interface SaleBrief { id: string; total: number; tip: number; discount: number; createdAt: Date }

/** The plain-Spanish line of an alert row. Reads only what routes/point.ts writes; anything missing degrades to a shorter line. */
export function alertText(eventType: string, p: Record<string, unknown>, sale: SaleBrief | null): { text: string; severity: 'high' | 'normal' } {
  const ofSale = sale ? `Venta de ${money(sale.total)}` : 'Venta'
  switch (eventType) {
    case 'point_paid_not_registered': {
      const paid = num(p.paidAmount)
      return {
        severity: 'high',
        text: `Se cobró${paid !== null ? ` ${money(paid)}` : ''} en la terminal y la venta no quedó registrada. El cliente ya pagó: regístrala a mano.`,
      }
    }
    case 'point_register_rejected':
      return { severity: 'high', text: 'Se rechazó el registro de un cobro de la terminal porque sus datos no eran válidos. Si el cliente pagó, revisa la terminal y registra la venta a mano.' }
    case 'point_underpaid': {
      const paid = num(p.paid), total = num(p.registeredTotal)
      const causes = Array.isArray(p.causes) ? p.causes : []
      const why = [
        causes.includes('discount_ignored') ? 'se ignoró un descuento sin permiso' : null,
        causes.includes('prize_ignored') ? 'se ignoró un premio que no se pudo canjear' : null,
      ].filter(Boolean).join(' y ')
      const amounts = paid !== null && total !== null ? `: se cobró ${money(paid)} y el total era ${money(total)}` : ': se cobró menos que el total'
      return { severity: 'high', text: `${ofSale}${amounts}${why ? ` (${why})` : ''}.` }
    }
    case 'point_discount_ignored': {
      const asked = num(p.requested)
      return {
        severity: 'normal',
        text: p.reason === 'user_without_sales_discount'
          ? `Se ignoró un descuento${asked !== null ? ` de ${money(asked)}` : ''} porque quien cobró no tiene permiso para dar descuentos.`
          : 'Se ignoró un descuento porque su monto no era válido.',
      }
    }
    case 'point_prize_ignored': {
      const asked = num(p.requested), applied = num(p.applied)
      return {
        severity: 'normal',
        text: asked !== null && applied !== null
          ? `Se pidió canjear ${asked} premio${asked === 1 ? '' : 's'} y se aplicó ${applied}. El resto no se pudo canjear.`
          : 'Se ignoró un premio que no se pudo canjear.',
      }
    }
    case 'point_reconciled':
      return { severity: 'normal', text: 'Se registró sola una venta de Point: la pantalla no alcanzó a registrarla.' }
    case 'point_tip_unusual': {
      const tip = num(p.tip), usual = num(p.limit)
      return {
        severity: 'high',
        text: `Propina inusual${tip !== null ? `: ${money(tip)}` : ''}${usual !== null ? ` (lo habitual es hasta ${money(usual)})` : ''}.`,
      }
    }
    case 'point_charge_unconfirmed': {
      const total = num(p.total)
      return { severity: 'high', text: `Cobro sin confirmar${total !== null ? ` de ${money(total)}` : ''}: Mercado Pago no confirmó el envío a la terminal. Revisa la terminal.` }
    }
    default:
      return { severity: 'normal', text: 'Cobro de la terminal con algo fuera de lo normal.' }
  }
}

/** Percent of the sale given as discount. The audit row may carry it (`percent`); if not, it is computed from the sale. */
export function discountPercent(p: Record<string, unknown>, applied: number, sale: SaleBrief | null): number | null {
  const stored = num(p.percent) ?? num(p.appliedPercent)
  if (stored !== null && stored >= 0) return Math.round(stored * 10) / 10
  // Before any discount: what the customer paid (without tip) plus everything taken off.
  const before = sale ? sale.total - sale.tip + sale.discount : null
  if (before === null || !(before > 0)) return null
  return Math.min(100, Math.round((applied / before) * 1000) / 10)
}

export async function notificationRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)
  const guard = { preHandler: requirePermission('users.manage') }

  // Unread counters. `total` is what needs action (the Point alerts): the bell and the menu badge add it to the pending
  // approvals. Cashier discounts are informative: only `discounts` (the tab's own counter), never in `total`.
  app.get('/api/admin/notifications/summary', guard, async (request) => {
    const tenantId = request.tenant.id
    const count = async (group: Group) => {
      const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(auditLog)
        .leftJoin(notificationSeen, eq(notificationSeen.auditId, auditLog.id))
        .where(and(groupCondition(group, tenantId), isNull(notificationSeen.auditId)))
      return row?.n ?? 0
    }
    const [alerts, discounts] = await Promise.all([count('alerts'), count('discounts')])
    return { alerts, discounts, total: alerts }
  })

  app.get('/api/admin/notifications', guard, async (request, reply) => {
    const tenantId = request.tenant.id
    const q = request.query as Record<string, string | undefined>
    const group = parseGroup(q.group)
    if (!group) return reply.code(400).send({ error: 'Elige qué avisos quieres ver.' })
    const state = q.state === 'seen' || q.state === 'all' ? q.state : 'unseen'
    const page = Math.min(MAX_PAGE, Math.max(1, Math.floor(Number(q.page)) || 1))
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(q.pageSize)) || 20))
    const from = isoDate(q.from), to = isoDate(q.to)

    const where = and(
      groupCondition(group, tenantId),
      ...rangeConditions(from, to),
      ...(state === 'unseen' ? [isNull(notificationSeen.auditId)] : state === 'seen' ? [isNotNull(notificationSeen.auditId)] : []),
    )!

    const [rows, [{ n: total }]] = await Promise.all([
      db.select({
        id: auditLog.id, eventType: auditLog.eventType, entityType: auditLog.entityType, entityId: auditLog.entityId,
        payload: auditLog.payload, userId: auditLog.userId, createdAt: auditLog.createdAt, seenAt: notificationSeen.seenAt,
      }).from(auditLog)
        .leftJoin(notificationSeen, eq(notificationSeen.auditId, auditLog.id))
        .where(where).orderBy(desc(auditLog.createdAt), desc(auditLog.id)).limit(pageSize).offset((page - 1) * pageSize),
      db.select({ n: sql<number>`count(*)::int` }).from(auditLog)
        .leftJoin(notificationSeen, eq(notificationSeen.auditId, auditLog.id)).where(where),
    ])

    // Sales and people of this page, in two tenant-filtered queries.
    const saleIds = [...new Set(rows.filter((r) => r.entityType === 'sale' && UUID_RE.test(r.entityId)).map((r) => r.entityId))]
    const saleRows = saleIds.length
      ? await db.select({ id: sales.id, total: sales.total, tip: sales.tip, discount: sales.discount, createdAt: sales.createdAt })
        .from(sales).where(and(eq(sales.tenantId, tenantId), inArray(sales.id, saleIds)))
      : []
    const saleById = new Map<string, SaleBrief>(saleRows.map((s) => [s.id, { id: s.id, total: Number(s.total), tip: Number(s.tip), discount: Number(s.discount), createdAt: s.createdAt }]))

    const payloadOf = (r: { payload: unknown }) => (r.payload && typeof r.payload === 'object' ? r.payload as Record<string, unknown> : {})
    const personIds = new Set<string>()
    for (const r of rows) {
      const by = group === 'discounts' ? payloadOf(r).appliedBy : null
      personIds.add(typeof by === 'string' && UUID_RE.test(by) ? by : r.userId)
    }
    const people = personIds.size
      ? await db.select({ id: users.id, username: users.username, email: users.email }).from(users)
        .where(and(eq(users.tenantId, tenantId), inArray(users.id, [...personIds])))
      : []
    // Users have no first name, only a username: shown instead of the email; an account without one shows what comes before the @.
    const nameOf = new Map(people.map((u) => [u.id, u.username || u.email.split('@')[0]]))

    const items = rows.map((r) => {
      const p = payloadOf(r)
      const sale = r.entityType === 'sale' ? saleById.get(r.entityId) ?? null : null
      const saleOut = sale ? { id: sale.id, total: sale.total, createdAt: sale.createdAt } : null
      const base = { id: r.id, createdAt: r.createdAt, seen: !!r.seenAt, sale: saleOut }
      if (group === 'alerts') {
        const { text, severity } = alertText(r.eventType, p, sale)
        return { ...base, eventType: r.eventType, severity, text, who: nameOf.get(r.userId) ?? null }
      }
      const applied = num(p.applied) ?? 0
      const byId = typeof p.appliedBy === 'string' && UUID_RE.test(p.appliedBy) ? p.appliedBy : r.userId
      return {
        ...base, eventType: r.eventType, severity: 'normal' as const,
        who: nameOf.get(byId) ?? null, amount: applied, percent: discountPercent(p, applied, sale), limited: p.clamped === true,
      }
    })

    return { items, total, page, pageSize }
  })

  // Mark some rows as seen. Only rows of THIS store that belong to the notification groups are marked; any other id is
  // silently skipped (and a repeated mark changes nothing).
  app.post('/api/admin/notifications/seen', guard, async (request, reply) => {
    const { ids } = (request.body ?? {}) as { ids?: unknown }
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_IDS || !ids.every((i) => typeof i === 'string' && UUID_RE.test(i))) {
      return reply.code(400).send({ error: 'No pudimos marcar esos avisos. Recarga la página e inténtalo de nuevo.' })
    }
    const tenantId = request.tenant.id
    const marked = await db.insert(notificationSeen)
      .select(db.select({ auditId: auditLog.id, tenantId: auditLog.tenantId, seenBy: sql<string>`${request.user.id}::uuid`.as('seen_by'), seenAt: sql<Date>`now()`.as('seen_at') })
        .from(auditLog)
        .where(and(eq(auditLog.tenantId, tenantId), inArray(auditLog.id, ids as string[]),
          inArray(auditLog.eventType, [...ALERT_EVENTS, DISCOUNT_EVENT]))))
      .onConflictDoNothing().returning({ id: notificationSeen.auditId })
    return { marked: marked.length }
  })

  // Mark everything of a group (optionally inside a date range) as seen.
  app.post('/api/admin/notifications/seen-all', guard, async (request, reply) => {
    const body = (request.body ?? {}) as { group?: unknown; from?: unknown; to?: unknown }
    const group = parseGroup(body.group)
    if (!group) return reply.code(400).send({ error: 'Elige qué avisos quieres marcar.' })
    const tenantId = request.tenant.id
    const marked = await db.insert(notificationSeen)
      .select(db.select({ auditId: auditLog.id, tenantId: auditLog.tenantId, seenBy: sql<string>`${request.user.id}::uuid`.as('seen_by'), seenAt: sql<Date>`now()`.as('seen_at') })
        .from(auditLog)
        .where(and(groupCondition(group, tenantId), ...rangeConditions(isoDate(body.from), isoDate(body.to)))))
      .onConflictDoNothing().returning({ id: notificationSeen.auditId })
    return { marked: marked.length }
  })
}
