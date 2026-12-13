import { db, cashMovements, cashSessions, users } from '@storehub/db'
import { and, eq, desc, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

export type MovementItem = {
  id: string; sessionId: string; businessDate: string; sessionStatus: string; direction: string; category: string; amountCents: number
  reason: string; createdBy: string; createdByName: string | null; createdAt: Date
  voidedAt: Date | null; voidedBy: string | null; voidedByName: string | null; voidReason: string | null
}

/** Movements (newest first) with who registered/voided them. Callers add the tenant_id condition themselves via `where`. */
export async function selectMovements(ex: typeof db | Tx, tenantId: string, where: SQL[], opts: { limit?: number; offset?: number } = {}): Promise<MovementItem[]> {
  const creator = alias(users, 'creator')
  const voider = alias(users, 'voider')
  const q = ex.select({
    id: cashMovements.id,
    sessionId: cashMovements.cashSessionId,
    businessDate: cashSessions.businessDate,
    sessionStatus: cashSessions.status,
    direction: cashMovements.direction,
    category: cashMovements.category,
    amountCents: cashMovements.amountCents,
    reason: cashMovements.reason,
    createdBy: cashMovements.createdBy,
    createdByName: creator.username,
    createdByEmail: creator.email,
    createdAt: cashMovements.createdAt,
    voidedAt: cashMovements.voidedAt,
    voidedBy: cashMovements.voidedBy,
    voidedByName: voider.username,
    voidedByEmail: voider.email,
    voidReason: cashMovements.voidReason,
  }).from(cashMovements)
    .innerJoin(cashSessions, and(eq(cashSessions.id, cashMovements.cashSessionId), eq(cashSessions.tenantId, cashMovements.tenantId)))
    .innerJoin(creator, eq(creator.id, cashMovements.createdBy))
    .leftJoin(voider, eq(voider.id, cashMovements.voidedBy))
    .where(and(eq(cashMovements.tenantId, tenantId), ...where))
    .orderBy(desc(cashMovements.createdAt), desc(cashMovements.id))
  const rows = await (opts.limit !== undefined ? q.limit(opts.limit).offset(opts.offset ?? 0) : q)
  return rows.map(({ createdByEmail, voidedByEmail, ...r }) => ({
    ...r,
    createdByName: r.createdByName ?? createdByEmail,
    voidedByName: r.voidedBy ? (r.voidedByName ?? voidedByEmail) : null,
  }))
}
