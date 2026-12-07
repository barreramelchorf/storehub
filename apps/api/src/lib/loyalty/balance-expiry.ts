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
 * Idempotent: the program row is locked while applying or cancelling; a second apply of the same date (double click,
 * retry) finds the first one in the audit log and answers with it.
 */
import { db, loyaltyCards, loyaltyPrograms, auditLog } from '@storehub/db'
import { and, asc, eq, gt, inArray, lt, sql } from 'drizzle-orm'
import {
  businessDayEnd, expiryApplyProblem, formatMoney, formatShortDate, isMoneyType, displayFirstName,
} from '@storehub/schemas'
import { expireIfDue } from './movements.js'
import { sendCardUpdate } from './push-dispatcher.js'
import { reachable, record } from './scheduled-notices.js'
import { JOBS } from '../jobs/definitions.js'
import { getProducer } from '../jobs/producer.js'

const TZ = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
type Log = (msg: string, extra?: Record<string, unknown>) => void

// ─── Sweep ──────────────────────────────────────────────────────────────────

/** Expire every balance that is due (in batches, each card in its own short transaction). Returns how many expired. */
export async function sweepExpiredBalances(opts: { now?: Date; log?: Log; shouldStop?: () => boolean } = {}): Promise<number> {
  const now = opts.now ?? new Date()
  let expired = 0
  let after: string | null = null
  for (;;) {
    if (opts.shouldStop?.()) break
    const due: Array<{ id: string }> = await db.select({ id: loyaltyCards.id }).from(loyaltyCards)
      .where(and(lt(loyaltyCards.expiresAt, now), gt(loyaltyCards.balanceCents, 0), ...(after ? [gt(loyaltyCards.id, after)] : [])))
      .orderBy(asc(loyaltyCards.id)).limit(200)
    if (due.length === 0) break
    for (const { id } of due) {
      const cents = await db.transaction(async (tx) => {
        const [card] = await tx.select().from(loyaltyCards).where(eq(loyaltyCards.id, id)).for('update')
        return card ? (await expireIfDue(tx, card, now)).expiredCents : 0
      })
      if (cents > 0) { expired++; await sendCardUpdate(id) }
    }
    after = due[due.length - 1].id
    if (due.length < 200) break
  }
  if (expired) opts.log?.('loyalty balances expired', { cards: expired })
  return expired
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

/** Queue one notice per card (scheduled-notices queue); cards that cannot receive it are logged as skipped. */
async function queueNotices(program: Program, kind: 'expiry_applied' | 'expiry_cancelled', ymd: string, cardIds: string[], businessName: string) {
  if (cardIds.length === 0) return { queued: 0, skipped: 0 }
  const ids = sql.join(cardIds.map((id) => sql`${id}::uuid`), sql`, `)
  const rows = (await db.execute(sql`
    select c.id, c.customer_name, c.balance_cents, ${reachable()} as installed from loyalty_cards c where c.id in (${ids})`)) as unknown as Array<{ id: string; customer_name: string; balance_cents: number; installed: boolean }>
  let queued = 0, skipped = 0
  const producer = await getProducer()
  for (const r of rows) {
    const text = noticeText(kind === 'expiry_applied' ? 'applied' : 'cancelled', { customerName: r.customer_name, balanceCents: r.balance_cents }, businessName, ymd)
    const logId = await record({ id: program.id, tenant_id: program.tenantId }, r.id, kind, ymd, r.installed, text)
    if (logId) { await producer.send(JOBS.noticeSend, { logId }); queued++ } else if (!r.installed) skipped++
  }
  return { queued, skipped }
}

export async function applyExpiry(o: { tenantId: string; programId: string; userId: string; ymd: string; underResponsibility: boolean; confirmWord?: string; businessName: string; now?: Date }) {
  const now = o.now ?? new Date()
  const program = await moneyProgram(o.tenantId, o.programId)
  if (!program) return { status: 404 as const, body: { error: 'Programa de saldo no encontrado' } }
  if (o.underResponsibility && o.confirmWord?.trim().toUpperCase() !== 'ENTIENDO') {
    return { status: 400 as const, body: { error: 'Para aplicar con menos de 30 días de aviso escribe ENTIENDO.' } }
  }
  const problem = expiryApplyProblem(o.ymd, now, TZ, o.underResponsibility)
  if (problem) return { status: 400 as const, body: { error: problem } }
  const until = businessDayEnd(o.ymd, TZ)

  const result = await db.transaction(async (tx) => {
    await tx.select({ id: loyaltyPrograms.id }).from(loyaltyPrograms).where(eq(loyaltyPrograms.id, program.id)).for('update')
    const [prev] = (await tx.execute(sql`
      select payload from audit_log where tenant_id = ${o.tenantId} and entity_type = 'loyalty_program' and entity_id = ${program.id}
        and event_type = 'loyalty_expiry_applied' and payload->>'date' = ${o.ymd}
        and not exists (select 1 from audit_log x where x.entity_id = ${program.id} and x.event_type = 'loyalty_expiry_cancelled' and x.payload->>'date' = ${o.ymd} and x.created_at > audit_log.created_at)
      order by created_at desc limit 1`)) as unknown as Array<{ payload: { cards: number } }>
    if (prev) return { replay: true, cardIds: [] as string[], cards: prev.payload.cards }
    const changed = await tx.update(loyaltyCards).set({ expiresAt: until }).where(affectedWhere(program.id, until)).returning({ id: loyaltyCards.id })
    await tx.insert(auditLog).values({
      tenantId: o.tenantId, userId: o.userId, eventType: 'loyalty_expiry_applied', entityType: 'loyalty_program', entityId: program.id,
      payload: { date: o.ymd, expiresAt: until.toISOString(), cards: changed.length, underResponsibility: o.underResponsibility, minNoticeDays: 30 },
    })
    return { replay: false, cardIds: changed.map((c) => c.id), cards: changed.length }
  })
  const notices = result.replay ? { queued: 0, skipped: 0 } : await queueNotices(program, 'expiry_applied', o.ymd, result.cardIds, o.businessName)
  return { status: 200 as const, body: { date: o.ymd, cards: result.cards, replay: result.replay, ...notices } }
}

export async function cancelExpiry(o: { tenantId: string; programId: string; userId: string; ymd: string; businessName: string; now?: Date }) {
  const now = o.now ?? new Date()
  const program = await moneyProgram(o.tenantId, o.programId)
  if (!program) return { status: 404 as const, body: { error: 'Programa de saldo no encontrado' } }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.ymd)) return { status: 400 as const, body: { error: 'Fecha inválida' } }
  const until = businessDayEnd(o.ymd, TZ)
  if (until.getTime() < now.getTime()) return { status: 409 as const, body: { error: 'Esa fecha ya pasó: los saldos ya vencieron y no se pueden recuperar desde aquí.' } }
  const cleared = await db.transaction(async (tx) => {
    await tx.select({ id: loyaltyPrograms.id }).from(loyaltyPrograms).where(eq(loyaltyPrograms.id, program.id)).for('update')
    const rows = await tx.update(loyaltyCards).set({ expiresAt: null })
      .where(and(eq(loyaltyCards.programId, program.id), eq(loyaltyCards.expiresAt, until))).returning({ id: loyaltyCards.id, balanceCents: loyaltyCards.balanceCents })
    await tx.insert(auditLog).values({
      tenantId: o.tenantId, userId: o.userId, eventType: 'loyalty_expiry_cancelled', entityType: 'loyalty_program', entityId: program.id,
      payload: { date: o.ymd, cards: rows.length },
    })
    return rows
  })
  const withMoney = cleared.filter((c) => c.balanceCents > 0).map((c) => c.id)
  for (const c of cleared) void sendCardUpdate(c.id)
  const notices = await queueNotices(program, 'expiry_cancelled', o.ymd, withMoney, o.businessName)
  return { status: 200 as const, body: { date: o.ymd, cards: cleared.length, ...notices } }
}

/** Expiries applied to the program that are still ahead (not cancelled, date not passed), with the cards that keep it. */
export async function listAppliedExpiries(tenantId: string, programId: string, now = new Date()) {
  const program = await moneyProgram(tenantId, programId)
  if (!program) return null
  const rows = (await db.execute(sql`
    select a.payload->>'date' as date, (a.payload->>'underResponsibility')::boolean as under_responsibility, a.created_at,
      (select count(*)::int from loyalty_cards c where c.program_id = ${programId} and c.expires_at = (a.payload->>'expiresAt')::timestamp) as cards
    from audit_log a
    where a.tenant_id = ${tenantId} and a.entity_id = ${programId} and a.event_type = 'loyalty_expiry_applied'
      and (a.payload->>'expiresAt')::timestamp > ${now.toISOString()}::timestamp
      and not exists (select 1 from audit_log x where x.entity_id = ${programId} and x.event_type = 'loyalty_expiry_cancelled' and x.payload->>'date' = a.payload->>'date' and x.created_at > a.created_at)
    order by a.created_at desc`)) as unknown as Array<{ date: string; under_responsibility: boolean; created_at: string; cards: number }>
  return rows.map((r) => ({ date: r.date, underResponsibility: r.under_responsibility, appliedAt: r.created_at, cards: r.cards }))
}

/** Whether a rule change makes balances expire sooner than before (needs the legal warning in the panel). */
export function expiryRuleTightened(before: number | null, after: number | null): boolean {
  if (after === null) return false
  return before === null || after < before
}

