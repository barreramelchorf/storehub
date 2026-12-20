/**
 * Scheduled campaigns, worker side (spec .kiro/specs/loyalty-scheduled-campaigns.md).
 *
 * The database is the schedule: a row with status 'scheduled' and a UTC `scheduled_at`. A tick (every minute) takes the
 * due rows and queues the normal send job (`loyalty-campaign-send`, processCampaign) for each. Why a tick and not a delayed
 * pg-boss job (`startAfter`): editing or cancelling would have to find and cancel a queued job, and a job and its row
 * could disagree after a failed edit; with the row as the only source, edit and cancel are one UPDATE.
 *
 * Exactly once, from three guards:
 *  - Claiming is one UPDATE `scheduled -> pending` guarded by `status = 'scheduled'`; the API's edit and cancel are UPDATEs
 *    with the same guard, so for a given campaign exactly one of {claim, edit, cancel} wins. `for update skip locked` keeps
 *    two ticks from claiming the same row.
 *  - The send job has the campaign id as its job id: queueing it twice creates one job.
 *  - processCampaign is resumable (cursor) and ignores sent/failed/scheduled/cancelled campaigns.
 * If the process dies between the claim and the enqueue, the row stays 'pending' with `claimed_at`; the next ticks queue it
 * again after RECLAIM_MINUTES (same job id, so a job that does exist is not duplicated).
 *
 * What is NOT sent: due campaigns that are too late (worker down for more than CAMPAIGN_MAX_LATE_MINUTES), whose validity
 * ended, whose program was deactivated, whose store lost Loyalty, and older ones superseded by a newer due campaign of the
 * same program. They become 'cancelled' with a reason (the panel shows it).
 */
import { db } from '@storehub/db'
import { sql } from 'drizzle-orm'
import { loyaltyOnSql, cardTypesOnSql } from './store-loyalty.js'
import { CAMPAIGN_MAX_LATE_MINUTES, CAMPAIGN_MIN_GAP_MINUTES, wallClockOf, type CampaignCancelReason } from '@storehub/schemas'

/** The store's time zone (the same one the notices use). */
export const CAMPAIGN_TZ = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'

const RECLAIM_MINUTES = 5

type Log = (msg: string, extra?: Record<string, unknown>) => void

/** SQL timestamp (UTC wall clock, the format of the `timestamp` columns) for an instant. */
const utc = (d: Date) => sql`(${d.toISOString()}::timestamptz at time zone 'UTC')`

export interface CampaignsTickResult { cancelled: Array<{ id: string; reason: CampaignCancelReason }>; queued: string[] }

export async function runCampaignsTick(opts: { enqueue: (campaignId: string) => Promise<void>; now?: Date; log?: Log }): Promise<CampaignsTickResult> {
  const now = opts.now ?? new Date()
  const log: Log = opts.log ?? (() => {})
  const at = utc(now)
  // The shared rules (store-loyalty.ts): Loyalty on (the same reading as the routes), and a non-stamps program needs the types add-on.
  const loyaltyOff = sql`(not ${loyaltyOnSql(sql`t.config`)} or coalesce((t.config->>'demo')::boolean, false))`
  const typeRemoved = sql`(p.card_type in ('gift', 'cashback', 'coupon', 'discount') and not ${cardTypesOnSql(sql`t.config`)})`
  const result: CampaignsTickResult = { cancelled: [], queued: [] }

  // 1. Due campaigns that must not go out. One statement: the reason is the first rule that applies.
  const cancelled = (await db.execute(sql`
    update loyalty_campaigns c set status = 'cancelled', cancelled_at = ${at}, cancel_reason = case
        when ${loyaltyOff} then 'loyalty_off'
        when ${typeRemoved} then 'addon_removed'
        when not p.active then 'program_inactive'
        when c.expires_at is not null and c.expires_at <= ${at} then 'expired'
        when c.scheduled_at < ${at} - make_interval(mins => ${CAMPAIGN_MAX_LATE_MINUTES}) then 'late'
        else 'superseded' end
      from loyalty_programs p, tenants t
     where p.id = c.program_id and t.id = c.tenant_id
       and c.status = 'scheduled' and c.scheduled_at <= ${at}
       and (${loyaltyOff} or ${typeRemoved}
         or not p.active
         or (c.expires_at is not null and c.expires_at <= ${at})
         or c.scheduled_at < ${at} - make_interval(mins => ${CAMPAIGN_MAX_LATE_MINUTES})
         or exists (select 1 from loyalty_campaigns o where o.program_id = c.program_id and o.status = 'scheduled' and o.scheduled_at <= ${at}
                      and o.id <> c.id and (o.scheduled_at > c.scheduled_at or (o.scheduled_at = c.scheduled_at and o.id > c.id))))
    returning c.id, c.cancel_reason`)) as unknown as Array<{ id: string; cancel_reason: CampaignCancelReason }>
  for (const r of cancelled) {
    result.cancelled.push({ id: r.id, reason: r.cancel_reason })
    log('loyalty campaign not sent', { campaignId: r.id, reason: r.cancel_reason })
  }

  // 2. Claim what is due and still valid, oldest first (the send queue keeps that order).
  const claimed = (await db.execute(sql`
    update loyalty_campaigns set status = 'pending', claimed_at = ${at}
     where id in (select id from loyalty_campaigns where status = 'scheduled' and scheduled_at <= ${at}
                   order by scheduled_at, id for update skip locked)
    returning id, scheduled_at`)) as unknown as Array<{ id: string; scheduled_at: Date }>
  claimed.sort((a, b) => new Date(a.scheduled_at).getTime() - new Date(b.scheduled_at).getTime() || a.id.localeCompare(b.id))

  // 3. Claimed earlier but never queued (the process died in between).
  const stale = (await db.execute(sql`
    select id from loyalty_campaigns
     where status = 'pending' and scheduled_at is not null and claimed_at < ${at} - make_interval(mins => ${RECLAIM_MINUTES})
     order by scheduled_at, id`)) as unknown as Array<{ id: string }>

  for (const { id } of [...claimed, ...stale]) {
    try {
      await opts.enqueue(id)
      result.queued.push(id)
      log('loyalty campaign queued', { campaignId: id })
    } catch (err) {
      // Stays 'pending' with its claimed_at: queued again by a later tick.
      log('loyalty campaign enqueue error', { campaignId: id, error: String((err as Error)?.message ?? err) })
    }
  }
  return result
}

// ─── Used by the API routes (create, edit, cancel) ───────────────────────────

type Executor = Pick<typeof db, 'execute'>

/**
 * Serialize creating/editing campaigns of one program (transaction-scoped advisory lock), so two requests cannot both pass
 * the "too close to another offer" check. Call inside db.transaction.
 */
export async function lockProgramCampaigns(tx: Executor, programId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'loyalty-campaigns:' + programId}))`)
}

/**
 * Another offer of the same program within CAMPAIGN_MIN_GAP_MINUTES of `at`: the "Oferta" field of the pass is overwritten and
 * Google limits the notices per card per day. Looks at scheduled / queued / sending campaigns and, when `includeSent`, at those
 * already sent (an offer sent 30 minutes ago blocks scheduling another at that time; sending two right away stays allowed, as
 * before). Returns the other campaign's time (its scheduled time, or when it was created if it went out right away).
 */
export async function campaignClash(tx: Executor, programId: string, at: Date, opts: { includeSent: boolean; exceptId?: string }): Promise<Date | null> {
  const statuses = opts.includeSent ? sql`('scheduled', 'pending', 'sending', 'sent')` : sql`('scheduled')`
  const rows = (await tx.execute(sql`
    select coalesce(scheduled_at, created_at) as at from loyalty_campaigns
     where program_id = ${programId} and status in ${statuses} ${opts.exceptId ? sql`and id <> ${opts.exceptId}` : sql``}
       and abs(extract(epoch from (coalesce(scheduled_at, created_at) - ${utc(at)}))) < ${CAMPAIGN_MIN_GAP_MINUTES * 60}
     order by abs(extract(epoch from (coalesce(scheduled_at, created_at) - ${utc(at)}))) limit 1`)) as unknown as Array<{ at: Date | string }>
  return rows[0] ? new Date(typeof rows[0].at === 'string' ? rows[0].at.replace(' ', 'T') + 'Z' : rows[0].at) : null
}

export function clashMessage(other: Date): string {
  const w = wallClockOf(other, CAMPAIGN_TZ)
  const day = new Date(other).toLocaleDateString('es-MX', { timeZone: CAMPAIGN_TZ, day: 'numeric', month: 'short' }).replace('.', '')
  return `Ya hay otra oferta de este programa el ${day} a las ${w.time}. Deja al menos ${CAMPAIGN_MIN_GAP_MINUTES / 60} hora entre una y otra.`
}

/** What to tell the owner when a campaign can no longer be edited or cancelled. */
export function campaignLockedMessage(status: string, verb: 'editar' | 'cancelar'): string {
  if (status === 'cancelled') return `Esta campaña ya fue cancelada; no se puede ${verb}.`
  return `Esta campaña ya empezó a enviarse; no se puede ${verb}.`
}
