/**
 * Loyalty in the point of sale — database side (part 1 of .kiro/specs/loyalty-pos.md).
 *
 *  - linkSaleCards: after a sale is written, record its cards and give each one its stamp (same rules as the loyalty
 *    scanner: one per business day, active card and program). One transaction per card with the card row locked, so
 *    a stamp never exists without its sale, two checkouts of the same card cannot both pass the daily limit, and a
 *    retry is a no-op (unique sale+card). A loyalty problem never undoes or blocks the sale: it is logged and the card
 *    can be added later from Ventas.
 *  - stampPendingSaleCards / rejectPendingSaleCards: a backdated sale waiting for approval gets its stamps when it is
 *    approved, recorded at noon of the sale's day (counts for that day's limit, not the approval day's).
 *  - reverseSaleCards: the sale was cancelled → take the stamp back if it is still on the card. If it was already used
 *    in a redemption, nothing is subtracted (decision D1) and the case is left in the audit log. Never negative.
 *    A prize redeemed in the cancelled sale is given back (the points that redemption took).
 *  - Prize in the sale (part 2): the card's prize is redeemed with the sale and that card gets no stamp. If the card no
 *    longer has the prize when the sale is saved (redeemed elsewhere seconds before), the sale keeps its discount (Point:
 *    the customer already paid) and an audit entry tells an admin to decide.
 */
import { db, loyaltyCards, loyaltyTransactions, saleLoyaltyCards, auditLog } from '@storehub/db'
import { and, asc, eq, gte, sql } from 'drizzle-orm'
import { addStamp, dailyLimitReached, redeemPrize } from './movements.js'
import { businessNoon, isLateScan, type ScanReceipt } from './pos-logic.js'
import { pushDispatcher } from './push-dispatcher.js'

export interface SaleCardInput { receipt: ScanReceipt; confirmLate: boolean; reward?: { productId: string; amount: number } }
export type SaleCardStatus = 'stamped' | 'daily_limit' | 'late' | 'inactive' | 'pending' | 'rejected' | 'reversed' | 'redeemed' | 'reward_unavailable' | 'error'
export interface SaleCardResult { cardId: string; customerName: string | null; status: SaleCardStatus; earned: number }

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Lock the card and give one stamp for a sale at `at` (rules: lib/loyalty/stamp.ts). */
async function stampInTx(tx: Tx, cardId: string, o: { tenantId: string; saleId: string; userId: string; at: Date }) {
  const [card] = await tx.select().from(loyaltyCards)
    .where(and(eq(loyaltyCards.id, cardId), eq(loyaltyCards.tenantId, o.tenantId))).for('update')
  if (!card) return { status: 'inactive' as const, card: null }
  const program = await tx.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId) })
  if (card.status !== 'active' || !program?.active) return { status: 'inactive' as const, card }

  if (await dailyLimitReached(tx, card.id, program.maxScansPerDay, o.at)) return { status: 'daily_limit' as const, card }
  const s = await addStamp(tx, card, program, { at: o.at, userId: o.userId, note: 'Venta', saleId: o.saleId })
  return { status: 'stamped' as const, card: s.updated, earned: s.earned, earnTxId: s.earnTxId, prizeEarned: s.prizeEarned }
}

/** Lock the card and redeem its prize for a sale (rule: lib/loyalty/movements.ts). */
async function redeemInTx(tx: Tx, cardId: string, o: { tenantId: string; saleId: string; userId: string }) {
  const [card] = await tx.select().from(loyaltyCards)
    .where(and(eq(loyaltyCards.id, cardId), eq(loyaltyCards.tenantId, o.tenantId))).for('update')
  if (!card) return { status: 'reward_unavailable' as const, customerName: null }
  const program = await tx.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId) })
  const done = card.status === 'active' && program ? await redeemPrize(tx, card, program, { userId: o.userId, saleId: o.saleId }) : null
  if (!done) return { status: 'reward_unavailable' as const, customerName: card.customerName, points: card.points }
  return { status: 'redeemed' as const, customerName: card.customerName, redeemTxId: done.redeemTxId }
}

/** Before a normal checkout (nothing charged yet): the first card that no longer has a prize to give, if any. */
export async function cardWithoutPrize(tenantId: string, cardIds: string[]): Promise<string | null> {
  for (const id of cardIds) {
    const card = await db.query.loyaltyCards.findFirst({ where: (c, { eq, and }) => and(eq(c.id, id), eq(c.tenantId, tenantId)) })
    const program = card ? await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId) }) : null
    const threshold = program?.rewardThreshold ?? 0
    if (!card || card.status !== 'active' || !program?.active || threshold <= 0 || card.points < threshold) return card?.customerName ?? 'la tarjeta'
  }
  return null
}

/** Saved sale (as written) → the moment its stamp is recorded: now, or noon of the sale's day if backdated. */
function stampMoment(sale: { saleDate: Date }, now = new Date()): Date {
  const tz = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
  const saleDay = sale.saleDate.toISOString().slice(0, 10)
  const today = now.toLocaleDateString('en-CA', { timeZone: tz })
  if (saleDay === today) return now
  const noon = businessNoon(saleDay, tz)
  return noon.getTime() > now.getTime() ? now : noon
}

type Log = { warn: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void }

/** Record the sale's cards and stamp them (see the file header). Never throws. */
export async function linkSaleCards(o: {
  tenantId: string
  sale: { id: string; userId: string; status: string; saleDate: Date }
  cards: SaleCardInput[]
  attachedBy: string
  log: Log
  now?: Date
}): Promise<SaleCardResult[]> {
  const now = o.now ?? new Date()
  const results: SaleCardResult[] = []
  // Card id order: two sales with the same cards lock them in the same order (no deadlock).
  const cards = [...o.cards].sort((a, b) => a.receipt.c.localeCompare(b.receipt.c))
  for (const { receipt, confirmLate, reward } of cards) {
    try {
      const out = await db.transaction(async (tx) => {
        const [row] = await tx.insert(saleLoyaltyCards).values({
          tenantId: o.tenantId, saleId: o.sale.id, cardId: receipt.c, scannedAt: new Date(receipt.s), scannedVia: receipt.v,
          status: 'pending', attachedBy: o.attachedBy,
        }).onConflictDoNothing().returning({ id: saleLoyaltyCards.id })
        if (!row) return null // already linked by an earlier attempt of the same sale
        const setStatus = (status: SaleCardStatus, earnTxId: string | null = null) =>
          tx.update(saleLoyaltyCards).set({ status, earnTxId }).where(eq(saleLoyaltyCards.id, row.id))
        const name = async () => (await tx.query.loyaltyCards.findFirst({ where: (c, { eq }) => eq(c.id, receipt.c), columns: { customerName: true } }))?.customerName ?? null

        if (o.sale.status === 'pending_approval') return { status: 'pending' as const, earned: 0, customerName: await name() }
        if (reward && o.sale.status === 'approved') {
          const r = await redeemInTx(tx, receipt.c, { tenantId: o.tenantId, saleId: o.sale.id, userId: o.sale.userId })
          await tx.update(saleLoyaltyCards).set({
            status: r.status, rewardProductId: reward.productId, rewardAmount: String(reward.amount), redeemTxId: r.redeemTxId ?? null,
          }).where(eq(saleLoyaltyCards.id, row.id))
          if (r.status === 'reward_unavailable') {
            await tx.insert(auditLog).values({
              tenantId: o.tenantId, userId: o.attachedBy, eventType: 'loyalty_reward_without_prize', entityType: 'sale', entityId: o.sale.id,
              payload: { cardId: receipt.c, productId: reward.productId, amount: reward.amount, points: r.points ?? null },
            })
          }
          return { status: r.status, earned: 0, customerName: r.customerName, redeemed: r.status === 'redeemed' }
        }
        if (o.sale.status !== 'approved') { await setStatus('rejected'); return { status: 'rejected' as const, earned: 0, customerName: await name() } }
        if (isLateScan(receipt.s, now.getTime()) && !confirmLate) { await setStatus('late'); return { status: 'late' as const, earned: 0, customerName: await name() } }

        const s = await stampInTx(tx, receipt.c, { tenantId: o.tenantId, saleId: o.sale.id, userId: o.sale.userId, at: stampMoment(o.sale, now) })
        await setStatus(s.status, s.status === 'stamped' ? s.earnTxId : null)
        return { status: s.status, earned: s.status === 'stamped' ? s.earned : 0, customerName: s.card?.customerName ?? null, prizeEarned: s.status === 'stamped' ? s.prizeEarned : false }
      })
      if (!out) continue
      results.push({ cardId: receipt.c, customerName: out.customerName, status: out.status, earned: out.earned })
      if (out.status === 'stamped') pushDispatcher.updateCard(receipt.c, undefined, { earned: true, prizeEarned: (out as any).prizeEarned })
      if ((out as any).redeemed) pushDispatcher.updateCard(receipt.c, undefined, { redeemed: true })
    } catch (err) {
      o.log.error({ err, saleId: o.sale.id, cardId: receipt.c }, 'lealtad: no se pudo ligar la tarjeta a la venta')
      results.push({ cardId: receipt.c, customerName: null, status: 'error', earned: 0 })
    }
  }
  return results
}

/** A backdated sale was approved: stamp its pending cards for the sale's day. Never throws. */
export async function stampPendingSaleCards(saleId: string, log: Log): Promise<void> {
  const sale = await db.query.sales.findFirst({ where: (s, { eq }) => eq(s.id, saleId) })
  if (!sale) return
  const rows = await db.select().from(saleLoyaltyCards)
    .where(and(eq(saleLoyaltyCards.saleId, saleId), eq(saleLoyaltyCards.status, 'pending'))).orderBy(asc(saleLoyaltyCards.cardId))
  for (const r of rows) {
    try {
      const out = await db.transaction(async (tx) => {
        const s = await stampInTx(tx, r.cardId, { tenantId: sale.tenantId, saleId, userId: sale.userId, at: stampMoment(sale) })
        await tx.update(saleLoyaltyCards).set({ status: s.status, earnTxId: s.status === 'stamped' ? s.earnTxId : null })
          .where(and(eq(saleLoyaltyCards.id, r.id), eq(saleLoyaltyCards.status, 'pending')))
        return s
      })
      if (out.status === 'stamped') pushDispatcher.updateCard(r.cardId, undefined, { earned: true, prizeEarned: out.prizeEarned })
    } catch (err) {
      log.error({ err, saleId, cardId: r.cardId }, 'lealtad: no se pudo dar el sello al aprobar la venta')
    }
  }
}

/** A backdated sale was rejected: its cards get no stamp. */
export async function rejectPendingSaleCards(saleId: string): Promise<void> {
  await db.update(saleLoyaltyCards).set({ status: 'rejected' })
    .where(and(eq(saleLoyaltyCards.saleId, saleId), eq(saleLoyaltyCards.status, 'pending')))
}

/** The sale was cancelled: take back its stamps when they are still on the card (decision D1). Never throws. */
export async function reverseSaleCards(saleId: string, userId: string, log: Log): Promise<void> {
  const rows = await db.select().from(saleLoyaltyCards).where(eq(saleLoyaltyCards.saleId, saleId)).orderBy(asc(saleLoyaltyCards.cardId))
  for (const r of rows) {
    if (r.status === 'pending') { await db.update(saleLoyaltyCards).set({ status: 'rejected' }).where(eq(saleLoyaltyCards.id, r.id)); continue }
    if (r.status === 'redeemed' && r.redeemTxId) {
      // The prize used in this sale goes back to the card: the points that redemption took (not the current goal,
      // in case the program's goal changed since).
      try {
        const changed = await db.transaction(async (tx) => {
          const [card] = await tx.select().from(loyaltyCards).where(eq(loyaltyCards.id, r.cardId)).for('update')
          const [redeem] = await tx.select().from(loyaltyTransactions).where(eq(loyaltyTransactions.id, r.redeemTxId!))
          if (!card || !redeem) return false
          const back = Math.abs(redeem.points)
          const [updated] = await tx.update(loyaltyCards).set({ points: sql`${loyaltyCards.points} + ${back}` })
            .where(eq(loyaltyCards.id, card.id)).returning()
          await tx.insert(loyaltyTransactions).values({
            tenantId: card.tenantId, cardId: card.id, type: 'adjust', points: back, balanceAfter: updated.points,
            performedBy: userId, saleId, note: `Venta cancelada: premio devuelto (${redeem.note ?? 'Premio'})`,
          })
          await tx.update(saleLoyaltyCards).set({ status: 'reversed' }).where(eq(saleLoyaltyCards.id, r.id))
          return true
        })
        if (changed) pushDispatcher.updateCard(r.cardId)
      } catch (err) {
        log.error({ err, saleId, cardId: r.cardId }, 'lealtad: no se pudo devolver el premio de la venta cancelada')
      }
      continue
    }
    if (r.status !== 'stamped' || !r.earnTxId) continue
    try {
      const changed = await db.transaction(async (tx) => {
        const [card] = await tx.select().from(loyaltyCards).where(eq(loyaltyCards.id, r.cardId)).for('update')
        const [earn] = await tx.select().from(loyaltyTransactions).where(eq(loyaltyTransactions.id, r.earnTxId!))
        if (!card || !earn) return false
        // A redemption after this stamp used it (the prize was given): nothing is subtracted (decision D1), even if
        // the card has new stamps since then.
        const [redeemedAfter] = await tx.select({ id: loyaltyTransactions.id }).from(loyaltyTransactions).where(and(
          eq(loyaltyTransactions.cardId, card.id), eq(loyaltyTransactions.type, 'redeem'), gte(loyaltyTransactions.createdAt, earn.createdAt),
        )).limit(1)
        const remove = redeemedAfter ? 0 : Math.max(0, Math.min(earn.points, card.points))
        const [updated] = await tx.update(loyaltyCards).set({
          points: sql`${loyaltyCards.points} - ${remove}`,
          totalVisits: sql`greatest(${loyaltyCards.totalVisits} - 1, 0)`,
        }).where(eq(loyaltyCards.id, card.id)).returning()
        await tx.insert(loyaltyTransactions).values({
          tenantId: card.tenantId, cardId: card.id, type: 'adjust', points: -remove, balanceAfter: updated.points,
          performedBy: userId, saleId,
          note: remove === earn.points ? 'Venta cancelada: se quitó el sello' : 'Venta cancelada: el sello ya se había usado en un canje, no se restó',
        })
        if (remove < earn.points) {
          await tx.insert(auditLog).values({
            tenantId: card.tenantId, userId, eventType: 'loyalty_sale_reverse_partial', entityType: 'loyalty_card', entityId: card.id,
            payload: { saleId, stamp: earn.points, removed: remove, pointsBefore: card.points },
          })
        }
        await tx.update(saleLoyaltyCards).set({ status: 'reversed' }).where(eq(saleLoyaltyCards.id, r.id))
        return true
      })
      if (changed) pushDispatcher.updateCard(r.cardId)
    } catch (err) {
      log.error({ err, saleId, cardId: r.cardId }, 'lealtad: no se pudo quitar el sello de la venta cancelada')
    }
  }
}

/** Cards of a sale for the sale detail. */
export async function saleCards(saleId: string) {
  return db.select({
    cardId: saleLoyaltyCards.cardId, status: saleLoyaltyCards.status, scannedVia: saleLoyaltyCards.scannedVia,
    scannedAt: saleLoyaltyCards.scannedAt, customerName: loyaltyCards.customerName,
    rewardProductId: saleLoyaltyCards.rewardProductId, rewardAmount: saleLoyaltyCards.rewardAmount,
  }).from(saleLoyaltyCards).innerJoin(loyaltyCards, eq(loyaltyCards.id, saleLoyaltyCards.cardId))
    .where(eq(saleLoyaltyCards.saleId, saleId))
}
