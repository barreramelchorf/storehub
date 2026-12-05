/**
 * Mass pass updates, run by the worker (jobs loyalty-campaign-send and loyalty-program-refresh).
 *
 * Campaign send:
 *  - The offer text is saved on EVERY active card of the program in one UPDATE, so a customer who installs or
 *    recovers the card later sees the current offer (the pass is built from the card at download time).
 *  - Pushes/messages only go to reachable cards (install-state.ts): an iPhone registered, or Android not ruled out.
 *  - Cards go in id order; after each batch the progress and the last card id are saved. A retry (worker restart,
 *    deploy) continues after that card, so customers are not notified twice (at most the batch that was in flight).
 *  - Campaigns run one at a time (the worker takes one job at a time), so an older campaign cannot overwrite the
 *    offer of a newer one halfway through.
 */
import { db, loyaltyCards, loyaltyCampaigns } from '@storehub/db'
import { and, asc, eq, gt, sql } from 'drizzle-orm'
import { getRateConfig } from './config.js'
import { reachableSql } from './install-state-sql.js'
import { sendCardUpdate } from './push-dispatcher.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Active cards of a program a pass update can reach (count for the panel and the campaign). */
export async function countReachable(programId: string): Promise<{ reachable: number; total: number }> {
  const [row] = await db.select({
    total: sql<number>`count(*)::int`,
    reachable: sql<number>`(count(*) filter (where ${reachableSql()}))::int`,
  }).from(loyaltyCards).where(and(eq(loyaltyCards.programId, programId), eq(loyaltyCards.status, 'active')))
  return { reachable: row?.reachable ?? 0, total: row?.total ?? 0 }
}

async function reachableBatch(programId: string, after: string | null, limit: number): Promise<string[]> {
  const rows = await db.select({ id: loyaltyCards.id }).from(loyaltyCards)
    .where(and(
      eq(loyaltyCards.programId, programId), eq(loyaltyCards.status, 'active'), reachableSql(),
      ...(after ? [gt(loyaltyCards.id, after)] : []),
    ))
    .orderBy(asc(loyaltyCards.id)).limit(limit)
  return rows.map((r) => r.id)
}

export type RunResult = 'done' | 'stopped'

/**
 * Send (or resume) a campaign. `shouldStop` is checked between batches (worker shutting down): the campaign stays
 * 'sending' with its cursor and the caller makes the job retry. Throws on database errors (the job retries).
 */
export async function processCampaign(campaignId: string, opts: { shouldStop?: () => boolean } = {}): Promise<RunResult> {
  const { pushRateMax, pushRateMs } = getRateConfig()
  const campaign = await db.query.loyaltyCampaigns.findFirst({ where: (c, { eq }) => eq(c.id, campaignId) })
  if (!campaign || campaign.status === 'sent' || campaign.status === 'failed') return 'done'

  if (campaign.status === 'pending') {
    await db.update(loyaltyCards).set({ currentOffer: campaign.message })
      .where(and(eq(loyaltyCards.programId, campaign.programId), eq(loyaltyCards.status, 'active')))
    const { reachable } = await countReachable(campaign.programId)
    await db.update(loyaltyCampaigns).set({ status: 'sending', targetCount: reachable, sentCount: 0, cursorCardId: null })
      .where(eq(loyaltyCampaigns.id, campaignId))
  }

  let cursor = campaign.status === 'sending' ? campaign.cursorCardId : null
  let sent = campaign.status === 'sending' ? campaign.sentCount : 0
  for (;;) {
    if (opts.shouldStop?.()) return 'stopped'
    const batch = await reachableBatch(campaign.programId, cursor, pushRateMax)
    if (batch.length === 0) break
    await Promise.all(batch.map((id) => sendCardUpdate(id, campaign.message)))
    sent += batch.length
    cursor = batch[batch.length - 1]
    await db.update(loyaltyCampaigns).set({ sentCount: sent, cursorCardId: cursor }).where(eq(loyaltyCampaigns.id, campaignId))
    if (batch.length < pushRateMax) break
    await sleep(pushRateMs)
  }
  // targetCount is the reachable count when the send started; cards that became reachable meanwhile also get it.
  await db.update(loyaltyCampaigns).set({ status: 'sent', sentCount: sent, targetCount: sql`greatest(${loyaltyCampaigns.targetCount}, ${sent})` })
    .where(eq(loyaltyCampaigns.id, campaignId))
  return 'done'
}

/** Mark a campaign failed (the job ran out of retries). */
export async function failCampaign(campaignId: string): Promise<void> {
  await db.update(loyaltyCampaigns).set({ status: 'failed' }).where(eq(loyaltyCampaigns.id, campaignId))
}

/** Re-issue every reachable active card of a program (look changed). Same pacing as campaigns; no notification. */
export async function refreshProgramCards(programId: string, opts: { shouldStop?: () => boolean } = {}): Promise<RunResult> {
  const { pushRateMax, pushRateMs } = getRateConfig()
  let cursor: string | null = null
  for (;;) {
    if (opts.shouldStop?.()) return 'stopped'
    const batch = await reachableBatch(programId, cursor, pushRateMax)
    if (batch.length === 0) return 'done'
    await Promise.all(batch.map((id) => sendCardUpdate(id)))
    cursor = batch[batch.length - 1]
    if (batch.length < pushRateMax) return 'done'
    await sleep(pushRateMs)
  }
}
