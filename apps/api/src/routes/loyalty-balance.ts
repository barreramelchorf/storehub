/**
 * Money operations of gift cards (.kiro/specs/loyalty-card-types.md). Tenant-scoped, JWT + permissions.
 *  - POST /api/admin/loyalty/operate                  loyalty.scan    gift: spend the balance; cashback: register a purchase;
 *                                                                     coupon: use the coupon; discount: register a use
 *  - POST /api/admin/loyalty/discount-cards           loyalty.manage  hand out a discount card from the panel
 *                                                                     (only with the QR's member code)
 *  - POST /api/admin/loyalty/gift-cards               loyalty.manage  sell a gift card (creates the card with its balance)
 *  - POST /api/admin/loyalty/cards/:id/topup          loyalty.manage  reload
 *  - POST /api/admin/loyalty/cards/:id/balance-adjust loyalty.manage  manual correction (never leaves a negative balance)
 *  - POST /api/admin/loyalty/movements/:id/reverse    loyalty.manage  undo one load, cashback, spend or coupon use
 *  - GET|POST /api/admin/loyalty/programs/:id/expiry  loyalty.manage  balance expiry on cards already issued (part 5):
 *    GET ?date=&under= preview; GET list; POST apply { date, underResponsibility, confirmWord }; POST .../cancel { date }
 *
 * Every operation: one transaction with the card row locked (two cashiers at once are serialized), the movement and
 * the audit entry written by lib/loyalty/movements.ts, and an idempotency key (`requestId`, unique index) so a retry or
 * a double tap returns the first result instead of moving money twice. The pass is updated after the commit.
 */
import type { FastifyInstance } from 'fastify'
import crypto from 'node:crypto'
import { db, loyaltyCards, loyaltyTransactions } from '@storehub/db'
import { and, eq } from 'drizzle-orm'
import {
  loyaltyOperateSchema, loyaltyGiftIssueSchema, loyaltyTopUpSchema, loyaltyReverseSchema, loyaltyBalanceAdjustSchema,
  normalizeMemberCode, normalizeMxPhone, parseMoneyToCents, parseSignedMoneyToCents, amountProblem, giftConfigOf, cashbackConfigOf, cashbackOutcome, maxOperationOf,
  cardTypeOf, formatMoney, formatPercentBp, MAX_MONEY_BALANCE_CENTS, couponConfigOf, formatShortDate, discountConfigOf, discountText, validityExpiry,
  loyaltyDiscountIssueSchema, balanceExpiryMonthsOf, balanceExpiryAt, type CardType,
  loyaltyAddonsOf, programTakesNew, cardTypeAllowed, CARD_TYPES_ADDON_REMOVED, CASHBACK_SPEND_ONLY,
  storeProductsOf, LOYALTY_NOT_CONTRACTED, LOYALTY_NOT_CONTRACTED_CODE,
} from '@storehub/schemas'
import { authenticate } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'
import { loadBalance, spendBalance, adjustBalance, reverseMovement, redeemCoupon, reverseCouponUse, useDiscount, expireIfDue, type MoneyFailure, type CouponFailure } from '../lib/loyalty/movements.js'
import { scanCardView } from '../lib/loyalty/card-view.js'
import { generateMemberCode } from '../lib/loyalty/card-visuals.js'
import { pushDispatcher } from '../lib/loyalty/push-dispatcher.js'
import { OPERATE_LIMIT } from '../lib/rate-limits.js'
import { guardCardCode } from '../lib/loyalty/code-guard.js'
import { previewExpiry, applyExpiry, cancelExpiry, previewCancelExpiry, listAppliedExpiries } from '../lib/loyalty/balance-expiry.js'

// The operation zeroed an expired balance (expireIfDue) and committed it, even if it then refused: the pass is re-issued
// so the phone shows $0 (expiredId, set inside the transaction).
type Out = { status: number; body: Record<string, unknown>; cardId?: string; amountCents?: number; kind?: 'earned' | 'redeemed' | 'none'; duplicate?: boolean }

/** The store has Loyalty on right now (`request.tenant` is read fresh on every request). */
const loyaltyOn = (request: { tenant: { config: unknown } }) => storeProductsOf(request.tenant.config).loyalty

const isPgCode = (e: any, code: string) => e?.code === code || e?.cause?.code === code

const TZ = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'

/** Thrown inside a savepoint to undo its writes and answer with this Spanish message (no partial money operation). */
class Refused extends Error {}

/**
 * Balance expiry after money comes in (P1: a load renews the whole card). With a rule: N months from now. Without one:
 * keep the card's date (e.g. one applied to cards already issued), except a date already past, which is removed (the
 * old balance already expired; the new money follows the current rule: it does not expire).
 * Returns a Date (new expiry), null (remove it) or undefined (keep it), as loadBalance expects.
 */
function renewalFor(program: { cardType: string; typeConfig: unknown }, now: Date, card?: { expiresAt: Date | null }): Date | null | undefined {
  const months = balanceExpiryMonthsOf(program.cardType, program.typeConfig)
  if (months) return balanceExpiryAt(months, now, TZ)
  return card?.expiresAt && card.expiresAt.getTime() < now.getTime() ? null : undefined
}

/** "El saldo de esta tarjeta venció el 31 dic 2026." */
const expiredMessage = (card: { expiresAt: Date | null }) =>
  `El saldo de esta tarjeta venció${card.expiresAt ? ` el ${formatShortDate(card.expiresAt, TZ)}` : ''}.`

const FAILURES: Record<MoneyFailure | CouponFailure, string> = {
  used: 'Este cupón ya se usó.',
  expired: 'Este cupón ya venció.',
  insufficient: 'El saldo no alcanza para esta operación.',
  over_max: `El saldo de una tarjeta no puede pasar de ${formatMoney(MAX_MONEY_BALANCE_CENTS)}.`,
  invalid: 'Monto inválido.',
  already_reversed: 'Este movimiento ya se revirtió.',
  not_reversible: 'Este tipo de movimiento no se puede revertir.',
  wrong_card: 'El movimiento no es de esta tarjeta.',
}

/**
 * The program of a card, only when the card is usable for money operations of the given types; otherwise the Spanish
 * refusal. (`types` says which kinds of card the operation is for: a reload is for gift cards, a purchase for cashback.)
 */
async function moneyProgramFor(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], card: typeof loyaltyCards.$inferSelect, types: CardType[], o: { allowInactiveProgram?: boolean } = {}) {
  if (card.status === 'voided') return { error: 'Tarjeta anulada' }
  if (card.status !== 'active') return { error: 'Tarjeta bloqueada' }
  const program = await tx.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId) })
  if (!program || !types.includes(cardTypeOf(program.cardType))) return { error: 'Esta operación no aplica a este tipo de tarjeta' }
  if (!program.active && !o.allowInactiveProgram) return { error: 'Programa inactivo' }
  return { program }
}

export async function loyaltyBalanceRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  // Result of an earlier operation with the same requestId (tenant-scoped), or null.
  const earlier = async (tenantId: string, requestId: string) => {
    const [prev] = await db.select().from(loyaltyTransactions)
      .where(and(eq(loyaltyTransactions.requestId, requestId), eq(loyaltyTransactions.tenantId, tenantId)))
    return prev ?? null
  }
  const replayBody = async (tenantId: string, prev: typeof loyaltyTransactions.$inferSelect) => {
    const card = await db.query.loyaltyCards.findFirst({ where: (c, { eq, and }) => and(eq(c.id, prev.cardId), eq(c.tenantId, tenantId)) })
    if (!card) return null
    return { card: scanCardView(card), operation: { type: prev.type, amountCents: prev.amountCents, balanceAfterCents: prev.balanceAfterCents }, replay: true }
  }
  // With the card locked: has this requestId already been used? Checked BEFORE the balance rules, so a concurrent
  // retry of an operation that just committed answers with the first result instead of failing on the new balance.
  const usedInTx = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0], tenantId: string, requestId: string) => {
    const [row] = await tx.select({ id: loyaltyTransactions.id }).from(loyaltyTransactions)
      .where(and(eq(loyaltyTransactions.requestId, requestId), eq(loyaltyTransactions.tenantId, tenantId))).limit(1)
    return !!row
  }
  // A requestId already used on ANOTHER card of the store: never answer with that card's data (or move anything).
  const otherCard = async (tenantId: string, prev: typeof loyaltyTransactions.$inferSelect, code: string) => {
    const card = await db.query.loyaltyCards.findFirst({ where: (c, { eq, and }) => and(eq(c.id, prev.cardId), eq(c.tenantId, tenantId)), columns: { memberCode: true } })
    return !card || card.memberCode !== code
  }
  const OTHER_CARD = { status: 409, body: { error: 'Esta operación ya se registró en otra tarjeta. Vuelve a escanear la tarjeta.' } }
  const sameOperation = (prev: typeof loyaltyTransactions.$inferSelect, o: { cardId?: string; type: string; amountCents: number }) =>
    prev.type === o.type && Math.abs(prev.amountCents ?? 0) === o.amountCents && (!o.cardId || prev.cardId === o.cardId)

  // ─── Gift: spend the balance. Cashback: register a purchase (cashier, QR only) ────────────
  // Cashback purchase = the purchase total, optionally part of it paid with the balance. The cashback is earned on what is
  // NOT paid with balance (so balance cannot earn cashback on itself) and only when that part reaches the program's minimum.
  // One operation, up to two movements: the spend (carries the requestId) and the cashback (points to it).
  app.post('/api/admin/loyalty/operate', { preHandler: requirePermission('loyalty.scan'), config: { rateLimit: OPERATE_LIMIT } }, async (request, reply) => {
    const parsed = loyaltyOperateSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const tenantId = request.tenant.id
    const code = normalizeMemberCode(parsed.data.code)!
    const { requestId, op } = parsed.data
    // D13: codes that do not exist, per cashier (lib/loyalty/code-guard.ts).
    const stop = await guardCardCode(request, code)
    if (stop) {
      if (stop.retryAfterSec) reply.header('Retry-After', String(stop.retryAfterSec))
      return reply.code(stop.status).send(stop.body)
    }
    if (op === 'coupon') return useCoupon(request, reply, tenantId, code, requestId)
    // D-1 (MO-2): with Loyalty off `operate` only spends what the customer already has. A discount card is not a balance: each
    // use is a new benefit, so it stays closed (as does a cashback purchase that would earn, below).
    if (op === 'discount') {
      if (!loyaltyOn(request)) return reply.code(403).send({ error: LOYALTY_NOT_CONTRACTED, code: LOYALTY_NOT_CONTRACTED_CODE })
      return useDiscountCard(request, reply, tenantId, code, requestId, parsed.data.amount)
    }
    const cents = parseMoneyToCents(parsed.data.amount)
    if (cents === null || cents <= 0) return reply.code(400).send({ error: amountProblem(cents, 0) ?? 'Monto inválido' })
    const useCents = parsed.data.useBalance === undefined || parsed.data.useBalance === '' ? 0 : parseMoneyToCents(parsed.data.useBalance)
    if (useCents === null) return reply.code(400).send({ error: 'Escribe un monto válido para el saldo que se usa (hasta 2 decimales)' })
    if (op === 'spend' && useCents !== 0) return reply.code(400).send({ error: 'Datos inválidos' })
    if (op === 'purchase' && useCents > cents) return reply.code(400).send({ error: 'El saldo que se usa no puede ser mayor que el total de la compra.' })

    const replay = async () => {
      const prev = await earlier(tenantId, requestId)
      if (!prev) return null
      if (await otherCard(tenantId, prev, code)) return OTHER_CARD
      const sameSpend = op === 'spend' && sameOperation(prev, { type: 'spend', amountCents: cents })
      // A purchase is stored as its first movement: the spend when balance was used, otherwise the cashback.
      const samePurchase = op === 'purchase' && prev.purchaseCents === cents
        && (useCents > 0 ? prev.type === 'spend' && -(prev.amountCents ?? 0) === useCents : prev.type === 'cashback')
      if (!sameSpend && !samePurchase) return { status: 409, body: { error: 'Esta operación ya se registró con otros montos. Vuelve a escanear la tarjeta.' } }
      const body = await replayBody(tenantId, prev)
      if (!body) return null
      if (op === 'purchase') {
        const [child] = prev.type === 'spend' ? await db.select().from(loyaltyTransactions).where(eq(loyaltyTransactions.parentTxId, prev.id)).limit(1) : [prev]
        ;(body as Record<string, unknown>).operation = {
          type: 'purchase', purchaseCents: cents, usedCents: useCents, earnedCents: child?.type === 'cashback' ? child.amountCents ?? 0 : 0,
          balanceAfterCents: child?.balanceAfterCents ?? prev.balanceAfterCents,
        }
      }
      return { status: 200, body }
    }
    const first = await replay()
    if (first) return reply.code(first.status).send(first.body)

    let out: Out
    let expiredId: string | undefined
    try {
      out = await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(loyaltyCards)
          .where(and(eq(loyaltyCards.memberCode, code), eq(loyaltyCards.tenantId, tenantId))).for('update')
        if (!locked) return { status: 404, body: { error: 'Tarjeta no encontrada' } }
        if (await usedInTx(tx, tenantId, requestId)) return { status: 0, body: {}, duplicate: true }
        // D11: a deactivated gift / cashback program still lets customers spend the balance they have; it only stops
        // new money (sales, reloads, enrollments and new cashback, below).
        const g = await moneyProgramFor(tx, locked, [op === 'spend' ? 'gift' : 'cashback'], { allowInactiveProgram: true })
        if (!g.program) return { status: 409, body: { error: g.error } }
        const maxOp = maxOperationOf(g.program.cardType, g.program.typeConfig)
        const problem = amountProblem(cents, maxOp)
        if (problem) return { status: 400, body: { error: problem } }
        // An expired balance is zeroed first (and stays zeroed even if the operation is refused below).
        const now = new Date()
        const { card, expiredCents } = await expireIfDue(tx, locked, now, { triggeredBy: request.user.id })
        if (expiredCents > 0) expiredId = card.id
        const balanceExpired = !!card.expiresAt && card.expiresAt.getTime() < now.getTime()

        if (op === 'spend') {
          if (balanceExpired) return { status: 409, body: { error: `${expiredMessage(card)} Ya no se puede usar.`, card: scanCardView(card) } }
          const done = await spendBalance(tx, card, { amountCents: cents, userId: request.user.id, requestId, note: 'Pago con saldo' })
          if (!done.ok) {
            return { status: 409, body: { error: done.reason === 'insufficient' ? `El saldo (${formatMoney(card.balanceCents)}) no alcanza para ${formatMoney(cents)}.` : FAILURES[done.reason], card: scanCardView(card) } }
          }
          return {
            status: 200, cardId: card.id, amountCents: cents, kind: 'redeemed' as const,
            body: { card: scanCardView(done.updated), operation: { type: 'spend', amountCents: -cents, balanceAfterCents: done.updated.balanceCents }, replay: false },
          }
        }

        // Purchase (cashback card).
        const cfg = cashbackConfigOf(g.program.typeConfig)
        if (useCents > 0 && balanceExpired) return { status: 409, body: { error: `${expiredMessage(card)} Registra la compra sin usar saldo.`, card: scanCardView(card) } }
        if (useCents > card.balanceCents) {
          return { status: 409, body: { error: `El saldo (${formatMoney(card.balanceCents)}) no alcanza para usar ${formatMoney(useCents)}.`, card: scanCardView(card) } }
        }
        const computed = cashbackOutcome(cfg, cents, useCents)
        // D11 (deactivated) and D14 (types add-on removed): no new cashback; the balance can still be used.
        // MO-2: with Loyalty off nothing is earned either (loyaltyAddonsOf already answers "no add-ons" then; the explicit check keeps
        // the rule readable and independent of it).
        const earns = loyaltyOn(request) && programTakesNew(g.program, loyaltyAddonsOf(request.tenant.config))
        const outcome = earns ? computed : { ...computed, earnedCents: 0 }
        if (!earns && useCents === 0) return { status: 409, body: { error: CASHBACK_SPEND_ONLY } }
        if (useCents === 0 && outcome.earnedCents === 0) {
          const why = cents < cfg.minPurchaseCents ? `La compra mínima para ganar cashback es ${formatMoney(cfg.minPurchaseCents)}.` : 'Esta compra es muy pequeña para generar cashback.'
          return { status: 409, body: { error: why } }
        }
        const note = `Cashback ${formatPercentBp(cfg.percentBp)}`
        // The spend and the cashback are one operation: both or neither. They run in a savepoint, so a failure of the
        // second undoes the first (an expiry done above by expireIfDue stays: that balance did expire).
        let current = card
        try {
          current = await tx.transaction(async (sp) => {
            let c = card
            let spendTxId: string | null = null
            if (useCents > 0) {
              const spent = await spendBalance(sp, c, { amountCents: useCents, userId: request.user.id, requestId, purchaseCents: cents, note: 'Pago con saldo' })
              if (!spent.ok) throw new Refused(FAILURES[spent.reason])
              c = spent.updated
              spendTxId = spent.txId
            }
            if (outcome.earnedCents > 0) {
              const earned = await loadBalance(sp, c, {
                amountCents: outcome.earnedCents, userId: request.user.id, type: 'cashback', note, purchaseCents: cents,
                requestId: spendTxId ? null : requestId, parentTxId: spendTxId, renewExpiresAt: renewalFor(g.program, now, c),
              })
              if (!earned.ok) throw new Refused(FAILURES[earned.reason])
              c = earned.updated
            }
            return c
          })
        } catch (e) {
          if (e instanceof Refused) return { status: 409, body: { error: e.message, card: scanCardView(card) } }
          throw e
        }
        return {
          status: 200, cardId: card.id,
          // One notice per operation: the cashback earned when there is one, otherwise the balance used.
          amountCents: outcome.earnedCents > 0 ? outcome.earnedCents : useCents, kind: outcome.earnedCents > 0 ? 'earned' as const : 'redeemed' as const,
          body: {
            card: scanCardView(current), replay: false,
            operation: { type: 'purchase', purchaseCents: cents, usedCents: useCents, earnedCents: outcome.earnedCents, toPayCents: outcome.toPayCents, balanceAfterCents: current.balanceCents },
          },
        }
      })
    } catch (e) {
      // The same requestId committed by a concurrent request (unique index): answer with that operation.
      if (isPgCode(e, '23505')) {
        const same = await replay()
        if (same) return reply.code(same.status).send(same.body)
      }
      throw e
    }
    if (out.duplicate) {
      const same = await replay()
      if (same) return reply.code(same.status).send(same.body)
      return reply.code(409).send({ error: 'Esta operación ya se registró. Vuelve a escanear la tarjeta.' })
    }
    if (out.cardId) pushDispatcher.updateCard(out.cardId, undefined, out.kind === 'earned' ? { earned: true, amountCents: out.amountCents } : { redeemed: true, amountCents: out.amountCents })
    else if (expiredId) pushDispatcher.updateCard(expiredId)
    return reply.code(out.status).send(out.body)
  })

  // ─── Balance expiry on cards already issued (part 5, P2) ───────────────────
  const uuidOk = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  const businessName = (request: any) => request.tenant?.name ?? ''
  app.get('/api/admin/loyalty/programs/:id/expiry', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    if (!uuidOk(id)) return reply.code(404).send({ error: 'Programa no encontrado' })
    const { date, under } = request.query as { date?: string; under?: string }
    if (date) {
      const r = await previewExpiry(request.tenant.id, id, date, under === 'true')
      return reply.code(r.status).send('body' in r ? r.body : { error: r.error })
    }
    const list = await listAppliedExpiries(request.tenant.id, id)
    if (!list) return reply.code(404).send({ error: 'Programa de saldo no encontrado' })
    return { applied: list }
  })
  app.post('/api/admin/loyalty/programs/:id/expiry', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    if (!uuidOk(id)) return reply.code(404).send({ error: 'Programa no encontrado' })
    const b = (request.body ?? {}) as { date?: unknown; underResponsibility?: unknown; confirmWord?: unknown }
    if (typeof b.date !== 'string') return reply.code(400).send({ error: 'Elige una fecha válida.' })
    const r = await applyExpiry({
      tenantId: request.tenant.id, programId: id, userId: request.user.id, ymd: b.date, underResponsibility: b.underResponsibility === true,
      confirmWord: typeof b.confirmWord === 'string' ? b.confirmWord : undefined, businessName: businessName(request),
      addons: loyaltyAddonsOf(request.tenant.config),
    })
    return reply.code(r.status).send(r.body)
  })
  // What a cancel would do (nothing changes): the panel warns when cards would be left without expiry while another date is live.
  app.get('/api/admin/loyalty/programs/:id/expiry/cancel', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    if (!uuidOk(id)) return reply.code(404).send({ error: 'Programa no encontrado' })
    const { date } = request.query as { date?: string }
    if (typeof date !== 'string') return reply.code(400).send({ error: 'Fecha inválida' })
    const r = await previewCancelExpiry(request.tenant.id, id, date)
    return reply.code(r.status).send(r.body)
  })
  app.post('/api/admin/loyalty/programs/:id/expiry/cancel', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    if (!uuidOk(id)) return reply.code(404).send({ error: 'Programa no encontrado' })
    const b = (request.body ?? {}) as { date?: unknown }
    if (typeof b.date !== 'string') return reply.code(400).send({ error: 'Fecha inválida' })
    const r = await cancelExpiry({ tenantId: request.tenant.id, programId: id, userId: request.user.id, ymd: b.date, businessName: businessName(request) })
    return reply.code(r.status).send(r.body)
  })

  // ─── Coupon: use it (cashier, QR only) ─────────────────────────────────────
  // One use per call. The lock serializes two cashiers; the requestId makes a retry answer with the first use. A second
  // scan of a single-use coupon after it was used gets "Este cupón ya se usó." (a new requestId is a new attempt).
  async function useCoupon(request: any, reply: any, tenantId: string, code: string, requestId: string) {
    const replay = async () => {
      const prev = await earlier(tenantId, requestId)
      if (!prev) return null
      if (await otherCard(tenantId, prev, code)) return OTHER_CARD
      if (prev.type !== 'coupon_use') return { status: 409, body: { error: 'Esta operación ya se registró con otros datos. Vuelve a escanear la tarjeta.' } }
      const body = await replayBody(tenantId, prev)
      return body ? { status: 200, body: { ...body, operation: { type: 'coupon', usesLeft: prev.balanceAfter } } } : null
    }
    const first = await replay()
    if (first) return reply.code(first.status).send(first.body)
    let out: Out
    try {
      out = await db.transaction(async (tx) => {
        const [card] = await tx.select().from(loyaltyCards)
          .where(and(eq(loyaltyCards.memberCode, code), eq(loyaltyCards.tenantId, tenantId))).for('update')
        if (!card) return { status: 404, body: { error: 'Tarjeta no encontrada' } }
        if (await usedInTx(tx, tenantId, requestId)) return { status: 0, body: {}, duplicate: true }
        const g = await moneyProgramFor(tx, card, ['coupon'])
        if (!g.program) return { status: 409, body: { error: g.error } }
        const cfg = couponConfigOf(g.program.typeConfig)
        const done = await redeemCoupon(tx, card, { userId: request.user.id, requestId, description: cfg.description })
        if (!done.ok) {
          const when = done.reason === 'expired' && card.expiresAt ? ` (el ${formatShortDate(card.expiresAt, TZ)})` : ''
          return { status: 409, body: { error: `${FAILURES[done.reason].replace(/\.$/, '')}${when}.`, card: scanCardView(card) } }
        }
        return { status: 200, cardId: card.id, kind: 'redeemed' as const, body: { card: scanCardView(done.updated), operation: { type: 'coupon', usesLeft: done.updated.usesLeft }, replay: false } }
      })
    } catch (e) {
      if (isPgCode(e, '23505')) {
        const same = await replay()
        if (same) return reply.code(same.status).send(same.body)
      }
      throw e
    }
    if (out.duplicate) {
      const same = await replay()
      if (same) return reply.code(same.status).send(same.body)
      return reply.code(409).send({ error: 'Esta operación ya se registró. Vuelve a escanear la tarjeta.' })
    }
    if (out.cardId) pushDispatcher.updateCard(out.cardId, undefined, { redeemed: true, ownMove: true })
    return reply.code(out.status).send(out.body)
  }

  // ─── Discount: register a use (cashier, QR only) ───────────────────────────
  // The discount itself is applied by the cashier at the till; this records it. The purchase total is optional: with it,
  // the history shows what the customer saved. No daily limit (each purchase is a use).
  async function useDiscountCard(request: any, reply: any, tenantId: string, code: string, requestId: string, amount: unknown) {
    const purchase = amount === undefined || amount === '' || amount === null ? null : parseMoneyToCents(amount)
    if (purchase !== null && purchase <= 0) return reply.code(400).send({ error: 'El monto de la compra debe ser mayor a cero' })
    if (amount !== undefined && amount !== '' && amount !== null && purchase === null) return reply.code(400).send({ error: 'Escribe un monto válido (hasta 2 decimales, por ejemplo 150.50)' })
    if (purchase !== null && purchase > MAX_MONEY_BALANCE_CENTS) return reply.code(400).send({ error: 'Monto inválido' })
    const replay = async () => {
      const prev = await earlier(tenantId, requestId)
      if (!prev) return null
      if (await otherCard(tenantId, prev, code)) return OTHER_CARD
      if (prev.type !== 'discount_use' || (prev.purchaseCents ?? null) !== purchase) return { status: 409, body: { error: 'Esta operación ya se registró con otros datos. Vuelve a escanear la tarjeta.' } }
      const body = await replayBody(tenantId, prev)
      return body ? { status: 200, body: { ...body, operation: { type: 'discount', purchaseCents: prev.purchaseCents, savingsCents: prev.amountCents } } } : null
    }
    const first = await replay()
    if (first) return reply.code(first.status).send(first.body)
    let out: Out
    try {
      out = await db.transaction(async (tx) => {
        const [card] = await tx.select().from(loyaltyCards)
          .where(and(eq(loyaltyCards.memberCode, code), eq(loyaltyCards.tenantId, tenantId))).for('update')
        if (!card) return { status: 404, body: { error: 'Tarjeta no encontrada' } }
        if (await usedInTx(tx, tenantId, requestId)) return { status: 0, body: {}, duplicate: true }
        const g = await moneyProgramFor(tx, card, ['discount'])
        if (!g.program) return { status: 409, body: { error: g.error } }
        const cfg = discountConfigOf(g.program.typeConfig)
        const done = await useDiscount(tx, card, { userId: request.user.id, requestId, percentBp: cfg.percentBp, note: discountText(cfg), purchaseCents: purchase })
        if (!done.ok) {
          const when = card.expiresAt ? ` (el ${formatShortDate(card.expiresAt, TZ)})` : ''
          return { status: 409, body: { error: `Este descuento ya venció${when}. No lo apliques.`, card: scanCardView(card) } }
        }
        return { status: 200, cardId: card.id, kind: 'redeemed' as const, body: { card: scanCardView(done.updated), operation: { type: 'discount', purchaseCents: purchase, savingsCents: done.savingsCents }, replay: false } }
      })
    } catch (e) {
      if (isPgCode(e, '23505')) {
        const same = await replay()
        if (same) return reply.code(same.status).send(same.body)
      }
      throw e
    }
    if (out.duplicate) {
      const same = await replay()
      if (same) return reply.code(same.status).send(same.body)
      return reply.code(409).send({ error: 'Esta operación ya se registró. Vuelve a escanear la tarjeta.' })
    }
    if (out.cardId) pushDispatcher.updateCard(out.cardId, undefined, { redeemed: true, ownMove: true })
    return reply.code(out.status).send(out.body)
  }

  // ─── Hand out a discount card (staff) ──────────────────────────────────────
  // For programs whose cards are given by the business (enrollment 'staff'), and also usable for public ones (a customer
  // at the counter). Same duplicate rule as the public page: one card per email and per phone in the program (voided
  // cards do not count). The "Tarjeta entregada" ledger row carries the requestId, so a double tap creates one card.
  app.post('/api/admin/loyalty/discount-cards', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const parsed = loyaltyDiscountIssueSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const tenantId = request.tenant.id
    const { programId, requestId } = parsed.data
    const email = parsed.data.customerEmail ? parsed.data.customerEmail.toLowerCase() : null
    const phone = parsed.data.customerPhone ? normalizeMxPhone(parsed.data.customerPhone) : null
    if (parsed.data.customerPhone && !phone) return reply.code(400).send({ error: 'Teléfono inválido: deben ser 10 dígitos' })
    const program = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq, and }) => and(eq(p.id, programId), eq(p.tenantId, tenantId)) })
    if (!program || cardTypeOf(program.cardType) !== 'discount') return reply.code(404).send({ error: 'Programa de descuento no encontrado' })
    if (!program.active) return reply.code(409).send({ error: 'Programa inactivo' })
    if (!cardTypeAllowed(program.cardType, loyaltyAddonsOf(request.tenant.config))) return reply.code(409).send({ error: CARD_TYPES_ADDON_REMOVED })

    const prev = await earlier(tenantId, requestId)
    if (prev) {
      const card = await db.query.loyaltyCards.findFirst({ where: (c, { eq, and }) => and(eq(c.id, prev.cardId), eq(c.tenantId, tenantId)) })
      if (!card || card.programId !== programId) return reply.code(409).send({ error: 'Esta entrega ya se registró con otros datos. Vuelve a empezar.' })
      return reply.send({ card: scanCardView(card), replay: true })
    }
    const cfg = discountConfigOf(program.typeConfig)
    const now = new Date()
    if (cfg.validity.mode === 'until' && (validityExpiry(cfg.validity, now, TZ)?.getTime() ?? 0) < now.getTime()) {
      return reply.code(409).send({ error: 'La vigencia de este programa ya terminó. Cambia la fecha en el programa para entregar más tarjetas.' })
    }
    if (email || phone) {
      const dup = await db.query.loyaltyCards.findFirst({
        where: (c, { eq, ne, and, or, sql }) => and(eq(c.programId, programId), ne(c.status, 'voided'), or(
          ...(email ? [sql`lower(${c.customerEmail}) = ${email}`] : []),
          ...(phone ? [sql`right(regexp_replace(coalesce(${c.customerPhone}, ''), '[^0-9]', '', 'g'), 10) = ${phone}`] : []),
        )),
        columns: { id: true, status: true },
      })
      if (dup) {
        // A retry of the same delivery (double tap, network retry) can land here when the first request committed between
        // the requestId check above and this lookup: answer it as a replay, not as "already has a card".
        const same = await earlier(tenantId, requestId)
        if (same?.cardId === dup.id) return reply.send({ card: scanCardView((await db.query.loyaltyCards.findFirst({ where: (c, { eq, and }) => and(eq(c.id, dup.id), eq(c.tenantId, tenantId)) }))!), replay: true })
      }
      if (dup) return reply.code(409).send({ error: dup.status === 'blocked' ? 'Este cliente está bloqueado en este programa.' : 'Ese correo o celular ya tiene una tarjeta en este programa. Búscala en Tarjetas y usa «Entregar tarjeta».', existingCardId: dup.id })
    }
    for (let attempt = 0; ; attempt++) {
      try {
        const card = await db.transaction(async (tx) => {
          const [row] = await tx.insert(loyaltyCards).values({
            tenantId, programId, customerName: parsed.data.customerName, customerEmail: email, customerPhone: phone,
            serialNumber: crypto.randomUUID(), memberCode: generateMemberCode(), authToken: crypto.randomBytes(24).toString('hex'),
            expiresAt: validityExpiry(cfg.validity, now, TZ),
          }).returning()
          await tx.insert(loyaltyTransactions).values({
            tenantId, cardId: row.id, type: 'adjust', points: 0, balanceAfter: 0, performedBy: request.user.id,
            note: 'Tarjeta de descuento entregada', requestId,
          })
          return row
        })
        return reply.code(201).send({ card: scanCardView(card), replay: false })
      } catch (e) {
        if (attempt < 4 && String((e as { message?: string })?.message).includes('loyalty_cards_member_code')) continue
        if (isPgCode(e, '23505')) {
          const again = await earlier(tenantId, requestId)
          const card = again ? await db.query.loyaltyCards.findFirst({ where: (c, { eq }) => eq(c.id, again.cardId) }) : null
          if (card) return reply.send({ card: scanCardView(card), replay: true })
        }
        throw e
      }
    }
  })

  // ─── Sell a gift card (staff) ────────────────────────────────────────────
  app.post('/api/admin/loyalty/gift-cards', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const parsed = loyaltyGiftIssueSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const tenantId = request.tenant.id
    const { programId, requestId } = parsed.data
    const cents = parseMoneyToCents(parsed.data.amount)
    const phone = parsed.data.customerPhone ? normalizeMxPhone(parsed.data.customerPhone) : null
    if (parsed.data.customerPhone && !phone) return reply.code(400).send({ error: 'Teléfono inválido: deben ser 10 dígitos' })

    const program = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq, and }) => and(eq(p.id, programId), eq(p.tenantId, tenantId)) })
    if (!program || cardTypeOf(program.cardType) !== 'gift') return reply.code(404).send({ error: 'Programa de tarjeta de regalo no encontrado' })
    if (!program.active) return reply.code(409).send({ error: 'Programa inactivo' })
    if (!cardTypeAllowed(program.cardType, loyaltyAddonsOf(request.tenant.config))) return reply.code(409).send({ error: CARD_TYPES_ADDON_REMOVED })
    const problem = amountProblem(cents, giftConfigOf(program.typeConfig).maxOperationCents)
    if (problem) return reply.code(400).send({ error: problem })

    const replay = async () => {
      const prev = await earlier(tenantId, requestId)
      if (!prev) return null
      const card = await db.query.loyaltyCards.findFirst({ where: (c, { eq, and }) => and(eq(c.id, prev.cardId), eq(c.tenantId, tenantId)) })
      if (!card || card.programId !== programId || !sameOperation(prev, { type: 'topup', amountCents: cents! })) {
        return { status: 409, body: { error: 'Esta venta ya se registró con otros datos. Vuelve a empezar.' } }
      }
      return { status: 200, body: { card: scanCardView(card), replay: true } }
    }
    const first = await replay()
    if (first) return reply.code(first.status).send(first.body)

    for (let attempt = 0; ; attempt++) {
      try {
        const out = await db.transaction(async (tx) => {
          const [card] = await tx.insert(loyaltyCards).values({
            tenantId, programId,
            customerName: parsed.data.customerName || 'Tarjeta de regalo',
            customerEmail: parsed.data.customerEmail || null,
            customerPhone: phone,
            serialNumber: crypto.randomUUID(), memberCode: generateMemberCode(), authToken: crypto.randomBytes(24).toString('hex'),
          }).returning()
          const done = await loadBalance(tx, card, { amountCents: cents!, userId: request.user.id, requestId, note: 'Venta de tarjeta de regalo', renewExpiresAt: renewalFor(program, new Date()) })
          if (!done.ok) throw new Error(FAILURES[done.reason])
          return done.updated
        })
        // The pass exists from now on: nothing to push yet (the customer installs it from the handoff link).
        return reply.code(201).send({ card: scanCardView(out), replay: false })
      } catch (e) {
        if (attempt < 4 && String((e as { message?: string })?.message).includes('loyalty_cards_member_code')) continue
        if (isPgCode(e, '23505')) {
          const same = await replay()
          if (same) return reply.code(same.status).send(same.body)
        }
        throw e
      }
    }
  })

  // ─── Reload (staff) ──────────────────────────────────────────────────────
  app.post('/api/admin/loyalty/cards/:id/topup', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(404).send({ error: 'Tarjeta no encontrada' })
    const parsed = loyaltyTopUpSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const tenantId = request.tenant.id
    const { requestId } = parsed.data
    const cents = parseMoneyToCents(parsed.data.amount)
    if (cents === null || cents <= 0) return reply.code(400).send({ error: amountProblem(cents, 0) ?? 'Monto inválido' })

    const replay = async () => {
      const prev = await earlier(tenantId, requestId)
      if (!prev) return null
      if (!sameOperation(prev, { cardId: id, type: 'topup', amountCents: cents })) return { status: 409, body: { error: 'Esta recarga ya se registró con otros datos.' } }
      const body = await replayBody(tenantId, prev)
      return body ? { status: 200, body } : null
    }
    const first = await replay()
    if (first) return reply.code(first.status).send(first.body)

    let out: Out
    let expiredId: string | undefined
    try {
      out = await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(loyaltyCards).where(and(eq(loyaltyCards.id, id), eq(loyaltyCards.tenantId, tenantId))).for('update')
        if (!locked) return { status: 404, body: { error: 'Tarjeta no encontrada' } }
        if (await usedInTx(tx, tenantId, requestId)) return { status: 0, body: {}, duplicate: true }
        // A reload of an expired card: the old balance expires first (it is not revived), then the new one starts.
        const { card, expiredCents } = await expireIfDue(tx, locked, new Date(), { triggeredBy: request.user.id })
        if (expiredCents > 0) expiredId = card.id
        const g = await moneyProgramFor(tx, card, ['gift'])
        if (!g.program) return { status: 409, body: { error: g.error } }
        if (!cardTypeAllowed(g.program.cardType, loyaltyAddonsOf(request.tenant.config))) return { status: 409, body: { error: CARD_TYPES_ADDON_REMOVED } }
        const cfg = giftConfigOf(g.program.typeConfig)
        if (!cfg.allowTopUp) return { status: 409, body: { error: 'Este programa no permite recargar las tarjetas.' } }
        const problem = amountProblem(cents, cfg.maxOperationCents)
        if (problem) return { status: 400, body: { error: problem } }
        const done = await loadBalance(tx, card, { amountCents: cents, userId: request.user.id, requestId, note: 'Recarga', renewExpiresAt: renewalFor(g.program, new Date(), card) })
        if (!done.ok) return { status: 409, body: { error: FAILURES[done.reason] } }
        return {
          status: 200, cardId: card.id, amountCents: cents,
          body: { card: scanCardView(done.updated), operation: { type: 'topup', amountCents: cents, balanceAfterCents: done.updated.balanceCents }, replay: false },
        }
      })
    } catch (e) {
      if (isPgCode(e, '23505')) {
        const same = await replay()
        if (same) return reply.code(same.status).send(same.body)
      }
      throw e
    }
    if (out.duplicate) {
      const same = await replay()
      if (same) return reply.code(same.status).send(same.body)
      return reply.code(409).send({ error: 'Esta recarga ya se registró.' })
    }
    if (out.cardId) pushDispatcher.updateCard(out.cardId, undefined, { earned: true, amountCents: out.amountCents })
    else if (expiredId) pushDispatcher.updateCard(expiredId)
    return reply.code(out.status).send(out.body)
  })

  // ─── Manual correction (staff): never leaves a negative balance, never clamps silently ───────────
  app.post('/api/admin/loyalty/cards/:id/balance-adjust', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(404).send({ error: 'Tarjeta no encontrada' })
    const parsed = loyaltyBalanceAdjustSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const delta = parseSignedMoneyToCents(parsed.data.amount)
    if (delta === null || delta === 0) return reply.code(400).send({ error: 'Escribe un monto válido distinto de cero (por ejemplo 50 o -50)' })
    // MO-2 / D-1: with Loyalty off, taking money OFF a card (a correction) stays possible; adding money does not.
    if (delta > 0 && !loyaltyOn(request)) return reply.code(403).send({ error: LOYALTY_NOT_CONTRACTED, code: LOYALTY_NOT_CONTRACTED_CODE })

    let expiredId: string | undefined
    const out: Out = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(loyaltyCards).where(and(eq(loyaltyCards.id, id), eq(loyaltyCards.tenantId, request.tenant.id))).for('update')
      if (!locked) return { status: 404, body: { error: 'Tarjeta no encontrada' } }
      const { card, expiredCents } = await expireIfDue(tx, locked, new Date(), { triggeredBy: request.user.id })
      if (expiredCents > 0) expiredId = card.id
      const g = await moneyProgramFor(tx, card, ['gift', 'cashback'], { allowInactiveProgram: true })
      if (!g.program) return { status: 409, body: { error: g.error } }
      // MO-2: without the card-types add-on no money is added to a gift or cashback card (it is what top-ups and sales already
      // refuse); taking money off is still allowed.
      if (delta > 0 && !cardTypeAllowed(g.program.cardType, loyaltyAddonsOf(request.tenant.config))) return { status: 409, body: { error: CARD_TYPES_ADDON_REMOVED } }
      // D12: no positive correction on a card whose date passed (it would hand out money that already expired). Gift
      // cards get money back with a reload (which renews the date); cashback cards with their next purchase.
      if (delta > 0 && card.expiresAt && card.expiresAt.getTime() < Date.now()) {
        const date = formatShortDate(card.expiresAt, TZ)
        return { status: 409, body: { error: cardTypeOf(g.program.cardType) === 'gift'
          ? `Esta tarjeta venció el ${date}. Para darle saldo usa Recargar.`
          : `Esta tarjeta venció el ${date}. El saldo vuelve con su siguiente compra.` } }
      }
      const done = await adjustBalance(tx, card, { deltaCents: delta, userId: request.user.id, note: parsed.data.note })
      if (!done.ok) return { status: 409, body: { error: done.reason === 'insufficient' ? `El saldo (${formatMoney(card.balanceCents)}) no alcanza para quitar ${formatMoney(-delta)}.` : FAILURES[done.reason] } }
      return { status: 200, cardId: card.id, body: { card: scanCardView(done.updated) } }
    })
    if (out.cardId) pushDispatcher.updateCard(out.cardId)
    else if (expiredId) pushDispatcher.updateCard(expiredId)
    return reply.code(out.status).send(out.body)
  })

  // ─── Undo one load or spend ──────────────────────────────────────────────
  app.post('/api/admin/loyalty/movements/:id/reverse', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(404).send({ error: 'Movimiento no encontrado' })
    const parsed = loyaltyReverseSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const tenantId = request.tenant.id
    const original = await db.query.loyaltyTransactions.findFirst({ where: (t, { eq, and }) => and(eq(t.id, id), eq(t.tenantId, tenantId)) })
    if (!original) return reply.code(404).send({ error: 'Movimiento no encontrado' })

    let out: Out
    let expiredId: string | undefined
    try {
      out = await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(loyaltyCards).where(and(eq(loyaltyCards.id, original.cardId), eq(loyaltyCards.tenantId, tenantId))).for('update')
        if (!locked) return { status: 404, body: { error: 'Tarjeta no encontrada' } }
        // A reversal never revives an expired balance: the old one is zeroed first, and no money movement is reversed
        // once the date has passed (the customer's money already expired).
        const now = new Date()
        const { card, expiredCents } = await expireIfDue(tx, locked, now, { triggeredBy: request.user.id })
        if (expiredCents > 0) expiredId = card.id
        if (original.type !== 'coupon_use' && card.expiresAt && card.expiresAt.getTime() < now.getTime()) {
          return { status: 409, body: { error: `${expiredMessage(card)} Ya no se puede revertir este movimiento.` } }
        }
        if (card.status === 'voided') return { status: 409, body: { error: 'La tarjeta está anulada; ya no se puede corregir.' } }
        if (original.type === 'coupon_use') {
          const back = await reverseCouponUse(tx, card, original, { userId: request.user.id, note: parsed.data.note })
          if (!back.ok) return { status: 409, body: { error: back.reason === 'expired' ? 'El cupón ya venció; no se puede devolver el uso.' : FAILURES[back.reason] } }
          return { status: 200, cardId: card.id, body: { card: scanCardView(back.updated), shortfallCents: 0 } }
        }
        const done = await reverseMovement(tx, card, original, { userId: request.user.id, note: parsed.data.note })
        if (!done.ok) return { status: 409, body: { error: FAILURES[done.reason] } }
        return { status: 200, cardId: card.id, body: { card: scanCardView(done.updated), shortfallCents: done.shortfallCents } }
      })
    } catch (e) {
      if (isPgCode(e, '23505')) return reply.code(409).send({ error: FAILURES.already_reversed })
      throw e
    }
    if (out.cardId) pushDispatcher.updateCard(out.cardId)
    else if (expiredId) pushDispatcher.updateCard(expiredId)
    return reply.code(out.status).send(out.body)
  })
}
