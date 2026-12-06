/**
 * Loyalty in the point of sale (.kiro/specs/loyalty-pos.md).
 *  - POST /api/admin/pos/loyalty/scan   loyalty.scan — read a card for the cart: returns what the cashier sees and a
 *    signed scan receipt. Does NOT change the card: the stamp is given when the sale is saved.
 * Primary path is the card's QR (`code`); the phone lookup (`cardId` + via 'phone', from /loyalty/cards/by-phone) is
 * the fallback for a customer without their phone and can never redeem.
 */
import type { FastifyInstance } from 'fastify'
import { db, loyaltyCards, loyaltyTransactions } from '@storehub/db'
import { and, eq, gte, isNotNull } from 'drizzle-orm'
import { posLoyaltyScanSchema, normalizeMemberCode } from '@storehub/schemas'
import { authenticate } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'
import { signScanReceipt } from '../lib/loyalty/pos-logic.js'
import { countScansOnBusinessDay, canEarnToday } from '../lib/loyalty/scan-logic.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function posLoyaltyRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  app.post('/api/admin/pos/loyalty/scan', { preHandler: requirePermission('loyalty.scan') }, async (request, reply) => {
    if ((request.tenant.config as any)?.modules?.loyalty !== true) return reply.code(404).send({ error: 'Lealtad no está activa en esta tienda' })
    const parsed = posLoyaltyScanSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Código de tarjeta inválido' })
    const tenantId = request.tenant.id
    const body = parsed.data

    let via: 'qr' | 'phone' = 'qr'
    let canRedeem = false
    let where
    if ('code' in body) {
      const code = normalizeMemberCode(body.code)
      canRedeem = !!code // the member code (current passes); old passes carry the card UUID and cannot redeem
      where = code ? eq(loyaltyCards.memberCode, code) : UUID_RE.test(body.code) ? eq(loyaltyCards.id, body.code) : null
    } else {
      via = 'phone'
      where = eq(loyaltyCards.id, body.cardId)
    }
    if (!where) return reply.code(400).send({ error: 'Código de tarjeta inválido' })

    const card = await db.query.loyaltyCards.findFirst({ where: and(where, eq(loyaltyCards.tenantId, tenantId)) })
    if (!card) return reply.code(404).send({ error: 'Tarjeta no encontrada' })
    if (card.status === 'voided') return reply.code(409).send({ error: 'Tarjeta anulada. Pide al cliente que se registre de nuevo.' })
    if (card.status !== 'active') return reply.code(409).send({ error: 'Tarjeta bloqueada' })
    const program = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId) })
    if (!program?.active) return reply.code(409).send({ error: 'Programa inactivo' })

    // Only informative ("ya tiene su sello de hoy"): the sale decides when it is saved.
    const recent = await db.select({ createdAt: loyaltyTransactions.createdAt }).from(loyaltyTransactions).where(and(
      eq(loyaltyTransactions.cardId, card.id), eq(loyaltyTransactions.type, 'earn'), isNotNull(loyaltyTransactions.performedBy),
      gte(loyaltyTransactions.createdAt, new Date(Date.now() - 48 * 3600_000)),
    ))
    const now = Date.now()
    const threshold = program.rewardThreshold && program.rewardThreshold > 0 ? program.rewardThreshold : null
    return {
      token: signScanReceipt({ t: tenantId, c: card.id, v: via, r: via === 'qr' && canRedeem, s: now }),
      scannedAt: new Date(now).toISOString(),
      via,
      card: { id: card.id, customerName: card.customerName, points: card.points, programName: program.name },
      reward: { description: program.rewardDescription?.trim() || null, threshold, available: threshold ? Math.floor(card.points / threshold) : 0 },
      stampedToday: !canEarnToday(countScansOnBusinessDay(recent.map((r) => r.createdAt), new Date(now)), program.maxScansPerDay),
    }
  })
}
