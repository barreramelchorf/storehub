import type { FastifyInstance } from 'fastify'
import { db, cashSessions, cashMovements, sales } from '@storehub/db'
import { eq, and, sql, inArray } from 'drizzle-orm'
import { expectedCashFrom, closedWithoutMovements } from '@storehub/schemas'
import { authenticate } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'
import { selectMovements } from '../lib/cash-movements.js'

const TZ = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
function businessDate(d = new Date()): string {
  return d.toLocaleDateString('en-CA', { timeZone: TZ }) // YYYY-MM-DD
}
const round2 = (n: number) => Math.round(n * 100) / 100

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Executor = typeof db | Tx

// Compute cash reconciliation for a session: sum approved sales by method
// linked to this session. Only cash counts toward expected drawer cash.
export async function computeSessionTotals(tenantId: string, sessionId: string, ex: Executor = db) {
  const rows = await ex.select({
    method: sales.paymentMethod,
    total: sql<number>`COALESCE(SUM(${sales.total}::numeric), 0)`,
  }).from(sales).where(and(
    eq(sales.tenantId, tenantId),
    eq(sales.cashSessionId, sessionId),
    eq(sales.status, 'approved'),
  )).groupBy(sales.paymentMethod)

  const byMethod: Record<string, number> = { cash: 0, card: 0, transfer: 0, other: 0 }
  for (const r of rows) byMethod[r.method] = round2(Number(r.total))
  return byMethod
}

// Active (not voided) cash movements of a session, in cents. Voided ones never count.
export async function movementTotals(tenantId: string, sessionId: string, ex: Executor = db) {
  const rows = await ex.select({
    direction: cashMovements.direction,
    total: sql<string>`COALESCE(SUM(${cashMovements.amountCents}), 0)`,
  }).from(cashMovements).where(and(
    eq(cashMovements.tenantId, tenantId),
    eq(cashMovements.cashSessionId, sessionId),
    sql`${cashMovements.voidedAt} IS NULL`,
  )).groupBy(cashMovements.direction)
  let inCents = 0, outCents = 0
  for (const r of rows) { if (r.direction === 'in') inCents = Number(r.total); else outCents = Number(r.total) }
  return { inCents, outCents }
}

// Expected cash right now for an open session: the same formula the close uses (expectedCashFrom).
export async function currentExpectedCash(tenantId: string, session: { id: string; openingFloat: string }, ex: Executor = db) {
  const byMethod = await computeSessionTotals(tenantId, session.id, ex)
  const mv = await movementTotals(tenantId, session.id, ex)
  return { byMethod, ...mv, expectedCash: expectedCashFrom(Number(session.openingFloat), byMethod.cash, mv.inCents, mv.outCents) }
}

export async function cashSessionRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  // Current open session (or null)
  app.get('/api/admin/cash-session/current', { preHandler: requirePermission('sales.create') }, async (request) => {
    const open = await db.query.cashSessions.findFirst({
      where: (c, { eq, and }) => and(eq(c.tenantId, request.tenant.id), eq(c.status, 'open')),
    })
    return open ?? null
  })

  // Last closing count — for prefilling the opening float. Minimal data, so it's
  // available to any cashier (sales.create) without exposing full history.
  app.get('/api/admin/cash-session/last-close', { preHandler: requirePermission('sales.create') }, async (request) => {
    const last = await db.query.cashSessions.findFirst({
      where: (c, { eq, and }) => and(eq(c.tenantId, request.tenant.id), eq(c.status, 'closed')),
      orderBy: (c, { desc }) => [desc(c.closedAt)],
      columns: { closingCount: true },
    })
    return { closingCount: last?.closingCount ?? null }
  })

  // Open a session
  app.post('/api/admin/cash-session/open', { preHandler: requirePermission('sales.create') }, async (request, reply) => {
    const { openingFloat } = request.body as { openingFloat?: number }
    if (openingFloat === undefined || openingFloat < 0) {
      return reply.code(400).send({ error: 'El fondo inicial (openingFloat) es requerido y debe ser >= 0' })
    }
    const tenantId = request.tenant.id

    // Block if there's already an open session (possibly from a previous day = forgot to close)
    const existingOpen = await db.query.cashSessions.findFirst({
      where: (c, { eq, and }) => and(eq(c.tenantId, tenantId), eq(c.status, 'open')),
    })
    if (existingOpen) {
      const today = businessDate()
      if (existingOpen.businessDate !== today) {
        return reply.code(409).send({ error: 'Hay una caja abierta de un día anterior sin cerrar. Ciérrala primero.', pendingSessionId: existingOpen.id, pendingBusinessDate: existingOpen.businessDate })
      }
      return reply.code(409).send({ error: 'Ya hay una caja abierta', openSessionId: existingOpen.id })
    }

    // One open per day: block if a session already exists for today (open or closed)
    const today = businessDate()
    const todaySession = await db.query.cashSessions.findFirst({
      where: (c, { eq, and }) => and(eq(c.tenantId, tenantId), eq(c.businessDate, today)),
    })
    if (todaySession) {
      return reply.code(409).send({ error: 'Ya se abrió caja hoy. Solo se permite una apertura por día.' })
    }

    const [session] = await db.insert(cashSessions).values({
      tenantId,
      status: 'open',
      openedBy: request.user.id,
      openingFloat: String(round2(openingFloat)),
      businessDate: today,
    }).returning()

    return reply.code(201).send(session)
  })

  // Close a session (blind count): client sends closingCount, server reveals difference
  app.post('/api/admin/cash-session/close', { preHandler: requirePermission('sales.create') }, async (request, reply) => {
    const { closingCount } = request.body as { closingCount?: number }
    if (closingCount === undefined || closingCount < 0) {
      return reply.code(400).send({ error: 'El conteo de cierre (closingCount) es requerido y debe ser >= 0' })
    }
    const tenantId = request.tenant.id

    // The session row is locked until the close commits: a cash movement being registered at the same time waits for
    // it and then finds the session closed (409), so no movement can slip in after the expected cash was computed.
    const closed = await db.transaction(async (tx) => {
      const [session] = await tx.select().from(cashSessions)
        .where(and(eq(cashSessions.tenantId, tenantId), eq(cashSessions.status, 'open'))).for('update')
      if (!session) return null

      const { byMethod, inCents, outCents, expectedCash } = await currentExpectedCash(tenantId, session, tx)
      const difference = round2(closingCount - expectedCash)
      const lateClose = session.businessDate !== businessDate()

      const [row] = await tx.update(cashSessions).set({
        status: 'closed',
        closedBy: request.user.id,
        closedAt: new Date(),
        closingCount: String(round2(closingCount)),
        expectedCash: String(expectedCash),
        difference: String(difference),
        cashSales: String(byMethod.cash),
        cardSales: String(byMethod.card),
        transferSales: String(byMethod.transfer),
        otherSales: String(byMethod.other),
        lateClose,
      }).where(and(eq(cashSessions.id, session.id), eq(cashSessions.tenantId, tenantId))).returning()

      const items = await selectMovements(tx, tenantId, [eq(cashMovements.cashSessionId, session.id)])
      return { ...row, movements: { inCents, outCents, items } }
    })
    if (!closed) return reply.code(400).send({ error: 'No hay una caja abierta para cerrar' })

    return closed
  })

  // Reopen a session closed by accident — requires cash.view
  app.post('/api/admin/cash-session/:id/reopen', { preHandler: requirePermission('cash.view') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const tenantId = request.tenant.id

    // Can't reopen if another session is already open
    const anyOpen = await db.query.cashSessions.findFirst({
      where: (c, { eq, and }) => and(eq(c.tenantId, tenantId), eq(c.status, 'open')),
    })
    if (anyOpen) return reply.code(409).send({ error: 'Ya hay una caja abierta; no se puede reabrir otra' })

    const session = await db.query.cashSessions.findFirst({
      where: (c, { eq, and }) => and(eq(c.id, id), eq(c.tenantId, tenantId)),
    })
    if (!session) return reply.code(404).send({ error: 'Sesión no encontrada' })
    if (session.status !== 'closed') return reply.code(400).send({ error: 'La sesión no está cerrada' })

    const [reopened] = await db.update(cashSessions).set({
      status: 'open', closedBy: null, closedAt: null, closingCount: null,
      expectedCash: null, difference: null, cashSales: null, cardSales: null,
      transferSales: null, otherSales: null,
    }).where(and(eq(cashSessions.id, id), eq(cashSessions.tenantId, tenantId))).returning()

    return reopened
  })

  // History (list closed/open sessions, newest first) — requires cash.view
  app.get('/api/admin/cash-sessions', { preHandler: requirePermission('cash.view') }, async (request) => {
    const { page = '1', pageSize = '30' } = request.query as Record<string, string>
    const limit = Math.min(Number(pageSize), 100)
    const offset = (Number(page) - 1) * limit
    const items = await db.query.cashSessions.findMany({
      where: (c, { eq }) => eq(c.tenantId, request.tenant.id),
      orderBy: (c, { desc }) => [desc(c.openedAt)],
      limit, offset,
    })
    // Movements per session (one grouped query for the page). A session closed by an old API version ignored them:
    // closedWithoutMovements carries the corrected numbers (the stored ones are not rewritten).
    const ids = items.map((i) => i.id)
    const grouped = ids.length ? await db.select({
      sessionId: cashMovements.cashSessionId,
      direction: cashMovements.direction,
      total: sql<string>`COALESCE(SUM(${cashMovements.amountCents}), 0)`,
      count: sql<string>`COUNT(*)`,
    }).from(cashMovements).where(and(
      eq(cashMovements.tenantId, request.tenant.id),
      inArray(cashMovements.cashSessionId, ids),
      sql`${cashMovements.voidedAt} IS NULL`,
    )).groupBy(cashMovements.cashSessionId, cashMovements.direction) : []
    const out = items.map((s) => {
      const m = { inCents: 0, outCents: 0, count: 0 }
      for (const g of grouped.filter((x) => x.sessionId === s.id)) {
        if (g.direction === 'in') m.inCents = Number(g.total); else m.outCents = Number(g.total)
        m.count += Number(g.count)
      }
      const fix = s.status === 'closed' ? closedWithoutMovements({
        openingFloat: Number(s.openingFloat),
        cashSales: s.cashSales == null ? null : Number(s.cashSales),
        expectedCash: s.expectedCash == null ? null : Number(s.expectedCash),
        closingCount: s.closingCount == null ? null : Number(s.closingCount),
      }, m.inCents, m.outCents) : null
      return { ...s, movements: m, closedWithoutMovements: fix }
    })
    return { items: out, page: Number(page), pageSize: limit }
  })
}
