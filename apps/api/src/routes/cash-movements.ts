import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { db, cashMovements, cashSessions, auditLog, users } from '@storehub/db'
import { eq, and, sql, type SQL } from 'drizzle-orm'
import { isCalendarYmd, checkMovement, exitExceedsExpected, CASH_MOVEMENT_REASON_MAX, CASH_MOVEMENT_REASON_MIN } from '@storehub/schemas'
import { authenticate } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'
import { currentExpectedCash } from './cash-sessions.js'
import { selectMovements, recordExceedsAnswer } from '../lib/cash-movements.js'
import { CASH_MOVEMENT_LIMIT, cashMovementRateKey } from '../lib/rate-limits.js'

const TZ = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Shape only; the business rules (categories per direction, amount, reason) are in checkMovement (shared with the POS).
const createSchema = z.object({
  requestId: z.string().uuid(),
  direction: z.unknown(), category: z.unknown(), amountCents: z.unknown(), reason: z.unknown(),
  confirmExceeds: z.boolean().optional(),
})
const voidSchema = z.object({ reason: z.string() })

const isUniqueViolation = (e: any) => e?.code === '23505' || e?.cause?.code === '23505'

/**
 * Cash movements: cash that enters or leaves the drawer outside a sale (spec .kiro/specs/cash-sessions.md, Fase 2A).
 * Every query filters by the tenant of the token. Registering and closing lock the same session row (FOR UPDATE).
 */
export async function cashMovementRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  app.post('/api/admin/cash-movements', {
    preHandler: requirePermission('sales.create'),
    config: { rateLimit: { ...CASH_MOVEMENT_LIMIT, hook: 'preHandler' as const, keyGenerator: cashMovementRateKey } },
  }, async (request, reply) => {
    const parsed = createSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Revisa los datos del movimiento.', code: 'INVALID_MOVEMENT' })
    const { requestId, confirmExceeds } = parsed.data
    const input = { direction: parsed.data.direction, category: parsed.data.category, amountCents: parsed.data.amountCents, reason: parsed.data.reason }
    const check = checkMovement(input)
    if (!check.ok) return reply.code(400).send({ error: check.error, code: 'INVALID_MOVEMENT' })
    const direction = input.direction as 'in' | 'out'
    const amountCents = input.amountCents as number
    const category = input.category as string
    const reason = (input.reason as string).trim()
    const tenantId = request.tenant.id

    // Same request sent twice (retry, double tap): answer with the movement already registered, even if the session
    // was closed in between.
    const findDuplicate = async () => (await db.select().from(cashMovements).where(and(eq(cashMovements.tenantId, tenantId), eq(cashMovements.clientRequestId, requestId))))[0]
    const earlier = await findDuplicate()
    if (earlier) return reply.code(200).send({ ...earlier, duplicate: true })

    if ((request.tenant.config as any)?.modules?.cashSessions !== true) {
      return reply.code(409).send({ error: 'La apertura y cierre de caja no está activa en esta tienda.', code: 'CASH_SESSIONS_DISABLED' })
    }

    try {
      const result = await db.transaction(async (tx) => {
        // Locks the session until this commit: the close waits for us, and we wait for a close in progress.
        const [session] = await tx.select().from(cashSessions)
          .where(and(eq(cashSessions.tenantId, tenantId), eq(cashSessions.status, 'open'))).for('update')
        if (!session) return { kind: 'no-session' as const }

        const again = (await tx.select().from(cashMovements).where(and(eq(cashMovements.tenantId, tenantId), eq(cashMovements.clientRequestId, requestId))))[0]
        if (again) return { kind: 'duplicate' as const, row: again }

        if (direction === 'out' && !confirmExceeds) {
          const { expectedCash } = await currentExpectedCash(tenantId, session, tx)
          if (exitExceedsExpected(direction, amountCents, expectedCash)) return { kind: 'exceeds' as const, sessionId: session.id }
        }

        const [row] = await tx.insert(cashMovements).values({
          tenantId, cashSessionId: session.id, direction, category, amountCents, reason,
          createdBy: request.user.id, clientRequestId: requestId,
        }).returning()
        await tx.insert(auditLog).values({
          tenantId, userId: request.user.id, eventType: 'cash_movement_created', entityType: 'cash_movement', entityId: row.id,
          payload: { sessionId: session.id, direction, category, amountCents, reason, requestId, exceedsConfirmed: direction === 'out' && confirmExceeds === true },
        })
        return { kind: 'created' as const, row }
      })

      if (result.kind === 'no-session') return reply.code(409).send({ error: 'Debes abrir la caja antes de registrar movimientos de efectivo.', code: 'CASH_SESSION_REQUIRED' })
      if (result.kind === 'exceeds') await recordExceedsAnswer(tenantId, result.sessionId, request.user.id, request.log)
      if (result.kind === 'exceeds') return reply.code(409).send({ error: 'Esta salida es mayor que el efectivo que debería haber en la caja.', code: 'CASH_MOVEMENT_EXCEEDS_EXPECTED' })
      if (result.kind === 'duplicate') return reply.code(200).send({ ...result.row, duplicate: true })
      return reply.code(201).send(result.row)
    } catch (e) {
      // Safety net behind the session lock: the unique index (tenant_id, client_request_id).
      if (isUniqueViolation(e)) {
        const dup = await findDuplicate()
        if (dup) return reply.code(200).send({ ...dup, duplicate: true })
      }
      throw e
    }
  })

  // Movements of the open session, for the cashier (to see what was already registered). No expected cash, no totals.
  app.get('/api/admin/cash-session/current/movements', { preHandler: requirePermission('sales.create') }, async (request) => {
    const session = await db.query.cashSessions.findFirst({
      where: (c, { eq, and }) => and(eq(c.tenantId, request.tenant.id), eq(c.status, 'open')),
      columns: { id: true },
    })
    if (!session) return { items: [] }
    return { items: await selectMovements(db, request.tenant.id, [eq(cashMovements.cashSessionId, session.id)]) }
  })

  app.get('/api/admin/cash-movements', { preHandler: requirePermission('cash.view') }, async (request, reply) => {
    const q = request.query as Record<string, string | undefined>
    const tenantId = request.tenant.id
    const bad = (error: string) => reply.code(400).send({ error })

    const where: SQL[] = []
    const dayOf = sql`(${cashMovements.createdAt} AT TIME ZONE 'UTC' AT TIME ZONE ${TZ})::date`
    if (q.from) { if (!isCalendarYmd(q.from)) return bad('Fecha inicial inválida.'); where.push(sql`${dayOf} >= ${q.from}::date`) }
    if (q.to) { if (!isCalendarYmd(q.to)) return bad('Fecha final inválida.'); where.push(sql`${dayOf} <= ${q.to}::date`) }
    if (q.direction) { if (q.direction !== 'in' && q.direction !== 'out') return bad('Tipo inválido.'); where.push(eq(cashMovements.direction, q.direction)) }
    if (q.category) where.push(eq(cashMovements.category, q.category))
    if (q.userId) { if (!UUID.test(q.userId)) return bad('Usuario inválido.'); where.push(eq(cashMovements.createdBy, q.userId)) }
    if (q.sessionId) { if (!UUID.test(q.sessionId)) return bad('Sesión inválida.'); where.push(eq(cashMovements.cashSessionId, q.sessionId)) }
    const status = q.status ?? 'all'
    if (!['all', 'active', 'voided'].includes(status)) return bad('Estado inválido.')
    if (status === 'active') where.push(sql`${cashMovements.voidedAt} IS NULL`)
    if (status === 'voided') where.push(sql`${cashMovements.voidedAt} IS NOT NULL`)

    const page = Math.max(1, Number.parseInt(q.page ?? '1', 10) || 1)
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(q.pageSize ?? '50', 10) || 50))

    const items = await selectMovements(db, tenantId, where, { limit: pageSize, offset: (page - 1) * pageSize })

    // Totals over the WHOLE filter (not just the page); voided movements are counted apart and never add up.
    const rows = await db.select({
      direction: cashMovements.direction,
      category: cashMovements.category,
      voided: sql<boolean>`${cashMovements.voidedAt} IS NOT NULL`,
      count: sql<string>`COUNT(*)`,
      total: sql<string>`COALESCE(SUM(${cashMovements.amountCents}), 0)`,
    }).from(cashMovements).where(and(eq(cashMovements.tenantId, tenantId), ...where))
      .groupBy(cashMovements.direction, cashMovements.category, sql`${cashMovements.voidedAt} IS NOT NULL`)
    let inCents = 0, outCents = 0, voidedCount = 0
    const byCategory: { direction: string; category: string; count: number; totalCents: number }[] = []
    for (const r of rows) {
      if (r.voided) { voidedCount += Number(r.count); continue }
      byCategory.push({ direction: r.direction, category: r.category, count: Number(r.count), totalCents: Number(r.total) })
      if (r.direction === 'in') inCents += Number(r.total); else outCents += Number(r.total)
    }
    // People who ever registered a movement in this store: options of the "usuario" filter (a manager has no users.manage).
    const people = await db.selectDistinct({ id: users.id, username: users.username, email: users.email }).from(cashMovements)
      .innerJoin(users, eq(users.id, cashMovements.createdBy)).where(eq(cashMovements.tenantId, tenantId))
    return { items, page, pageSize, users: people.map((u) => ({ id: u.id, name: u.username ?? u.email })), totals: { byCategory, inCents, outCents, netCents: inCents - outCents, voidedCount } }
  })

  app.post('/api/admin/cash-movements/:id/void', { preHandler: requirePermission('cash.view') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = voidSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Escribe el motivo de la anulación.', code: 'INVALID_MOVEMENT' })
    const voidReason = parsed.data.reason.trim()
    if (voidReason.length < CASH_MOVEMENT_REASON_MIN || voidReason.length > CASH_MOVEMENT_REASON_MAX) {
      return reply.code(400).send({ error: `El motivo de la anulación debe tener entre ${CASH_MOVEMENT_REASON_MIN} y ${CASH_MOVEMENT_REASON_MAX} letras.`, code: 'INVALID_MOVEMENT' })
    }
    const tenantId = request.tenant.id
    const notFound = () => reply.code(404).send({ error: 'Movimiento no encontrado.' })
    if (!UUID.test(id)) return notFound()

    const first = (await db.select().from(cashMovements).where(and(eq(cashMovements.id, id), eq(cashMovements.tenantId, tenantId))))[0]
    if (!first) return notFound()

    const result = await db.transaction(async (tx) => {
      // Same lock order as register and close: session first.
      const [session] = await tx.select().from(cashSessions)
        .where(and(eq(cashSessions.id, first.cashSessionId), eq(cashSessions.tenantId, tenantId))).for('update')
      const [mv] = await tx.select().from(cashMovements).where(and(eq(cashMovements.id, id), eq(cashMovements.tenantId, tenantId)))
      if (!session || !mv) return { kind: 'not-found' as const }
      if (mv.voidedAt) return { kind: 'voided' as const }
      if (session.status !== 'open') return { kind: 'closed' as const }
      const [row] = await tx.update(cashMovements).set({ voidedAt: new Date(), voidedBy: request.user.id, voidReason })
        .where(and(eq(cashMovements.id, id), eq(cashMovements.tenantId, tenantId), sql`${cashMovements.voidedAt} IS NULL`)).returning()
      if (!row) return { kind: 'voided' as const }
      await tx.insert(auditLog).values({
        tenantId, userId: request.user.id, eventType: 'cash_movement_voided', entityType: 'cash_movement', entityId: id,
        payload: { sessionId: mv.cashSessionId, direction: mv.direction, category: mv.category, amountCents: mv.amountCents, reason: mv.reason, voidReason },
      })
      return { kind: 'ok' as const, row }
    })

    if (result.kind === 'not-found') return notFound()
    if (result.kind === 'voided') return reply.code(409).send({ error: 'Este movimiento ya estaba anulado.', code: 'ALREADY_VOIDED' })
    if (result.kind === 'closed') return reply.code(409).send({ error: 'La caja de este movimiento ya está cerrada. Reábrela para anularlo.', code: 'CASH_SESSION_CLOSED' })
    return result.row
  })
}
