/**
 * POST /api/wallet/google/callback — Google Wallet tells us a customer saved ("save") or deleted ("del") a card.
 * Registered on each class (callbackOptions.url). No tenant scope: the card comes from the signed object id.
 *
 * Best-effort on Google's side (late, duplicated or lost deliveries), so this only feeds what the panel shows
 * ("Instalada en Android"). Who receives notices never depends on it (see lib/loyalty/install-state.ts); the daily
 * reconcile job corrects anything a lost or out-of-order callback left wrong. Duplicates are harmless (same update).
 */
import type { FastifyInstance } from 'fastify'
import { db, loyaltyCards } from '@storehub/db'
import { eq, sql } from 'drizzle-orm'
import { getGoogleConfig } from '../lib/loyalty/config.js'
import { verifyGoogleCallback, googleRootKeys } from '../lib/loyalty/google-callback.js'
import { cardIdFromObjectId } from '../lib/loyalty/google-pass.js'

export async function loyaltyGoogleCallbackRoutes(app: FastifyInstance) {
  app.post('/api/wallet/google/callback', async (request, reply) => {
    const cfg = getGoogleConfig()
    if (!cfg) return reply.code(404).send({ error: 'Google Wallet no configurado' })
    const result = verifyGoogleCallback(request.body, cfg.issuerId, await googleRootKeys())
    if (!result.ok) {
      request.log.warn({ reason: result.reason }, 'google wallet callback rechazado')
      return reply.code(400).send({ error: 'Firma inválida' })
    }
    const { event } = result
    const cardId = cardIdFromObjectId(event.objectId, cfg.issuerId)
    if (!cardId) return reply.send({ ok: true }) // not one of our cards: acknowledge so Google stops retrying
    const now = new Date()
    const set = event.eventType === 'save'
      ? { googleHasUsers: true, googleCheckedAt: now, googleLinkOpenedAt: sql`coalesce(${loyaltyCards.googleLinkOpenedAt}, now())` }
      : { googleHasUsers: false, googleCheckedAt: now }
    await db.update(loyaltyCards).set(set as any).where(eq(loyaltyCards.id, cardId))
    request.log.info({ cardId, eventType: event.eventType }, 'google wallet callback')
    return reply.send({ ok: true })
  })
}
