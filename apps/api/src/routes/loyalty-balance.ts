/**
 * Money operations of gift cards (.kiro/specs/loyalty-card-types.md). Tenant-scoped, JWT + permissions.
 *  - POST /api/admin/loyalty/operate                  loyalty.scan    spend the balance (only with the QR's member code)
 *  - POST /api/admin/loyalty/gift-cards               loyalty.manage  sell a gift card (creates the card with its balance)
 *  - POST /api/admin/loyalty/cards/:id/topup          loyalty.manage  reload
 *  - POST /api/admin/loyalty/cards/:id/balance-adjust loyalty.manage  manual correction (never leaves a negative balance)
 *  - POST /api/admin/loyalty/movements/:id/reverse    loyalty.manage  undo one load or spend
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
  normalizeMemberCode, normalizeMxPhone, parseMoneyToCents, parseSignedMoneyToCents, amountProblem, giftConfigOf, cardTypeOf, formatMoney, MAX_MONEY_BALANCE_CENTS,
} from '@storehub/schemas'
import { authenticate } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'
import { loadBalance, spendBalance, adjustBalance, reverseMovement, type MoneyFailure } from '../lib/loyalty/movements.js'
import { scanCardView } from '../lib/loyalty/card-view.js'
import { generateMemberCode } from '../lib/loyalty/card-visuals.js'
import { pushDispatcher } from '../lib/loyalty/push-dispatcher.js'
import { OPERATE_LIMIT } from '../lib/rate-limits.js'

type Out = { status: number; body: Record<string, unknown>; cardId?: string; amountCents?: number; kind?: 'earned' | 'redeemed' | 'none' }

const isPgCode = (e: any, code: string) => e?.code === code || e?.cause?.code === code

const FAILURES: Record<MoneyFailure, string> = {
  insufficient: 'El saldo no alcanza para esta operación.',
  over_max: `El saldo de una tarjeta no puede pasar de ${formatMoney(MAX_MONEY_BALANCE_CENTS)}.`,
  invalid: 'Monto inválido.',
  already_reversed: 'Este movimiento ya se revirtió.',
  not_reversible: 'Este tipo de movimiento no se puede revertir.',
  wrong_card: 'El movimiento no es de esta tarjeta.',
}

/** The gift program of a card, only when the card is usable for money operations; otherwise the Spanish refusal. */
async function giftProgramFor(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], card: typeof loyaltyCards.$inferSelect, o: { allowInactiveProgram?: boolean } = {}) {
  if (card.status === 'voided') return { error: 'Tarjeta anulada' }
  if (card.status !== 'active') return { error: 'Tarjeta bloqueada' }
  const program = await tx.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId) })
  if (!program || cardTypeOf(program.cardType) !== 'gift') return { error: 'Esta tarjeta no maneja saldo' }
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
  const sameOperation = (prev: typeof loyaltyTransactions.$inferSelect, o: { cardId?: string; type: string; amountCents: number }) =>
    prev.type === o.type && Math.abs(prev.amountCents ?? 0) === o.amountCents && (!o.cardId || prev.cardId === o.cardId)

  // ─── Spend the balance (cashier, QR only) ────────────────────────────────
  app.post('/api/admin/loyalty/operate', { preHandler: requirePermission('loyalty.scan'), config: { rateLimit: OPERATE_LIMIT } }, async (request, reply) => {
    const parsed = loyaltyOperateSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const tenantId = request.tenant.id
    const code = normalizeMemberCode(parsed.data.code)!
    const { requestId } = parsed.data
    const cents = parseMoneyToCents(parsed.data.amount)
    if (cents === null || cents <= 0) return reply.code(400).send({ error: amountProblem(cents, 0) ?? 'Monto inválido' })

    const replay = async () => {
      const prev = await earlier(tenantId, requestId)
      if (!prev) return null
      if (!sameOperation(prev, { type: 'spend', amountCents: cents })) return { status: 409, body: { error: 'Esta operación ya se registró con otro monto. Vuelve a escanear la tarjeta.' } }
      const body = await replayBody(tenantId, prev)
      return body ? { status: 200, body } : null
    }
    const first = await replay()
    if (first) return reply.code(first.status).send(first.body)

    let out: Out
    try {
      out = await db.transaction(async (tx) => {
        const [card] = await tx.select().from(loyaltyCards)
          .where(and(eq(loyaltyCards.memberCode, code), eq(loyaltyCards.tenantId, tenantId))).for('update')
        if (!card) return { status: 404, body: { error: 'Tarjeta no encontrada' } }
        const g = await giftProgramFor(tx, card)
        if (!g.program) return { status: 409, body: { error: g.error } }
        const problem = amountProblem(cents, giftConfigOf(g.program.typeConfig).maxOperationCents)
        if (problem) return { status: 400, body: { error: problem } }
        const done = await spendBalance(tx, card, { amountCents: cents, userId: request.user.id, requestId, note: 'Pago con saldo' })
        if (!done.ok) {
          return { status: 409, body: { error: done.reason === 'insufficient' ? `El saldo (${formatMoney(card.balanceCents)}) no alcanza para ${formatMoney(cents)}.` : FAILURES[done.reason], card: scanCardView(card) } }
        }
        return {
          status: 200, cardId: card.id, amountCents: cents, kind: 'redeemed' as const,
          body: { card: scanCardView(done.updated), operation: { type: 'spend', amountCents: -cents, balanceAfterCents: done.updated.balanceCents }, replay: false },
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
    if (out.cardId) pushDispatcher.updateCard(out.cardId, undefined, { redeemed: true, amountCents: out.amountCents })
    return reply.code(out.status).send(out.body)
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
          const done = await loadBalance(tx, card, { amountCents: cents!, userId: request.user.id, requestId, note: 'Venta de tarjeta de regalo' })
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
    try {
      out = await db.transaction(async (tx) => {
        const [card] = await tx.select().from(loyaltyCards).where(and(eq(loyaltyCards.id, id), eq(loyaltyCards.tenantId, tenantId))).for('update')
        if (!card) return { status: 404, body: { error: 'Tarjeta no encontrada' } }
        const g = await giftProgramFor(tx, card)
        if (!g.program) return { status: 409, body: { error: g.error } }
        const cfg = giftConfigOf(g.program.typeConfig)
        if (!cfg.allowTopUp) return { status: 409, body: { error: 'Este programa no permite recargar las tarjetas.' } }
        const problem = amountProblem(cents, cfg.maxOperationCents)
        if (problem) return { status: 400, body: { error: problem } }
        const done = await loadBalance(tx, card, { amountCents: cents, userId: request.user.id, requestId, note: 'Recarga' })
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
    if (out.cardId) pushDispatcher.updateCard(out.cardId, undefined, { earned: true, amountCents: out.amountCents })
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

    const out: Out = await db.transaction(async (tx) => {
      const [card] = await tx.select().from(loyaltyCards).where(and(eq(loyaltyCards.id, id), eq(loyaltyCards.tenantId, request.tenant.id))).for('update')
      if (!card) return { status: 404, body: { error: 'Tarjeta no encontrada' } }
      const g = await giftProgramFor(tx, card, { allowInactiveProgram: true })
      if (!g.program) return { status: 409, body: { error: g.error } }
      const done = await adjustBalance(tx, card, { deltaCents: delta, userId: request.user.id, note: parsed.data.note })
      if (!done.ok) return { status: 409, body: { error: done.reason === 'insufficient' ? `El saldo (${formatMoney(card.balanceCents)}) no alcanza para quitar ${formatMoney(-delta)}.` : FAILURES[done.reason] } }
      return { status: 200, cardId: card.id, body: { card: scanCardView(done.updated) } }
    })
    if (out.cardId) pushDispatcher.updateCard(out.cardId)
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
    try {
      out = await db.transaction(async (tx) => {
        const [card] = await tx.select().from(loyaltyCards).where(and(eq(loyaltyCards.id, original.cardId), eq(loyaltyCards.tenantId, tenantId))).for('update')
        if (!card) return { status: 404, body: { error: 'Tarjeta no encontrada' } }
        if (card.status === 'voided') return { status: 409, body: { error: 'La tarjeta está anulada; ya no se puede corregir.' } }
        const done = await reverseMovement(tx, card, original, { userId: request.user.id, note: parsed.data.note })
        if (!done.ok) return { status: 409, body: { error: FAILURES[done.reason] } }
        return { status: 200, cardId: card.id, body: { card: scanCardView(done.updated), shortfallCents: done.shortfallCents } }
      })
    } catch (e) {
      if (isPgCode(e, '23505')) return reply.code(409).send({ error: FAILURES.already_reversed })
      throw e
    }
    if (out.cardId) pushDispatcher.updateCard(out.cardId)
    return reply.code(out.status).send(out.body)
  })
}
