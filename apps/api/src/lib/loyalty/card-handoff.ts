/**
 * "Entregar tarjeta": staff (admin/manager, `loyalty.manage`) shows a QR at the counter that opens the
 * same single-use page as the recovery email. For customers who struggle with the self-service flow
 * (scan, enroll, open the email, come back). Pure rules here; routes in routes/loyalty-admin.ts.
 */
import { cardDeliveryProblem } from '@storehub/schemas'

export const HANDOFF_TTL_MS = 10 * 60 * 1000

export type HandoffStatus = 'pending' | 'used' | 'expired'

/** State of a counter link, for the panel to know when the customer already got the card. */
export function handoffStatus(t: { usedAt: Date | null; expiresAt: Date }, now: Date = new Date()): HandoffStatus {
  if (t.usedAt) return 'used'
  return t.expiresAt.getTime() <= now.getTime() ? 'expired' : 'pending'
}

/** Whether a card can be handed over; returns the Spanish message for the staff otherwise. */
/** Why this card cannot be delivered (same rule as the panel: cardDeliveryProblem in @storehub/schemas), or null. */
export function handoffBlockedReason(card: { status: string; usesLeft?: number | null; expiresAt?: Date | string | null }, cardType?: string | null): string | null {
  return cardDeliveryProblem(card, cardType, { timeZone: process.env.BUSINESS_TIMEZONE })?.staff ?? null
}
