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
import { earnedPrizeNow, formatMoney, formatShortDate, MAX_MONEY_BALANCE_CENTS } from '@storehub/schemas'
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

// ─── Money movements (gift cards; cashback reuses them) ──────────────────────
// Same contract as the stamp movements: the caller holds the card row lock (SELECT … FOR UPDATE in the same
// transaction) and has checked the tenant, the card/program status and the card type. Amounts are integer cents.
// The balance can never go negative: the UPDATE itself refuses (`balance_cents >= x`) and the table has a CHECK.
// `points` is untouched (it is stamps only); the ledger row carries points 0 and the signed amount.

/** Largest balance a card can hold ($1,000,000.00): keeps the integer column far from overflowing. */
export const MAX_BALANCE_CENTS = MAX_MONEY_BALANCE_CENTS

export type MoneyFailure = 'insufficient' | 'over_max' | 'invalid' | 'already_reversed' | 'not_reversible' | 'wrong_card' | 'expired'
// renewExpiresAt (loads only): the card's balance expiry after this load (P1: a load renews the whole card).
// undefined = keep the card's date; null = remove it (the balance no longer expires); a Date = the new expiry.
type MoneyOpts = { amountCents: number; userId: string; requestId?: string | null; note?: string | null; saleId?: string | null; at?: Date; purchaseCents?: number | null; parentTxId?: string | null; renewExpiresAt?: Date | null }

const validCents = (n: number) => Number.isInteger(n) && n > 0 && n <= MAX_BALANCE_CENTS

async function moneyLedger(tx: Tx, card: Card, updated: Card, type: 'topup' | 'cashback' | 'spend' | 'adjust' | 'reversal', deltaCents: number, o: {
  userId: string; requestId?: string | null; note?: string | null; saleId?: string | null; at?: Date; purchaseCents?: number | null; parentTxId?: string | null; reversesTxId?: string | null
}) {
  const [row] = await tx.insert(loyaltyTransactions).values({
    tenantId: card.tenantId, cardId: card.id, type, points: 0, balanceAfter: updated.points,
    amountCents: deltaCents, balanceAfterCents: updated.balanceCents, purchaseCents: o.purchaseCents ?? null,
    performedBy: o.userId, note: o.note ?? null, requestId: o.requestId ?? null, saleId: o.saleId ?? null,
    parentTxId: o.parentTxId ?? null, reversesTxId: o.reversesTxId ?? null,
    // clock_timestamp() (not the transaction's now()): the two movements of one operation keep their order in the history.
    createdAt: o.at ?? sql`clock_timestamp()`,
  }).returning({ id: loyaltyTransactions.id })
  await tx.insert(auditLog).values({
    tenantId: card.tenantId, userId: o.userId, eventType: `loyalty_balance_${type}`, entityType: 'loyalty_card', entityId: card.id,
    payload: { txId: row.id, requestId: o.requestId ?? null, saleId: o.saleId ?? null, amountCents: deltaCents, balanceBeforeCents: card.balanceCents, balanceAfterCents: updated.balanceCents },
  })
  return row.id
}

/** Add money to the card: sale of a gift card or reload ('topup', default) or cashback earned in a purchase ('cashback'). */
export async function loadBalance(tx: Tx, card: Card, o: MoneyOpts & { type?: 'topup' | 'cashback' }): Promise<{ ok: true; updated: Card; txId: string } | { ok: false; reason: MoneyFailure }> {
  if (!validCents(o.amountCents)) return { ok: false, reason: 'invalid' }
  const at = o.at ?? new Date()
  const [updated] = await tx.update(loyaltyCards).set({
    balanceCents: sql`${loyaltyCards.balanceCents} + ${o.amountCents}`,
    lastScanAt: sql`greatest(${loyaltyCards.lastScanAt}, ${at.toISOString()}::timestamp)`,
    ...(o.renewExpiresAt !== undefined ? { expiresAt: o.renewExpiresAt } : {}),
  }).where(and(eq(loyaltyCards.id, card.id), sql`${loyaltyCards.balanceCents} + ${o.amountCents} <= ${MAX_BALANCE_CENTS}`)).returning()
  if (!updated) return { ok: false, reason: 'over_max' }
  return { ok: true, updated, txId: await moneyLedger(tx, card, updated, o.type ?? 'topup', o.amountCents, o) }
}

/** Take money off the card (payment with the balance). Refuses, changing nothing, when the balance is not enough. */
export async function spendBalance(tx: Tx, card: Card, o: MoneyOpts): Promise<{ ok: true; updated: Card; txId: string } | { ok: false; reason: MoneyFailure }> {
  if (!validCents(o.amountCents)) return { ok: false, reason: 'invalid' }
  const at = o.at ?? new Date()
  // An expired balance cannot be spent (callers run expireIfDue first; this is the second line of defence).
  if (card.expiresAt && card.expiresAt.getTime() < at.getTime()) return { ok: false, reason: 'expired' }
  const [updated] = await tx.update(loyaltyCards).set({
    balanceCents: sql`${loyaltyCards.balanceCents} - ${o.amountCents}`,
    lastScanAt: sql`greatest(${loyaltyCards.lastScanAt}, ${at.toISOString()}::timestamp)`,
  }).where(and(eq(loyaltyCards.id, card.id), sql`${loyaltyCards.balanceCents} >= ${o.amountCents}`)).returning()
  if (!updated) return { ok: false, reason: 'insufficient' }
  return { ok: true, updated, txId: await moneyLedger(tx, card, updated, 'spend', -o.amountCents, o) }
}

/** Manual correction by an administrator (positive or negative). Never recorded when it would leave a negative balance. */
export async function adjustBalance(tx: Tx, card: Card, o: { deltaCents: number; userId: string; note: string }): Promise<{ ok: true; updated: Card; txId: string } | { ok: false; reason: MoneyFailure }> {
  if (!Number.isInteger(o.deltaCents) || o.deltaCents === 0 || Math.abs(o.deltaCents) > MAX_BALANCE_CENTS) return { ok: false, reason: 'invalid' }
  const [updated] = await tx.update(loyaltyCards).set({ balanceCents: sql`${loyaltyCards.balanceCents} + ${o.deltaCents}` })
    .where(and(eq(loyaltyCards.id, card.id), sql`${loyaltyCards.balanceCents} + ${o.deltaCents} >= 0`, sql`${loyaltyCards.balanceCents} + ${o.deltaCents} <= ${MAX_BALANCE_CENTS}`)).returning()
  if (!updated) return { ok: false, reason: o.deltaCents < 0 ? 'insufficient' : 'over_max' }
  return { ok: true, updated, txId: await moneyLedger(tx, card, updated, 'adjust', o.deltaCents, o) }
}

type LedgerRow = typeof loyaltyTransactions.$inferSelect

/**
 * Part 5: when the card's balance expired (expires_at in the past) and it still has money, zero it with an `expire`
 * movement (no user: the system did it). The caller holds the row lock. Every money operation calls this first, so an
 * old balance can never be spent nor kept alive by a new load that renews the date; the periodic sweep
 * (balance-expiry.ts) does the same for cards nobody touches. Idempotent: the caller holds the row lock and a card is
 * only expired while it still has money, so a retry or a second sweep finds balance 0 and does nothing (a later amount
 * on a card whose date passed, which no money path allows, would expire on its own). Returns the card and the cents.
 * `triggeredBy`: the user whose operation found the expired balance (audit entry); omitted by the sweep.
 */
export async function expireIfDue(tx: Tx, card: Card, now: Date = new Date(), o: { triggeredBy?: string | null; timeZone?: string } = {}): Promise<{ card: Card; expiredCents: number }> {
  const timeZone = o.timeZone ?? process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
  if (!card.expiresAt || card.expiresAt.getTime() >= now.getTime() || card.balanceCents <= 0) return { card, expiredCents: 0 }
  const [updated] = await tx.update(loyaltyCards).set({ balanceCents: 0 }).where(eq(loyaltyCards.id, card.id)).returning()
  const note = `Saldo vencido el ${formatShortDate(card.expiresAt, timeZone)}`
  const [row] = await tx.insert(loyaltyTransactions).values({
    tenantId: card.tenantId, cardId: card.id, type: 'expire', points: 0, balanceAfter: updated.points,
    amountCents: -card.balanceCents, balanceAfterCents: 0, performedBy: null, note, createdAt: sql`clock_timestamp()`,
  }).returning({ id: loyaltyTransactions.id })
  // The ledger row is the record (performedBy null = the system). Audit only when a person's operation triggered it
  // (audit_log needs a user): the periodic sweep leaves the ledger row alone.
  if (o.triggeredBy) await tx.insert(auditLog).values({
    tenantId: card.tenantId, userId: o.triggeredBy, eventType: 'loyalty_balance_expire', entityType: 'loyalty_card', entityId: card.id,
    payload: { txId: row.id, trigger: 'operation', expiresAt: card.expiresAt.toISOString(), amountCents: -card.balanceCents, balanceBeforeCents: card.balanceCents, balanceAfterCents: 0 },
  })
  return { card: updated, expiredCents: card.balanceCents }
}

/**
 * Undo one load, one cashback or one spend (once per movement: the unique index on reverses_tx_id also guards it). A reversed spend
 * gives the money back. A reversed load takes back what is still there: if part was spent already only the remaining
 * balance is removed (never negative) and the note says how much could not be taken back.
 */
export async function reverseMovement(tx: Tx, card: Card, original: LedgerRow, o: { userId: string; note: string }): Promise<{ ok: true; updated: Card; txId: string; shortfallCents: number } | { ok: false; reason: MoneyFailure }> {
  if (original.cardId !== card.id || original.tenantId !== card.tenantId) return { ok: false, reason: 'wrong_card' }
  if ((original.type !== 'topup' && original.type !== 'cashback' && original.type !== 'spend') || !original.amountCents) return { ok: false, reason: 'not_reversible' }
  const [done] = await tx.select({ id: loyaltyTransactions.id }).from(loyaltyTransactions).where(eq(loyaltyTransactions.reversesTxId, original.id)).limit(1)
  if (done) return { ok: false, reason: 'already_reversed' }
  let delta: number
  let shortfall = 0
  if (original.type === 'topup' || original.type === 'cashback') {
    delta = -Math.min(card.balanceCents, original.amountCents)
    shortfall = original.amountCents - Math.abs(delta)
  } else {
    delta = -original.amountCents // a spend is stored negative: reversing it adds the money back
    if (card.balanceCents + delta > MAX_BALANCE_CENTS) return { ok: false, reason: 'over_max' }
  }
  const [updated] = await tx.update(loyaltyCards).set({ balanceCents: sql`${loyaltyCards.balanceCents} + ${delta}` })
    .where(and(eq(loyaltyCards.id, card.id), sql`${loyaltyCards.balanceCents} + ${delta} >= 0`)).returning()
  if (!updated) return { ok: false, reason: 'insufficient' }
  const note = shortfall > 0 ? `${o.note} (no se pudo recuperar ${formatMoney(shortfall)}: ya se habían usado)` : o.note
  const txId = await moneyLedger(tx, card, updated, 'reversal', delta, { userId: o.userId, note, reversesTxId: original.id })
  return { ok: true, updated, txId, shortfallCents: shortfall }
}

// ─── Coupon movements ────────────────────────────────────────────────────────
// Same contract: the caller holds the card row lock and has checked tenant, card/program status and type. The counter
// is `uses_left` (never `points`, which is stamps only). The ledger row reuses `points` / `balance_after` for the change
// of uses and the uses left (-1 / +1), so the history shows it like the stamp counter; the card's points are untouched.

export type CouponFailure = 'used' | 'expired' | 'already_reversed' | 'not_reversible' | 'wrong_card'

/** Use one coupon. Refuses (changing nothing) when no use is left or the coupon expired at `now`. */
export async function redeemCoupon(tx: Tx, card: Card, o: { userId: string; requestId?: string | null; description: string; now?: Date }): Promise<{ ok: true; updated: Card; txId: string } | { ok: false; reason: CouponFailure }> {
  const now = o.now ?? new Date()
  if ((card.usesLeft ?? 0) <= 0) return { ok: false, reason: 'used' }
  if (card.expiresAt && card.expiresAt.getTime() < now.getTime()) return { ok: false, reason: 'expired' }
  const [updated] = await tx.update(loyaltyCards).set({
    usesLeft: sql`${loyaltyCards.usesLeft} - 1`,
    totalVisits: sql`${loyaltyCards.totalVisits} + 1`,
    lastScanAt: sql`greatest(${loyaltyCards.lastScanAt}, ${now.toISOString()}::timestamp)`,
  }).where(and(eq(loyaltyCards.id, card.id), sql`${loyaltyCards.usesLeft} > 0`)).returning()
  if (!updated) return { ok: false, reason: 'used' }
  const [row] = await tx.insert(loyaltyTransactions).values({
    tenantId: card.tenantId, cardId: card.id, type: 'coupon_use', points: -1, balanceAfter: updated.usesLeft ?? 0,
    performedBy: o.userId, note: o.description, requestId: o.requestId ?? null, createdAt: sql`clock_timestamp()`,
  }).returning({ id: loyaltyTransactions.id })
  await tx.insert(auditLog).values({
    tenantId: card.tenantId, userId: o.userId, eventType: 'loyalty_coupon_use', entityType: 'loyalty_card', entityId: card.id,
    payload: { txId: row.id, requestId: o.requestId ?? null, coupon: o.description, usesBefore: card.usesLeft, usesAfter: updated.usesLeft },
  })
  return { ok: true, updated, txId: row.id }
}

/**
 * Give one coupon use back (used by mistake). Once per movement, and only while the coupon has not expired: an expired
 * coupon given back could not be used anyway, and handing out a new one is a business decision (issue another card).
 */
export async function reverseCouponUse(tx: Tx, card: Card, original: LedgerRow, o: { userId: string; note: string; now?: Date }): Promise<{ ok: true; updated: Card; txId: string } | { ok: false; reason: CouponFailure }> {
  const now = o.now ?? new Date()
  if (original.cardId !== card.id || original.tenantId !== card.tenantId) return { ok: false, reason: 'wrong_card' }
  if (original.type !== 'coupon_use') return { ok: false, reason: 'not_reversible' }
  const [done] = await tx.select({ id: loyaltyTransactions.id }).from(loyaltyTransactions).where(eq(loyaltyTransactions.reversesTxId, original.id)).limit(1)
  if (done) return { ok: false, reason: 'already_reversed' }
  if (card.expiresAt && card.expiresAt.getTime() < now.getTime()) return { ok: false, reason: 'expired' }
  const [updated] = await tx.update(loyaltyCards).set({ usesLeft: sql`coalesce(${loyaltyCards.usesLeft}, 0) + 1` }).where(eq(loyaltyCards.id, card.id)).returning()
  const [row] = await tx.insert(loyaltyTransactions).values({
    tenantId: card.tenantId, cardId: card.id, type: 'reversal', points: 1, balanceAfter: updated.usesLeft ?? 0,
    performedBy: o.userId, note: o.note, reversesTxId: original.id, createdAt: sql`clock_timestamp()`,
  }).returning({ id: loyaltyTransactions.id })
  await tx.insert(auditLog).values({
    tenantId: card.tenantId, userId: o.userId, eventType: 'loyalty_coupon_reversal', entityType: 'loyalty_card', entityId: card.id,
    payload: { txId: row.id, reversesTxId: original.id, usesBefore: card.usesLeft, usesAfter: updated.usesLeft },
  })
  return { ok: true, updated, txId: row.id }
}

// ─── Discount movements ──────────────────────────────────────────────────────
// A discount card holds no value: a use only records that the cashier gave the discount (visits, last visit, reports).
// Ledger row: type discount_use, points 0. When the cashier typed the purchase total: purchase_cents = that total and
// amount_cents = the discount given (rounded down). NOTE: for discount_use, amount_cents is NOT a balance movement
// (balance_after_cents stays null and the card's balance_cents is never touched).

/** Record one use of a discount card. Refuses when the card expired at `now`. */
export async function useDiscount(tx: Tx, card: Card, o: { userId: string; requestId?: string | null; percentBp: number; note: string; purchaseCents?: number | null; now?: Date }): Promise<{ ok: true; updated: Card; txId: string; savingsCents: number | null } | { ok: false; reason: 'expired' }> {
  const now = o.now ?? new Date()
  if (card.expiresAt && card.expiresAt.getTime() < now.getTime()) return { ok: false, reason: 'expired' }
  const savings = o.purchaseCents ? Math.floor((o.purchaseCents * o.percentBp) / 10_000) : null
  const [updated] = await tx.update(loyaltyCards).set({
    totalVisits: sql`${loyaltyCards.totalVisits} + 1`,
    lastScanAt: sql`greatest(${loyaltyCards.lastScanAt}, ${now.toISOString()}::timestamp)`,
  }).where(eq(loyaltyCards.id, card.id)).returning()
  const [row] = await tx.insert(loyaltyTransactions).values({
    tenantId: card.tenantId, cardId: card.id, type: 'discount_use', points: 0, balanceAfter: updated.points,
    purchaseCents: o.purchaseCents ?? null, amountCents: savings,
    performedBy: o.userId, note: o.note, requestId: o.requestId ?? null, createdAt: sql`clock_timestamp()`,
  }).returning({ id: loyaltyTransactions.id })
  await tx.insert(auditLog).values({
    tenantId: card.tenantId, userId: o.userId, eventType: 'loyalty_discount_use', entityType: 'loyalty_card', entityId: card.id,
    payload: { txId: row.id, requestId: o.requestId ?? null, percentBp: o.percentBp, purchaseCents: o.purchaseCents ?? null, savingsCents: savings },
  })
  return { ok: true, updated, txId: row.id, savingsCents: savings }
}
