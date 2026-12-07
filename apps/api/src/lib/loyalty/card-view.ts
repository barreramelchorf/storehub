/** Card fields the scanner shows. Never the pass auth token or serial (credentials of the Apple web service). */
import type { loyaltyCards } from '@storehub/db'

export function scanCardView(card: typeof loyaltyCards.$inferSelect) {
  return {
    id: card.id, programId: card.programId, customerName: card.customerName, points: card.points,
    totalVisits: card.totalVisits, status: card.status, lastScanAt: card.lastScanAt,
    // Money cards (gift): the balance in cents. 0 for stamps cards.
    balanceCents: card.balanceCents,
    // Coupon cards: uses left and expiry (null for other types).
    usesLeft: card.usesLeft, expiresAt: card.expiresAt,
  }
}
