/**
 * Worker job (every 10 minutes): landing demo cards expire after 24 h (.kiro/specs/landing.md).
 *  1. Expired and still active → status 'voided' and a card update: Apple gets voided:true (push + pull), Google gets
 *     state EXPIRED. Same path as an administrator voiding a card.
 *  2. Voided demo cards expired more than DEMO_DELETE_AFTER_MS ago → deleted (the card cascades to its movements,
 *     Apple registrations and notice log; the audit entries of its prize redemptions are removed too). The wait lets
 *     the phone receive "voided" before the row disappears.
 * Only rows with demo_expires_at set are touched, so a real card can never be voided or deleted here.
 */
import { db, loyaltyCards, auditLog } from '@storehub/db'
import { and, eq, inArray, isNotNull, lte } from 'drizzle-orm'
import { sendCardUpdate } from './push-dispatcher.js'
import { DEMO_DELETE_AFTER_MS } from './demo-logic.js'

const BATCH = 100
const CONCURRENCY = 5

type Log = (msg: string, extra?: Record<string, unknown>) => void

export async function expireDemoCards(opts: { log?: Log; shouldStop?: () => boolean; now?: Date } = {}): Promise<{ voided: number; deleted: number }> {
  const now = opts.now ?? new Date()
  const totals = { voided: 0, deleted: 0 }

  for (;;) {
    if (opts.shouldStop?.()) return totals
    const rows = await db.update(loyaltyCards).set({ status: 'voided' })
      .where(inArray(loyaltyCards.id, db.select({ id: loyaltyCards.id }).from(loyaltyCards)
        .where(and(isNotNull(loyaltyCards.demoExpiresAt), lte(loyaltyCards.demoExpiresAt, now), eq(loyaltyCards.status, 'active'))).limit(BATCH)))
      .returning({ id: loyaltyCards.id })
    if (rows.length === 0) break
    for (let i = 0; i < rows.length; i += CONCURRENCY) {
      await Promise.all(rows.slice(i, i + CONCURRENCY).map((r) => sendCardUpdate(r.id)))
    }
    totals.voided += rows.length
  }

  const cutoff = new Date(now.getTime() - DEMO_DELETE_AFTER_MS)
  for (;;) {
    if (opts.shouldStop?.()) return totals
    const old = await db.select({ id: loyaltyCards.id, tenantId: loyaltyCards.tenantId }).from(loyaltyCards)
      .where(and(isNotNull(loyaltyCards.demoExpiresAt), lte(loyaltyCards.demoExpiresAt, cutoff), eq(loyaltyCards.status, 'voided')))
      .limit(BATCH)
    if (old.length === 0) break
    const ids = old.map((r) => r.id)
    await db.transaction(async (tx) => {
      await tx.delete(auditLog).where(and(eq(auditLog.entityType, 'loyalty_card'), inArray(auditLog.entityId, ids)))
      await tx.delete(loyaltyCards).where(and(inArray(loyaltyCards.id, ids), isNotNull(loyaltyCards.demoExpiresAt)))
    })
    totals.deleted += old.length
  }
  if (totals.voided || totals.deleted) opts.log?.('loyalty demo expire', totals)
  return totals
}
