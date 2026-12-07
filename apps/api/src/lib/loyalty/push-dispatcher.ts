/**
 * PushDispatcher — the single seam between business logic and pass-update delivery.
 *  - `sendCardUpdate(cardId, …)`: the unit of work for ONE card (Google PATCH/message + Apple pushes). Used inline by
 *    the API for single-card events (scan, redeem, adjust: the customer is at the counter and must see it now) and by
 *    the worker for mass operations and scheduled notices.
 *  - Mass operations (campaigns, program re-issue) are queued jobs run by the worker (lib/loyalty/campaigns.ts):
 *    they survive API restarts and autoscaling, retry, and do not take API CPU.
 * Each platform is only contacted when the card may be there (lib/loyalty/install-state.ts).
 */
import { db, loyaltyCards, applePassRegistrations } from '@storehub/db'
import { eq, sql } from 'drizzle-orm'
import { buildPassData, type CardRow } from './pass-builder.js'
import { sendApplePushes } from './apns.js'
import { updateGoogleObject } from './google-pass.js'
import { googleMaybeInstalled } from './install-state.js'
import { nextNoticeValue } from '@storehub/schemas'
import { JOBS } from '../jobs/definitions.js'
import { getProducer } from '../jobs/producer.js'

// ─── Unit of work for one card ───────────────────────────────────────────────

/**
 * Deliver an update for ONE card: PATCH the Google object and push to all of the
 * card's registered Apple devices. Prunes dead Apple tokens. Best-effort: never
 * throws (push failures must not break the caller's transaction).
 */
export async function sendCardUpdate(cardId: string, offer?: string | null, opts: { prizeEarned?: boolean; earned?: boolean; redeemed?: boolean; noticeText?: string; amountCents?: number; ownMove?: boolean } = {}): Promise<void> {
  try {
    const card = await db.query.loyaltyCards.findFirst({
      where: (c, { eq }) => eq(c.id, cardId),
    })
    if (!card) return

    // Advance the pass update tag BEFORE pushing, so when the device pulls the
    // "what changed?" serials list, pass_updated_at is already newer than its
    // previous tag. Without this, iOS ignores the update (the bug campaigns hit).
    // When a campaign passes an offer, persist it too so the device's pass pull
    // (which has no offer param) renders the same offer the push announced.
    await db.update(loyaltyCards)
      .set({ passUpdatedAt: new Date(), ...(offer !== undefined ? { currentOffer: offer } : {}) })
      .where(eq(loyaltyCards.id, cardId))

    const cardRow: CardRow = {
      id: card.id,
      serialNumber: card.serialNumber,
      memberCode: card.memberCode,
      authToken: card.authToken,
      customerName: card.customerName,
      points: card.points,
      programId: card.programId,
    }
    const data = await buildPassData(cardRow, offer, { amountCents: opts.amountCents })
    // Cards of other types announce only their own movements (money with an amount, a coupon or discount use: ownMove). A stamp that reaches
    // such a card from another path (the POS, until the types are integrated there) must not notify the customer.
    if (data.cardType !== 'stamps' && opts.amountCents === undefined && !opts.ownMove) opts = { ...opts, earned: false, redeemed: false, prizeEarned: false }

    // A counted visit: save the notice text on the card BEFORE pushing, so the device's pass
    // pull shows it in the "Último aviso" field (Apple notifies with it via changeMessage '%@').
    // A scheduled notice (birthday, last visit): same "Último aviso" field, so iOS shows its text.
    if (opts.noticeText) {
      const value = nextNoticeValue(card.lastNotice, opts.noticeText)
      await db.update(loyaltyCards).set({ lastNotice: value }).where(eq(loyaltyCards.id, cardId))
      data.lastNotice = value
    }
    // A prize handed over at the counter: the "Al canjear el premio" notice, same field.
    if (opts.earned || opts.redeemed) {
      const text = opts.redeemed ? data.notices?.redeem : opts.prizeEarned ? data.notices?.prize : data.notices?.earn
      if (text) {
        const value = nextNoticeValue(card.lastNotice, text)
        await db.update(loyaltyCards).set({ lastNotice: value }).where(eq(loyaltyCards.id, cardId))
        data.lastNotice = value
      }
    }

    // Google: only when Android may have the card (never ruled out by a best-effort callback). A non-empty offer
    // comes from a campaign run -> notify Android via AddMessage. The answer also refreshes the install state.
    if (googleMaybeInstalled(card)) {
      const state = await updateGoogleObject(data, card.programId, { notify: typeof offer === 'string' && offer.length > 0, prizeEarned: opts.prizeEarned, earned: opts.earned, redeemed: opts.redeemed, noticeText: opts.noticeText }).catch(() => null)
      if (state) {
        await db.update(loyaltyCards).set({
          googleCheckedAt: new Date(),
          googleHasUsers: state.found ? (state.hasUsers ?? card.googleHasUsers) : false,
          ...(state.found ? { googleLinkOpenedAt: sql`coalesce(${loyaltyCards.googleLinkOpenedAt}, now())` } : {}),
        }).where(eq(loyaltyCards.id, cardId)).catch(() => {})
      }
    }

    // Apple: push to every registered device for this card.
    const regs = await db.query.applePassRegistrations.findMany({
      where: (r, { eq }) => eq(r.cardId, cardId),
      columns: { id: true, pushToken: true },
    })
    if (regs.length > 0) {
      const results = await sendApplePushes(regs.map((r) => r.pushToken))
      // Prune registrations APNs reports as dead.
      const deadTokens = new Set(results.filter((r) => r.invalidToken).map((r) => r.pushToken))
      if (deadTokens.size > 0) {
        for (const reg of regs) {
          if (deadTokens.has(reg.pushToken)) {
            await db.delete(applePassRegistrations).where(eq(applePassRegistrations.id, reg.id)).catch(() => {})
          }
        }
      }
    }
  } catch {
    // swallow — delivery is best-effort
  }
}

// ─── Dispatcher interface ────────────────────────────────────────────────────

export interface PushDispatcher {
  /** Immediate update for a single card (e.g. after a scan). Non-blocking, in this process. */
  updateCard(cardId: string, offer?: string | null, opts?: { prizeEarned?: boolean; earned?: boolean; redeemed?: boolean; amountCents?: number; ownMove?: boolean }): void
  /** Queue a campaign broadcast for the worker. Rejects if the job could not be queued. */
  runCampaign(campaignId: string): Promise<void>
  /** Queue a re-issue of every reachable card of a program (look changed: colors, reward, QR format). */
  refreshProgram(programId: string): Promise<void>
}

class DefaultPushDispatcher implements PushDispatcher {
  updateCard(cardId: string, offer?: string | null, opts?: { prizeEarned?: boolean; earned?: boolean; redeemed?: boolean; amountCents?: number; ownMove?: boolean }): void {
    // Fire-and-forget in the same process, after the HTTP response is sent.
    setImmediate(() => { void sendCardUpdate(cardId, offer, opts) })
  }

  async runCampaign(campaignId: string): Promise<void> {
    await (await getProducer()).send(JOBS.campaignSend, { campaignId })
  }

  async refreshProgram(programId: string): Promise<void> {
    await (await getProducer()).send(JOBS.programRefresh, { programId })
  }
}

export const pushDispatcher: PushDispatcher = new DefaultPushDispatcher()
