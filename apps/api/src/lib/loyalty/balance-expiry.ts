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
 * 0044). Idempotent: the program row is locked while applying or cancelling; a second apply of the same date (double
 * click, retry) finds the live application, answers with it and queues any notice still missing.
 */
import { db, loyaltyCards, loyaltyPrograms, loyaltyExpiryApplications, loyaltyExpiryApplicationCards, auditLog } from '@storehub/db'
import { and, asc, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm'
import {
  businessDayEnd, expiryApplyProblem, isCalendarYmd, formatMoney, formatShortDate, isMoneyType, displayFirstName,
  cardTypeAllowed, CARD_TYPES_ADDON_REMOVED, type LoyaltyAddons,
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

/** Postgres takes at most 65,535 parameters per statement: big programs are written and read in batches. */
const BATCH = 1000
function chunks<T>(items: T[], size = BATCH): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/**
 * Make sure every card of an application has its notice queued. Safe to repeat (a retry after a failure, a double
 * click): `record` creates the log row once per card, kind and period, and every row still pending is (re)queued with
 * its own id as the job id, so a notice already waiting in the queue is not queued twice.
 * The period is the APPLICATION id (not the date): applying the same date again after cancelling it is a new
 * application, so the customer is told again.
 */
async function queueNotices(program: Pick<Program, 'id' | 'tenantId'>, kind: 'expiry_applied' | 'expiry_cancelled', ymd: string, applicationId: string, cardIds: string[], businessName: string) {
  let queued = 0
  let skipped = 0
  const producer = cardIds.length > 0 ? await getProducer() : null
  for (const part of chunks(cardIds)) {
    const ids = sql.join(part.map((id) => sql`${id}::uuid`), sql`, `)
    const rows = (await db.execute(sql`
      select c.id, c.customer_name, c.balance_cents, ${reachable()} as installed from loyalty_cards c where c.id in (${ids})`)) as unknown as Array<{ id: string; customer_name: string; balance_cents: number; installed: boolean }>
    for (const r of rows) {
      const text = noticeText(kind === 'expiry_applied' ? 'applied' : 'cancelled', { customerName: r.customer_name, balanceCents: r.balance_cents }, businessName, ymd)
      await record({ id: program.id, tenant_id: program.tenantId }, r.id, kind, applicationId, r.installed, text)
    }
    const pending = (await db.execute(sql`
      select id from loyalty_notice_log where program_id = ${program.id} and kind = ${kind} and period = ${applicationId} and status = 'pending' and card_id in (${ids})`)) as unknown as Array<{ id: string }>
    for (const n of pending) await producer!.send(JOBS.expiryNoticeSend, { logId: n.id }, { id: n.id })
    queued += pending.length
    const [row] = (await db.execute(sql`
      select count(*)::int as skipped from loyalty_notice_log where program_id = ${program.id} and kind = ${kind} and period = ${applicationId} and status = 'skipped_not_installed' and card_id in (${ids})`)) as unknown as Array<{ skipped: number }>
    skipped += row.skipped
  }
  return { queued, skipped }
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

export async function applyExpiry(o: { tenantId: string; programId: string; userId: string; ymd: string; underResponsibility: boolean; confirmWord?: string; businessName: string; addons: LoyaltyAddons; now?: Date }) {
  const now = o.now ?? new Date()
  const program = await moneyProgram(o.tenantId, o.programId)
  if (!program) return { status: 404 as const, body: { error: 'Programa de saldo no encontrado' } }
  // MO-2: a store that no longer has the card-types add-on does not set new expiry dates on that type of card.
  if (!cardTypeAllowed(program.cardType, o.addons)) return { status: 409 as const, body: { error: CARD_TYPES_ADDON_REMOVED } }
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

  const result: { replay: boolean; applicationId: string } | { refused: string } = existing ? { replay: true, applicationId: existing.id } : await db.transaction(async (tx): Promise<{ replay: boolean; applicationId: string } | { refused: string }> => {
    await tx.select({ id: loyaltyPrograms.id }).from(loyaltyPrograms).where(eq(loyaltyPrograms.id, program.id)).for('update')
    const again = await liveApplication(tx, program.id, o.ymd)
    if (again) return { replay: true, applicationId: again.id }
    // An earlier date while a later one is live would stack them (cancelling both could leave a cancelled date on the
    // card): the owner cancels the later one first.
    const [later] = await tx.select({ date: loyaltyExpiryApplications.expiryDate }).from(loyaltyExpiryApplications)
      .where(and(eq(loyaltyExpiryApplications.programId, program.id), isNull(loyaltyExpiryApplications.cancelledAt), gt(loyaltyExpiryApplications.expiryDate, o.ymd)))
      .orderBy(asc(loyaltyExpiryApplications.expiryDate)).limit(1)
    if (later) return { refused: `Ya hay un vencimiento aplicado el ${formatShortDate(businessDayEnd(later.date, TZ), TZ)}. Cancélalo primero.` }
    const affected = await tx.select({ id: loyaltyCards.id, previous: loyaltyCards.expiresAt }).from(loyaltyCards).where(affectedWhere(program.id, until)).for('update')
    const [app] = await tx.insert(loyaltyExpiryApplications).values({
      tenantId: o.tenantId, programId: program.id, expiryDate: o.ymd, expiresAt: until, underResponsibility: o.underResponsibility, createdBy: o.userId,
    }).returning({ id: loyaltyExpiryApplications.id })
    for (const part of chunks(affected)) {
      // Which live application (if any) had set each card's current date, so a later cancel knows where it came from.
      const origins = (await tx.execute(sql`
        select x.card_id, a.id from loyalty_expiry_application_cards x
        join loyalty_expiry_applications a on a.id = x.application_id and a.cancelled_at is null and a.program_id = ${program.id}
        join loyalty_cards c on c.id = x.card_id and c.expires_at = a.expires_at
        where x.card_id in (${sql.join(part.map((c) => sql`${c.id}::uuid`), sql`, `)})`)) as unknown as Array<{ card_id: string; id: string }>
      const originOf = new Map(origins.map((r) => [r.card_id, r.id]))
      await tx.insert(loyaltyExpiryApplicationCards).values(part.map((c) => ({ applicationId: app.id, cardId: c.id, previousExpiresAt: c.previous, previousApplicationId: originOf.get(c.id) ?? null })))
      await tx.update(loyaltyCards).set({ expiresAt: until }).where(inArray(loyaltyCards.id, part.map((c) => c.id)))
    }
    await tx.insert(auditLog).values({
      tenantId: o.tenantId, userId: o.userId, eventType: 'loyalty_expiry_applied', entityType: 'loyalty_program', entityId: program.id,
      payload: { applicationId: app.id, date: o.ymd, expiresAt: until.toISOString(), cards: affected.length, underResponsibility: o.underResponsibility, minNoticeDays: 30 },
    })
    return { replay: false, applicationId: app.id }
  })
  if ('refused' in result) return { status: 409 as const, body: { error: result.refused } }
  const cardIds = await applicationCardIds(result.applicationId)
  // Each notice re-issues its card's pass (deliverNotice → sendCardUpdate), which shows the new VENCE date.
  const notices = await queueNotices(program, 'expiry_applied', o.ymd, result.applicationId, cardIds, o.businessName)
  return { status: 200 as const, body: { date: o.ymd, cards: cardIds.length, replay: result.replay, ...notices } }
}

/**
 * For each card of an application: the date it goes back to when the application is cancelled (its previous date, or,
 * if that came from another application already cancelled, further back). Shared by the cancel and its preview.
 */
function restoreChain(applicationId: string) {
  return sql`with recursive chain as (
        select x.card_id, x.previous_expires_at as prev, x.previous_application_id as origin, 0 as depth
        from loyalty_expiry_application_cards x where x.application_id = ${applicationId}
        union all
        select ch.card_id, y.previous_expires_at, y.previous_application_id, ch.depth + 1
        from chain ch
        join loyalty_expiry_applications oa on oa.id = ch.origin and oa.cancelled_at is not null
        join loyalty_expiry_application_cards y on y.application_id = oa.id and y.card_id = ch.card_id
        where ch.depth < 50
      ),
      resolved as (select distinct on (card_id) card_id, prev from chain order by card_id, depth desc)`
}

/**
 * What cancelling a live application would do, without changing anything, so the panel can warn the owner. The case
 * to warn about: another application is live (for example 31 dic) and the cards of this one (30 nov) would be left WITHOUT
 * expiry, because the other one never included them (they already had an earlier date when it was applied). Applying
 * the same live date again does not add cards (it is a retry), so the way to include them is to cancel it and apply it again.
 */
export async function previewCancelExpiry(tenantId: string, programId: string, ymd: string) {
  const program = await moneyProgram(tenantId, programId)
  if (!program) return { status: 404 as const, body: { error: 'Programa de saldo no encontrado' } }
  if (!isCalendarYmd(ymd)) return { status: 400 as const, body: { error: 'Fecha inválida' } }
  const app = await liveApplication(db, program.id, ymd)
  if (!app) return { status: 409 as const, body: { error: 'No hay un vencimiento aplicado para esa fecha.' } }
  const [counts] = (await db.execute(sql`
    ${restoreChain(app.id)}
    select count(*)::int as cards, (count(*) filter (where r.prev is null))::int as without_expiry
    from resolved r join loyalty_cards c on c.id = r.card_id and c.expires_at = ${app.expiresAt.toISOString()}::timestamp`)) as unknown as Array<{ cards: number; without_expiry: number }>
  const others = await db.select({ date: loyaltyExpiryApplications.expiryDate }).from(loyaltyExpiryApplications)
    .where(and(eq(loyaltyExpiryApplications.programId, program.id), isNull(loyaltyExpiryApplications.cancelledAt), gt(loyaltyExpiryApplications.expiresAt, new Date())))
    .orderBy(asc(loyaltyExpiryApplications.expiryDate))
  return {
    status: 200 as const,
    body: { date: ymd, cards: counts?.cards ?? 0, withoutExpiry: counts?.without_expiry ?? 0, otherLive: others.map((o) => o.date).filter((d) => d !== ymd) },
  }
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
    // Each card still carrying this date goes back to the date it had before. If that date came from another
    // application that is cancelled by now, go further back (the chain ends at a live application or at none).
    const rows = (await tx.execute(sql`
      ${restoreChain(app.id)}
      update loyalty_cards c set expires_at = r.prev
      from resolved r
      where r.card_id = c.id and c.expires_at = ${app.expiresAt.toISOString()}::timestamp
      returning c.id, c.balance_cents`)) as unknown as Array<{ id: string; balance_cents: number }>
    await tx.update(loyaltyExpiryApplications).set({ cancelledAt: now, cancelledBy: o.userId }).where(eq(loyaltyExpiryApplications.id, app.id))
    await tx.insert(auditLog).values({
      tenantId: o.tenantId, userId: o.userId, eventType: 'loyalty_expiry_cancelled', entityType: 'loyalty_program', entityId: program.id,
      payload: { applicationId: app.id, date: o.ymd, cards: rows.length },
    })
    return { applicationId: app.id, rows }
  })
  if (!restored) return { status: 409 as const, body: { error: 'No hay un vencimiento aplicado para esa fecha.' } }
  const notices = await queueNotices(program, 'expiry_cancelled', o.ymd, restored.applicationId, restored.rows.filter((c) => c.balance_cents > 0).map((c) => c.id), o.businessName)
  return { status: 200 as const, body: { date: o.ymd, cards: restored.rows.length, ...notices } }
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

