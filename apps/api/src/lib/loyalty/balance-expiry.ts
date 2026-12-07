/**
 * Balance expiry of gift and cashback cards (.kiro/specs/loyalty-card-types.md, part 5, decisions D2 / P1 / P2).
 *
 *  - Sweep (worker, every notices tick): zero the balance of cards whose expiry passed, with an `expire` movement
 *    (movements.ts expireIfDue, the same function every money operation calls first), and refresh their pass.
 *  - Apply an expiry to cards already issued: only cards that still have money; the date is at least today + 30 days
 *    unless the owner takes responsibility (then from tomorrow, never retroactive). A card that already expires earlier
 *    keeps its date. Each affected customer gets a notice (scheduled-notices queue: one per card and date). Audited.
 *  - Cancel an applied expiry before its date: the cards with exactly that date stop expiring; notice and audit.
 *
 * Each application is recorded with the cards it changed and their previous expiry (loyalty_expiry_applications, migration
 * 0043). Idempotent: the program row is locked while applying or cancelling; a second apply of the same date (double
 * click, retry) finds the live application, answers with it and queues any notice still missing.
 */
import { db, loyaltyCards, loyaltyPrograms, loyaltyExpiryApplications, loyaltyExpiryApplicationCards, auditLog } from '@storehub/db'
import { and, asc, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm'
import {
  businessDayEnd, expiryApplyProblem, isCalendarYmd, formatMoney, formatShortDate, isMoneyType, displayFirstName,
} from '@storehub/schemas'
import { expireIfDue } from './movements.js'
import { sendCardUpdate } from './push-dispatcher.js'
import { reachable, record } from './scheduled-notices.js'
import { JOBS } from '../jobs/definitions.js'
import { getProducer } from '../jobs/producer.js'

const TZ = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
type Log = (msg: string, extra?: Record<string, unknown>) => void

// ─── Sweep ──────────────────────────────────────────────────────────────────

/**
 * Expire every balance that is due (in batches, each card in its own short transaction). Returns how many expired.
 * One card failing (a lock timeout, a bad row) is logged and skipped: it is retried on the next tick and never stops the
 * other cards. `failed` counts them.
 */
export async function sweepExpiredBalances(opts: { now?: Date; log?: Log; shouldStop?: () => boolean } = {}): Promise<number> {
  const now = opts.now ?? new Date()
  let expired = 0
  let failed = 0
  let after: string | null = null
  for (;;) {
    if (opts.shouldStop?.()) break
    const due: Array<{ id: string }> = await db.select({ id: loyaltyCards.id }).from(loyaltyCards)
      .where(and(lt(loyaltyCards.expiresAt, now), gt(loyaltyCards.balanceCents, 0), ...(after ? [gt(loyaltyCards.id, after)] : [])))
      .orderBy(asc(loyaltyCards.id)).limit(200)
    if (due.length === 0) break
    for (const { id } of due) {
      try {
        const cents = await expireOne(id, now)
        if (cents > 0) { expired++; await sendCardUpdate(id) }
      } catch (err) {
        failed++
        opts.log?.('loyalty balance expiry failed', { cardId: id, error: String((err as Error)?.message ?? err).slice(0, 300) })
      }
    }
    after = due[due.length - 1].id
    if (due.length < 200) break
  }
  if (expired || failed) opts.log?.('loyalty balances expired', { cards: expired, failed })
  return expired
}

/** Expire one card's balance if due (its own transaction, row locked). Exported for the sweep's tests. */
export async function expireOne(id: string, now: Date): Promise<number> {
  return db.transaction(async (tx) => {
    const [card] = await tx.select().from(loyaltyCards).where(eq(loyaltyCards.id, id)).for('update')
    return card ? (await expireIfDue(tx, card, now)).expiredCents : 0
  })
}

// ─── Apply to cards already issued / cancel ────────────────────────────────

type Program = typeof loyaltyPrograms.$inferSelect

async function moneyProgram(tenantId: string, programId: string): Promise<Program | null> {
  const p = await db.query.loyaltyPrograms.findFirst({ where: (x, { eq, and }) => and(eq(x.id, programId), eq(x.tenantId, tenantId)) })
  return p && isMoneyType(p.cardType) ? p : null
}

/** Cards an expiry on `until` would change: still with money, active or blocked, without an earlier expiry. */
function affectedWhere(programId: string, until: Date) {
  return and(
    eq(loyaltyCards.programId, programId), inArray(loyaltyCards.status, ['active', 'blocked']), gt(loyaltyCards.balanceCents, 0),
    sql`(${loyaltyCards.expiresAt} is null or ${loyaltyCards.expiresAt} > ${until.toISOString()}::timestamp)`,
  )
}

/** What the owner sees before confirming: how many cards change, how much money, how many get the notice. */
export async function previewExpiry(tenantId: string, programId: string, ymd: string, underResponsibility: boolean, now = new Date()) {
  const program = await moneyProgram(tenantId, programId)
  if (!program) return { error: 'Programa de saldo no encontrado', status: 404 as const }
  const problem = expiryApplyProblem(ymd, now, TZ, underResponsibility)
  if (problem) return { error: problem, status: 400 as const }
  const until = businessDayEnd(ymd, TZ)
  const [row] = (await db.execute(sql`
    select count(*)::int as cards, coalesce(sum(c.balance_cents), 0)::bigint as cents, (count(*) filter (where ${reachable()}))::int as reachable
    from loyalty_cards c
    where c.program_id = ${programId} and c.status in ('active', 'blocked') and c.balance_cents > 0
      and (c.expires_at is null or c.expires_at > ${until.toISOString()}::timestamp)`)) as unknown as Array<{ cards: number; cents: string; reachable: number }>
  return { status: 200 as const, body: { date: ymd, cards: row.cards, balanceCents: Number(row.cents), reachable: row.reachable, notReached: row.cards - row.reachable } }
}

function noticeText(kind: 'applied' | 'cancelled', c: { customerName: string; balanceCents: number }, businessName: string, ymd: string) {
  const date = formatShortDate(businessDayEnd(ymd, TZ), TZ)
  const name = displayFirstName(c.customerName)
  return kind === 'applied'
    ? `${name}, tu saldo de ${formatMoney(c.balanceCents)} en ${businessName} vence el ${date}. Úsalo antes de esa fecha.`
    : `Buenas noticias, ${name}: tu saldo de ${formatMoney(c.balanceCents)} en ${businessName} ya no vence el ${date}.`
}

/**
 * Make sure every card of an application has its notice queued. Safe to repeat (a retry after a failure, a double
 * click): `record` creates the log row once per card, kind and period, and every row still pending is (re)queued with
 * its own id as the job id, so a notice already waiting in the queue is not queued twice.
 */
async function queueNotices(program: Pick<Program, 'id' | 'tenantId'>, kind: 'expiry_applied' | 'expiry_cancelled', ymd: string, cardIds: string[], businessName: string) {
  if (cardIds.length === 0) return { queued: 0, skipped: 0 }
  const ids = sql.join(cardIds.map((id) => sql`${id}::uuid`), sql`, `)
  const rows = (await db.execute(sql`
    select c.id, c.customer_name, c.balance_cents, ${reachable()} as installed from loyalty_cards c where c.id in (${ids})`)) as unknown as Array<{ id: string; customer_name: string; balance_cents: number; installed: boolean }>
  for (const r of rows) {
    const text = noticeText(kind === 'expiry_applied' ? 'applied' : 'cancelled', { customerName: r.customer_name, balanceCents: r.balance_cents }, businessName, ymd)
    await record({ id: program.id, tenant_id: program.tenantId }, r.id, kind, ymd, r.installed, text)
  }
  const pending = (await db.execute(sql`
    select id from loyalty_notice_log where program_id = ${program.id} and kind = ${kind} and period = ${ymd} and status = 'pending' and card_id in (${ids})`)) as unknown as Array<{ id: string }>
  const producer = await getProducer()
  for (const p of pending) await producer.send(JOBS.expiryNoticeSend, { logId: p.id }, { id: p.id })
  const [{ skipped }] = (await db.execute(sql`
    select count(*)::int as skipped from loyalty_notice_log where program_id = ${program.id} and kind = ${kind} and period = ${ymd} and status = 'skipped_not_installed' and card_id in (${ids})`)) as unknown as Array<{ skipped: number }>
  return { queued: pending.length, skipped }
}

/** The live (not cancelled) application of a program for a day, if any. */
async function liveApplication(ex: Pick<typeof db, 'select'>, programId: string, ymd: string) {
  const [app] = await ex.select().from(loyaltyExpiryApplications)
    .where(and(eq(loyaltyExpiryApplications.programId, programId), eq(loyaltyExpiryApplications.expiryDate, ymd), isNull(loyaltyExpiryApplications.cancelledAt)))
  return app ?? null
}

async function applicationCardIds(applicationId: string): Promise<string[]> {
  const rows = await db.select({ id: loyaltyExpiryApplicationCards.cardId }).from(loyaltyExpiryApplicationCards).where(eq(loyaltyExpiryApplicationCards.applicationId, applicationId))
  return rows.map((r) => r.id)
}

export async function applyExpiry(o: { tenantId: string; programId: string; userId: string; ymd: string; underResponsibility: boolean; confirmWord?: string; businessName: string; now?: Date }) {
  const now = o.now ?? new Date()
  const program = await moneyProgram(o.tenantId, o.programId)
  if (!program) return { status: 404 as const, body: { error: 'Programa de saldo no encontrado' } }
  if (o.underResponsibility && o.confirmWord?.trim().toUpperCase() !== 'ENTIENDO') {
    return { status: 400 as const, body: { error: 'Para aplicar con menos de 30 días de aviso escribe ENTIENDO.' } }
  }
  // The calendar check goes first: an impossible day ("2027-02-31") must not reach the date column below.
  if (!isCalendarYmd(o.ymd)) return { status: 400 as const, body: { error: 'Elige una fecha válida.' } }

  // A live application of the same day: answer with it and queue whatever notice is still missing (a retry after a
  // failure while queueing). Checked before the date rule: the day may now be under 30 days away.
  const existing = await liveApplication(db, program.id, o.ymd)
  if (!existing) {
    const problem = expiryApplyProblem(o.ymd, now, TZ, o.underResponsibility)
    if (problem) return { status: 400 as const, body: { error: problem } }
  }
  const until = businessDayEnd(o.ymd, TZ)

  const result = existing ? { replay: true, applicationId: existing.id } : await db.transaction(async (tx) => {
    await tx.select({ id: loyaltyPrograms.id }).from(loyaltyPrograms).where(eq(loyaltyPrograms.id, program.id)).for('update')
    const again = await liveApplication(tx, program.id, o.ymd)
    if (again) return { replay: true, applicationId: again.id }
    const affected = await tx.select({ id: loyaltyCards.id, previous: loyaltyCards.expiresAt }).from(loyaltyCards).where(affectedWhere(program.id, until)).for('update')
    const [app] = await tx.insert(loyaltyExpiryApplications).values({
      tenantId: o.tenantId, programId: program.id, expiryDate: o.ymd, expiresAt: until, underResponsibility: o.underResponsibility, createdBy: o.userId,
    }).returning({ id: loyaltyExpiryApplications.id })
    if (affected.length > 0) {
      await tx.insert(loyaltyExpiryApplicationCards).values(affected.map((c) => ({ applicationId: app.id, cardId: c.id, previousExpiresAt: c.previous })))
      await tx.update(loyaltyCards).set({ expiresAt: until }).where(inArray(loyaltyCards.id, affected.map((c) => c.id)))
    }
    await tx.insert(auditLog).values({
      tenantId: o.tenantId, userId: o.userId, eventType: 'loyalty_expiry_applied', entityType: 'loyalty_program', entityId: program.id,
      payload: { applicationId: app.id, date: o.ymd, expiresAt: until.toISOString(), cards: affected.length, underResponsibility: o.underResponsibility, minNoticeDays: 30 },
    })
    return { replay: false, applicationId: app.id }
  })
  const cardIds = await applicationCardIds(result.applicationId)
  // Each notice re-issues its card's pass (deliverNotice → sendCardUpdate), which shows the new VENCE date.
  const notices = await queueNotices(program, 'expiry_applied', o.ymd, cardIds, o.businessName)
  return { status: 200 as const, body: { date: o.ymd, cards: cardIds.length, replay: result.replay, ...notices } }
}

/**
 * Cancel a live application before its day: only the cards it changed that still carry its date get their previous
 * expiry back (none, or the rule's date). A card renewed by a load since then keeps its new date. A day that was never
 * applied (or was already cancelled) is refused.
 */
export async function cancelExpiry(o: { tenantId: string; programId: string; userId: string; ymd: string; businessName: string; now?: Date }) {
  const now = o.now ?? new Date()
  const program = await moneyProgram(o.tenantId, o.programId)
  if (!program) return { status: 404 as const, body: { error: 'Programa de saldo no encontrado' } }
  if (!isCalendarYmd(o.ymd)) return { status: 400 as const, body: { error: 'Fecha inválida' } }
  const until = businessDayEnd(o.ymd, TZ)
  if (until.getTime() < now.getTime()) return { status: 409 as const, body: { error: 'Esa fecha ya pasó: los saldos ya vencieron y no se pueden recuperar desde aquí.' } }
  const restored = await db.transaction(async (tx) => {
    await tx.select({ id: loyaltyPrograms.id }).from(loyaltyPrograms).where(eq(loyaltyPrograms.id, program.id)).for('update')
    const app = await liveApplication(tx, program.id, o.ymd)
    if (!app) return null
    const rows = (await tx.execute(sql`
      update loyalty_cards c set expires_at = a.previous_expires_at
      from loyalty_expiry_application_cards a
      where a.application_id = ${app.id} and a.card_id = c.id and c.expires_at = ${app.expiresAt.toISOString()}::timestamp
      returning c.id, c.balance_cents`)) as unknown as Array<{ id: string; balance_cents: number }>
    await tx.update(loyaltyExpiryApplications).set({ cancelledAt: now, cancelledBy: o.userId }).where(eq(loyaltyExpiryApplications.id, app.id))
    await tx.insert(auditLog).values({
      tenantId: o.tenantId, userId: o.userId, eventType: 'loyalty_expiry_cancelled', entityType: 'loyalty_program', entityId: program.id,
      payload: { applicationId: app.id, date: o.ymd, cards: rows.length },
    })
    return rows
  })
  if (!restored) return { status: 409 as const, body: { error: 'No hay un vencimiento aplicado para esa fecha.' } }
  const notices = await queueNotices(program, 'expiry_cancelled', o.ymd, restored.filter((c) => c.balance_cents > 0).map((c) => c.id), o.businessName)
  return { status: 200 as const, body: { date: o.ymd, cards: restored.length, ...notices } }
}

/** Live applications still ahead, with how many of their cards still carry the date. */
export async function listAppliedExpiries(tenantId: string, programId: string, now = new Date()) {
  const program = await moneyProgram(tenantId, programId)
  if (!program) return null
  const rows = (await db.execute(sql`
    select a.expiry_date::text as date, a.under_responsibility, a.created_at,
      (select count(*)::int from loyalty_expiry_application_cards x join loyalty_cards c on c.id = x.card_id
        where x.application_id = a.id and c.expires_at = a.expires_at) as cards
    from loyalty_expiry_applications a
    where a.tenant_id = ${tenantId} and a.program_id = ${programId} and a.cancelled_at is null and a.expires_at > ${now.toISOString()}::timestamp
    order by a.created_at desc`)) as unknown as Array<{ date: string; under_responsibility: boolean; created_at: string; cards: number }>
  return rows.map((r) => ({ date: r.date, underResponsibility: r.under_responsibility, appliedAt: r.created_at, cards: r.cards }))
}

/** Whether a rule change makes balances expire sooner than before (needs the legal warning in the panel). */
export function expiryRuleTightened(before: number | null, after: number | null): boolean {
  if (after === null) return false
  return before === null || after < before
}

