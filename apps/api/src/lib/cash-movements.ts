import type { FastifyRequest } from 'fastify'
import { db, cashMovements, cashSessions, users, auditLog } from '@storehub/db'
import { and, eq, desc, type SQL } from 'drizzle-orm'
import { EXCEEDS_PROBE_THRESHOLD } from '@storehub/schemas'
import { getRedis } from './redis.js'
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

const EXCEEDS_COUNT_TTL_S = 2 * 24 * 3600

/**
 * Count one CASH_MOVEMENT_EXCEEDS_EXPECTED answer for (session, user). From the 3rd on, someone may be probing the expected
 * cash (the close is a blind count): ONE audit_log row `cash_movement_exceeds_probe` per session and user, never one per
 * attempt. Counter in Redis (shared by every pod); Redis down or not configured: skipped (fail open, the per-minute limit
 * on the route stays). The row check below keeps it at one even if the counter is lost.
 */
export async function recordExceedsAnswer(tenantId: string, sessionId: string, userId: string, log?: Pick<FastifyRequest['log'], 'warn' | 'error'>): Promise<number> {
  const redis = getRedis()
  if (!redis) return 0
  try {
    const key = `cash:exceeds:${tenantId}:${sessionId}:${userId}`
    const n = await redis.incr(key)
    if (n === 1) await redis.expire(key, EXCEEDS_COUNT_TTL_S)
    if (n >= EXCEEDS_PROBE_THRESHOLD) {
      const [done] = await db.select({ id: auditLog.id }).from(auditLog).where(and(
        eq(auditLog.tenantId, tenantId), eq(auditLog.eventType, 'cash_movement_exceeds_probe'),
        eq(auditLog.entityId, sessionId), eq(auditLog.userId, userId),
      )).limit(1)
      if (!done) {
        await db.insert(auditLog).values({
          tenantId, userId, eventType: 'cash_movement_exceeds_probe', entityType: 'cash_session', entityId: sessionId,
          payload: { sessionId, userId, exceedsAnswers: n, threshold: EXCEEDS_PROBE_THRESHOLD },
        })
        log?.warn({ userId, sessionId }, 'cash movements: repeated "exit bigger than expected" answers for one user in one session')
      }
    }
    return n
  } catch (err) {
    log?.warn({ err: String((err as Error)?.message ?? err) }, 'cash movements: exceeds probe check skipped')
    return 0
  }
}
