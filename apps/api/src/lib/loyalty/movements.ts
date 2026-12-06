/**
 * The one place where card movements are made: the visit stamp (and its daily limit) and the prize redemption. Used by
 * the loyalty scanner (routes/loyalty-admin.ts), the POS scan preview (routes/pos-loyalty.ts) and POS sales
 * (lib/loyalty/pos.ts), so each rule lives in one place.
 *
 * Daily limit: earn movements made by a person (performedBy not null: not welcome points nor adjustments) on the
 * business day of `at` (midnight in BUSINESS_TIMEZONE, not UTC). The 48 h around `at` are read with typed Drizzle
 * operators (a raw Date inside sql`` is not serializable by the driver) and bucketed by business day in code.
 */
import { db, loyaltyCards, loyaltyTransactions, auditLog } from '@storehub/db'
import { and, eq, gte, isNotNull, lte, sql } from 'drizzle-orm'
import { earnedPrizeNow } from '@storehub/schemas'
import { canEarnToday, countScansOnBusinessDay } from './scan-logic.js'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Executor = typeof db | Tx
type Card = typeof loyaltyCards.$inferSelect
type Program = { pointsPerVisit: number; maxScansPerDay: number; rewardThreshold: number | null; rewardDescription?: string | null }

const WINDOW_MS = 48 * 3600_000

/** Whether the card already got its stamps for the business day of `at`. */
export async function dailyLimitReached(ex: Executor, cardId: string, maxScansPerDay: number, at: Date = new Date()): Promise<boolean> {
  const near = await ex.select({ createdAt: loyaltyTransactions.createdAt }).from(loyaltyTransactions).where(and(
    eq(loyaltyTransactions.cardId, cardId), eq(loyaltyTransactions.type, 'earn'), isNotNull(loyaltyTransactions.performedBy),
    gte(loyaltyTransactions.createdAt, new Date(at.getTime() - WINDOW_MS)), lte(loyaltyTransactions.createdAt, new Date(at.getTime() + WINDOW_MS)),
  ))
  return !canEarnToday(countScansOnBusinessDay(near.map((r) => r.createdAt), at), maxScansPerDay)
}

/**
 * Give the stamp. The caller holds the card row lock (SELECT … FOR UPDATE in the same transaction) and has already
 * checked the card/program status and the daily limit. `at` is when the visit happened (now, or the sale's day).
 */
export async function addStamp(tx: Tx, card: Card, program: Program, o: { at: Date; userId: string; note?: string | null; saleId?: string | null }) {
  const earned = program.pointsPerVisit
  const [updated] = await tx.update(loyaltyCards).set({
    points: sql`${loyaltyCards.points} + ${earned}`,
    totalVisits: sql`${loyaltyCards.totalVisits} + 1`,
    // A backdated visit never moves the last visit back in time.
    lastScanAt: sql`greatest(${loyaltyCards.lastScanAt}, ${o.at.toISOString()}::timestamp)`,
  }).where(eq(loyaltyCards.id, card.id)).returning()
  const [earnTx] = await tx.insert(loyaltyTransactions).values({
    tenantId: card.tenantId, cardId: card.id, type: 'earn', points: earned, balanceAfter: updated.points,
    performedBy: o.userId, note: o.note ?? null, saleId: o.saleId ?? null, createdAt: o.at,
  }).returning({ id: loyaltyTransactions.id })
  return { updated, earned, earnTxId: earnTx.id, prizeEarned: earnedPrizeNow(card.points, updated.points, program.rewardThreshold) }
}

/**
 * Redeem one prize: subtract the program's goal, record the movement and the audit entry. The caller holds the card
 * row lock and has checked the card is active. Returns null when there is no prize to give (no goal configured or
 * not enough points), so the caller decides what to answer.
 */
export async function redeemPrize(tx: Tx, card: Card, program: Program, o: { userId: string; requestId?: string | null; saleId?: string | null }) {
  const threshold = program.rewardThreshold
  if (!threshold || threshold <= 0 || card.points < threshold) return null
  const description = program.rewardDescription?.trim() || 'Premio'
  const [updated] = await tx.update(loyaltyCards).set({ points: sql`${loyaltyCards.points} - ${threshold}` })
    .where(eq(loyaltyCards.id, card.id)).returning()
  const [redeemTx] = await tx.insert(loyaltyTransactions).values({
    tenantId: card.tenantId, cardId: card.id, type: 'redeem', points: -threshold, balanceAfter: updated.points,
    performedBy: o.userId, note: description, requestId: o.requestId ?? null, saleId: o.saleId ?? null,
  }).returning({ id: loyaltyTransactions.id })
  await tx.insert(auditLog).values({
    tenantId: card.tenantId, userId: o.userId, eventType: 'loyalty_redeem', entityType: 'loyalty_card', entityId: card.id,
    payload: { requestId: o.requestId ?? null, saleId: o.saleId ?? null, reward: description, pointsBefore: card.points, pointsAfter: updated.points },
  })
  return { updated, description, redeemTxId: redeemTx.id, threshold }
}
