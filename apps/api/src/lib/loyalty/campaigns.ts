/**
 * Mass pass updates, run by the worker (jobs loyalty-campaign-send and loyalty-program-refresh).
 *
 * Campaign send:
 *  - The message may use the notice variables ({nombre}, {negocio}, {progreso}, {faltan}, {premio}). It is rendered
 *    ONCE per card when the send starts and saved on EVERY active card of the program, so a customer who installs or
 *    recovers the card later sees their offer. It is never re-rendered: iOS notifies whenever the offer text changes,
 *    so an offer with {faltan} recomputed on each visit would notify the campaign again with every stamp.
 *  - Pushes/messages only go to reachable cards (install-state.ts): an iPhone registered, or Android not ruled out.
 *  - Cards go in id order; after each batch the progress and the last card id are saved. A retry (worker restart,
 *    deploy) continues after that card, so customers are not notified twice (at most the batch that was in flight).
 *  - Campaigns run one at a time (the worker takes one job at a time), so an older campaign cannot overwrite the
 *    offer of a newer one halfway through.
 */
import { db, loyaltyCards, loyaltyCampaigns } from '@storehub/db'
import { renderNotification, couponConfigOf, formatShortDate, discountConfigOf, discountText } from '@storehub/schemas'

const TZ = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
/** Per-card coupon values for the campaign text ({usos}, {vence}). */
const couponOf = (c: { usesLeft: number | null; expiresAt: Date | null }) => ({ usesLeft: c.usesLeft, expiresText: c.expiresAt ? formatShortDate(c.expiresAt, TZ) : null })
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm'
import { getRateConfig } from './config.js'
import { reachableSql } from './install-state-sql.js'
import { sendCardUpdate } from './push-dispatcher.js'
import { programSendRefusal, storeHasLoyalty } from './store-loyalty.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Active cards of a program a pass update can reach (count for the panel and the campaign). */
export async function countReachable(programId: string): Promise<{ reachable: number; total: number }> {
  const [row] = await db.select({
    total: sql<number>`count(*)::int`,
    reachable: sql<number>`(count(*) filter (where ${reachableSql()}))::int`,
  }).from(loyaltyCards).where(and(eq(loyaltyCards.programId, programId), eq(loyaltyCards.status, 'active')))
  return { reachable: row?.reachable ?? 0, total: row?.total ?? 0 }
}

/** Campaign text for one card: the notice variables filled in, capped at the campaign limit (200). */
export const CAMPAIGN_MESSAGE_MAX = 200
export function renderCampaignMessage(template: string, ctx: Parameters<typeof renderNotification>[1]): string {
  return renderNotification(template, ctx).slice(0, CAMPAIGN_MESSAGE_MAX)
}

type CampaignRow = typeof loyaltyCampaigns.$inferSelect
async function campaignContext(campaign: CampaignRow) {
  const program = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, campaign.programId) })
  const tenant = await db.query.tenants.findFirst({ where: (t, { eq }) => eq(t.id, campaign.tenantId), columns: { name: true } })
  return { businessName: tenant?.name ?? program?.name ?? '', rewardThreshold: program?.rewardThreshold ?? null, rewardDescription: program?.rewardDescription ?? null, cardType: program?.cardType ?? 'stamps',
    ...(program?.cardType === 'coupon' ? { couponDescription: couponConfigOf(program.typeConfig).description } : {}),
    ...(program?.cardType === 'discount' ? { discountText: discountText(discountConfigOf(program.typeConfig)) } : {}) }
}

/** Render and save the campaign text on every active card of the program (in pages, one UPDATE per page). */
async function saveRenderedOffers(campaign: CampaignRow) {
  const base = await campaignContext(campaign)
  let after: string | null = null
  for (;;) {
    const page: Array<{ id: string; customerName: string; points: number; balanceCents: number; usesLeft: number | null; expiresAt: Date | null }> = await db.select({ id: loyaltyCards.id, customerName: loyaltyCards.customerName, points: loyaltyCards.points, balanceCents: loyaltyCards.balanceCents, usesLeft: loyaltyCards.usesLeft, expiresAt: loyaltyCards.expiresAt })
      .from(loyaltyCards)
      .where(and(eq(loyaltyCards.programId, campaign.programId), eq(loyaltyCards.status, 'active'), ...(after ? [gt(loyaltyCards.id, after)] : [])))
      .orderBy(asc(loyaltyCards.id)).limit(500)
    if (page.length === 0) return
    const values = sql.join(page.map((c) => sql`(${c.id}::uuid, ${renderCampaignMessage(campaign.message, { ...base, customerName: c.customerName, points: c.points, balanceCents: c.balanceCents, ...couponOf(c) })})`), sql`, `)
    await db.execute(sql`update loyalty_cards as c set current_offer = v.offer from (values ${values}) as v(id, offer) where c.id = v.id`)
    after = page[page.length - 1].id
    if (page.length < 500) return
  }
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
  // scheduled / cancelled: not claimed by the tick (or cancelled): a stray job must not send them.
  if (!campaign || campaign.status === 'sent' || campaign.status === 'failed' || campaign.status === 'scheduled' || campaign.status === 'cancelled') return 'done'

  // MO-3: a store without Loyalty (turned off after the campaign was queued) sends nothing, and neither does one that lost the
  // card-types add-on for this program. The campaign is closed with the reason the panel shows, not left waiting.
  const program = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, campaign.programId), columns: { cardType: true } })
  const stopReason = async () => program ? programSendRefusal(campaign.tenantId, program) : 'loyalty_off' as const
  const cancelFor = async (reason: 'loyalty_off' | 'addon_removed') => {
    await db.update(loyaltyCampaigns).set({ status: 'cancelled', cancelledAt: new Date(), cancelReason: reason })
      .where(and(eq(loyaltyCampaigns.id, campaignId), inArray(loyaltyCampaigns.status, ['pending', 'sending'])))
    return 'done' as const
  }
  const refusedAtStart = await stopReason()
  if (refusedAtStart) return cancelFor(refusedAtStart)

  if (campaign.status === 'pending') {
    await saveRenderedOffers(campaign)
    const { reachable } = await countReachable(campaign.programId)
    await db.update(loyaltyCampaigns).set({ status: 'sending', targetCount: reachable, sentCount: 0, cursorCardId: null })
      .where(eq(loyaltyCampaigns.id, campaignId))
  }

  let cursor = campaign.status === 'sending' ? campaign.cursorCardId : null
  let sent = campaign.status === 'sending' ? campaign.sentCount : 0
  for (;;) {
    if (opts.shouldStop?.()) return 'stopped'
    const refused = await stopReason() // switched off while it was going out: the rest is not sent
    if (refused) return cancelFor(refused)
    const batch = await reachableBatch(campaign.programId, cursor, pushRateMax)
    if (batch.length === 0) break
    // Each card gets the text saved for it; a card created after the send started has none yet: render it now.
    const offers = await db.select({ id: loyaltyCards.id, offer: loyaltyCards.currentOffer, customerName: loyaltyCards.customerName, points: loyaltyCards.points, balanceCents: loyaltyCards.balanceCents, usesLeft: loyaltyCards.usesLeft, expiresAt: loyaltyCards.expiresAt })
      .from(loyaltyCards).where(inArray(loyaltyCards.id, batch))
    const base = offers.some((o) => !o.offer) ? await campaignContext(campaign) : null
    await Promise.all(offers.map((o) => sendCardUpdate(o.id, o.offer || renderCampaignMessage(campaign.message, { ...base!, customerName: o.customerName, points: o.points, balanceCents: o.balanceCents, ...couponOf(o) }))))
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
  // MO-3: no re-issue for a store without Loyalty (the look of a program changed, or the store logo, and then Loyalty was turned
  // off before the worker got to it). Decision D-2 (passes already on phones) is separate and untouched.
  const program = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, programId), columns: { tenantId: true } })
  if (!program || !(await storeHasLoyalty(program.tenantId))) return 'done'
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
