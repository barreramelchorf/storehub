/**
 * Scheduled loyalty notices (birthday, last-visit reminder). Runs inside the worker.
 * Design: .kiro/specs/loyalty-scheduled-notices.md. Pure rules: scheduled-notices-logic.ts.
 *
 * A tick (every 15 min) looks for cards that are due and records them in loyalty_notice_log, whose unique
 * key (card, kind, period) guarantees at most one notice per period: re-running the tick, retries or a
 * restarted worker never notify twice, and a tick after downtime catches up. Only cards a notice can reach get
 * one (same rule as campaigns, lib/loyalty/install-state.ts: an iPhone registered, or Android not ruled out); the rest
 * are logged as skipped_not_installed. On Android the text goes as a Google Wallet message.
 */
import { db, loyaltyNoticeLog } from '@storehub/db'
import { sql, eq, and } from 'drizzle-orm'
import { resolveNotifications, resolveNoticeSendHour, renderNotification, cardTypeOf, couponConfigOf, formatShortDate, discountConfigOf, discountText } from '@storehub/schemas'
import { localNow, birthdayMonthDaysToday, birthdayPeriod, isBirthdayToday, isSendTime, type NoticeKind } from './scheduled-notices-logic.js'
import { sendCardUpdate } from './push-dispatcher.js'
import { getGoogleConfig } from './config.js'
import { loyaltyOnSql, storeHasLoyalty } from './store-loyalty.js'

/** SQL (card alias `c`): a notice can reach the card. Twin of reachableSql in install-state-sql.ts. */
export function reachable() {
  const apple = sql`exists (select 1 from apple_pass_registrations r where r.card_id = c.id)`
  if (!getGoogleConfig()) return apple
  return sql`(${apple} or c.google_link_opened_at is not null or c.google_has_users = true or c.google_checked_at is null)`
}

export const NOTICE_TIME_ZONE = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'

export interface NoticeJob { logId: string; kind?: NoticeKind }

/** Kinds added with the card types: they go to their own queue (see JOBS.expiryNoticeSend). */
export const EXPIRY_NOTICE_KINDS: ReadonlySet<string> = new Set(['expiring', 'expiry_applied', 'expiry_cancelled'])
type Log = (msg: string, extra?: Record<string, unknown>) => void

interface ProgramRow { id: string; tenant_id: string; notifications: unknown; card_type: string; active: boolean }

/** Insert the log row (status by installation) unless the card already has one for this period. */
export async function record(p: Pick<ProgramRow, 'id' | 'tenant_id'>, cardId: string, kind: NoticeKind, period: string, installed: boolean, message?: string): Promise<string | null> {
  const [row] = await db.insert(loyaltyNoticeLog).values({
    tenantId: p.tenant_id, programId: p.id, cardId, kind, period,
    status: installed ? 'pending' : 'skipped_not_installed',
    ...(message ? { message } : {}),
  }).onConflictDoNothing().returning({ id: loyaltyNoticeLog.id })
  return row && installed ? row.id : null
}

export async function runNoticesTick(opts: { enqueue: (job: NoticeJob) => Promise<void>; now?: Date; log?: Log }) {
  const now = opts.now ?? new Date()
  const log: Log = opts.log ?? (() => {})
  const local = localNow(now, NOTICE_TIME_ZONE)
  const programs = (await db.execute(sql`
    select p.id, p.tenant_id, p.notifications, p.card_type, p.active
    from loyalty_programs p join tenants t on t.id = p.tenant_id
    where (p.active or p.card_type in ('gift', 'cashback')) and ${loyaltyOnSql(sql`t.config`)}`)) as unknown as ProgramRow[]
  const totals = { programs: 0, queued: 0, skipped: 0 }

  for (const p of programs) {
    const settings = resolveNotifications(p.notifications, p.card_type)
    const money = p.card_type === 'gift' || p.card_type === 'cashback'
    // D11: a deactivated gift or cashback program still lets customers spend their balance, so the reminder before it
    // expires still goes out. Birthday and last-visit notices are for active programs only.
    const birthdayOn = p.active && settings.birthday.enabled
    const inactiveOn = p.active && settings.inactive.enabled
    if (!birthdayOn && !inactiveOn && !(money && settings.expiring.enabled)) continue
    if (!isSendTime(local, resolveNoticeSendHour(p.notifications))) continue
    totals.programs++

    if (birthdayOn) {
      const period = birthdayPeriod(local.year)
      const days = birthdayMonthDaysToday(local)
      const match = sql.join(days.map((d) => sql`(extract(month from c.birth_date) = ${d.month} and extract(day from c.birth_date) = ${d.day})`), sql` or `)
      const rows = (await db.execute(sql`
        select c.id, ${reachable()} as installed
        from loyalty_cards c
        where c.program_id = ${p.id} and c.status = 'active' and c.demo_expires_at is null and c.birth_date is not null and (${match})
          and not exists (select 1 from loyalty_notice_log l where l.card_id = c.id and l.kind = 'birthday' and l.period = ${period})`)) as unknown as Array<{ id: string; installed: boolean }>
      for (const r of rows) {
        const logId = await record(p, r.id, 'birthday', period, r.installed)
        if (logId) { await opts.enqueue({ logId }); totals.queued++ } else if (!r.installed) totals.skipped++
      }
    }

    if (money && settings.expiring.enabled) {
      // Balance about to expire: within the next N days, still with money. Period = the expiry day, so a renewed card
      // (new date) gets a new reminder and the same date never notifies twice.
      const rows = (await db.execute(sql`
        select c.id, ${reachable()} as installed,
          to_char((c.expires_at at time zone 'UTC') at time zone ${NOTICE_TIME_ZONE}, 'YYYY-MM-DD') as period
        from loyalty_cards c
        where c.program_id = ${p.id} and c.status = 'active' and c.balance_cents > 0 and c.expires_at is not null
          and c.expires_at > (now() at time zone 'UTC')
          and c.expires_at <= (now() at time zone 'UTC') + make_interval(days => ${settings.expiring.days})
          and not exists (
            select 1 from loyalty_notice_log l where l.card_id = c.id and l.kind = 'expiring'
              and l.period = to_char((c.expires_at at time zone 'UTC') at time zone ${NOTICE_TIME_ZONE}, 'YYYY-MM-DD'))`)) as unknown as Array<{ id: string; installed: boolean; period: string }>
      for (const r of rows) {
        const logId = await record(p, r.id, 'expiring', r.period, r.installed)
        if (logId) { await opts.enqueue({ logId, kind: 'expiring' }); totals.queued++ } else if (!r.installed) totals.skipped++
      }
    }

    if (inactiveOn) {
      // Period = local date of the last visit (enrollment if they never came): a new absence, a new period.
      // Coupons: only while the coupon can still be used ("todavía tienes tu cupón" to a used or expired one is wrong).
      // Discounts: only while not expired ("recuerda que tienes 10 % de descuento" on an expired card is wrong).
      // Calendar days in the store's time zone, never elapsed hours (a 21:00 visit is already the next day in UTC).
      // The columns are `timestamp without time zone` holding UTC. Due: local date of the last visit + N days <= local
      // today, and it goes out at the first tick at or after the send hour (a worker that was down catches up that day).
      const lastVisitLocalDate = sql`((coalesce(c.last_scan_at, c.created_at) at time zone 'UTC') at time zone ${NOTICE_TIME_ZONE})::date`
      const usable = p.card_type === 'coupon' ? sql`and coalesce(c.uses_left, 0) > 0 and (c.expires_at is null or c.expires_at > (now() at time zone 'UTC'))`
        : p.card_type === 'discount' ? sql`and (c.expires_at is null or c.expires_at > (now() at time zone 'UTC'))` : sql``
      const rows = (await db.execute(sql`
        select c.id, c.birth_date::text as birth_date,
          ${reachable()} as installed,
          to_char(${lastVisitLocalDate}, 'YYYY-MM-DD') as period
        from loyalty_cards c
        where c.program_id = ${p.id} and c.status = 'active' and c.demo_expires_at is null
          and ${lastVisitLocalDate} + ${settings.inactive.days}::int <= ${local.date}::date
          ${usable}
          and not exists (
            select 1 from loyalty_notice_log l where l.card_id = c.id and l.kind = 'inactive'
              and l.period = to_char(${lastVisitLocalDate}, 'YYYY-MM-DD'))`)) as unknown as Array<{ id: string; birth_date: string | null; installed: boolean; period: string }>
      for (const r of rows) {
        // Birthday has priority: no last-visit reminder on the customer's birthday.
        if (birthdayOn && isBirthdayToday(r.birth_date, local)) continue
        const logId = await record(p, r.id, 'inactive', r.period, r.installed)
        if (logId) { await opts.enqueue({ logId }); totals.queued++ } else if (!r.installed) totals.skipped++
      }
    }
  }
  if (totals.queued || totals.skipped) log('loyalty notices tick', { ...totals, localDate: local.date, localHour: local.hour })
  return totals
}

/** Deliver one queued notice. Throws on transient failures so the queue retries; final failures are logged. */
export async function deliverNotice(job: NoticeJob, opts: { isLastAttempt?: boolean; log?: Log } = {}): Promise<'sent' | 'skipped' | 'failed'> {
  const entry = await db.query.loyaltyNoticeLog.findFirst({ where: (l, { eq }) => eq(l.id, job.logId) })
  if (!entry || entry.status !== 'pending') return 'skipped'
  const fail = async (error: string) => {
    await db.update(loyaltyNoticeLog).set({ status: 'failed', error }).where(eq(loyaltyNoticeLog.id, entry.id))
    opts.log?.('loyalty notice failed', { logId: entry.id, error })
    return 'failed' as const
  }
  try {
    const card = await db.query.loyaltyCards.findFirst({ where: (c, { eq }) => eq(c.id, entry.cardId) })
    const program = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, entry.programId) })
    const tenant = await db.query.tenants.findFirst({ where: (t, { eq }) => eq(t.id, entry.tenantId), columns: { name: true } })
    if (!card || !program || card.status !== 'active') return await fail('La tarjeta ya no está activa')
    // MO-3: queued while the store had Loyalty and sent after it was turned off: nothing goes out.
    if (!(await storeHasLoyalty(entry.tenantId))) return await fail('Lealtad se apagó antes de enviarse')
    // Notices written when they were created (an expiry applied or cancelled by the owner) carry their own text.
    const preset = entry.message
    const setting = preset ? null : resolveNotifications(program.notifications, program.cardType)[entry.kind as 'birthday' | 'inactive' | 'expiring']
    if (!preset && !setting?.enabled) return await fail('El aviso se apagó antes de enviarse')
    const text = preset ?? renderNotification(setting!.message, {
      customerName: card.customerName, businessName: tenant?.name ?? program.name, points: card.points,
      rewardThreshold: program.rewardThreshold, rewardDescription: program.rewardDescription,
      cardType: cardTypeOf(program.cardType), balanceCents: card.balanceCents,
      ...(card.expiresAt ? { expiresText: formatShortDate(card.expiresAt, NOTICE_TIME_ZONE) } : {}),
      ...(cardTypeOf(program.cardType) === 'discount' ? { discountText: discountText(discountConfigOf(program.typeConfig)), expiresText: card.expiresAt ? formatShortDate(card.expiresAt, NOTICE_TIME_ZONE) : null } : {}),
      ...(cardTypeOf(program.cardType) === 'coupon' ? { couponDescription: couponConfigOf(program.typeConfig).description, usesLeft: card.usesLeft, expiresText: card.expiresAt ? formatShortDate(card.expiresAt, NOTICE_TIME_ZONE) : null } : {}),
    })
    await sendCardUpdate(card.id, undefined, { noticeText: text })
    await db.update(loyaltyNoticeLog).set({ status: 'sent', message: text, sentAt: sql`now()` })
      .where(and(eq(loyaltyNoticeLog.id, entry.id), eq(loyaltyNoticeLog.status, 'pending')))
    return 'sent'
  } catch (err) {
    if (opts.isLastAttempt) return await fail(String((err as Error)?.message ?? err).slice(0, 300))
    throw err
  }
}
