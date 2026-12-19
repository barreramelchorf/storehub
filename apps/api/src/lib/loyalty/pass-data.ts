/**
 * Shared domain types for loyalty pass generation. Both Apple and Google pass
 * builders consume this normalized shape so the route/business layer never
 * deals with platform-specific field names.
 */

import type { CardType, NearbyPassData } from '@storehub/schemas'

export interface PassBranding {
  logoUrl?: string
  /** Background color, hex (#RRGGBB). */
  bgColor?: string
  /** Foreground (text) color, hex. */
  fgColor?: string
  /** Label color, hex. */
  labelColor?: string
  /** Stamp counter colors (program-level; defaults in @storehub/schemas). */
  stampBgColor?: string
  stampCircleColor?: string
  stampFilledColor?: string
  stampEmptyColor?: string
  stampIcon?: string
}

export interface PassData {
  /** Card id (internal; QR payload of passes issued before member codes). */
  cardId: string
  /** Short member code: the QR payload (and the text under the QR on Android). */
  memberCode: string
  /** Serial number (stable identifier for the pass across updates). */
  serialNumber: string
  /** Per-pass shared secret for the Apple web service auth. */
  authToken: string
  /** Program display name, e.g. "Puntos Xalli". */
  programName: string
  /** Business/tenant display name. */
  businessName: string
  /** Current points balance. */
  points: number
  /** Card type (stamps unless the program says otherwise) and, for money cards, the balance in cents. */
  cardType: CardType
  balanceCents: number
  /** Cashback cards: the percent earned on purchases, in basis points (500 = 5 %). Printed on the pass. */
  cashbackPercentBp?: number
  /** Gift / cashback cards: when the balance expires (only while there is money and the date is ahead). */
  balanceExpiresAt?: Date | null
  /** Coupon cards: what it gives, uses left of the total, expiry and state. */
  /** Discount cards: the percent and condition, and the card's expiry. */
  discount?: { percentText: string; conditions: string; expiresAt: Date | null }
  coupon?: { description: string; usesLeft: number; totalUses: number; expiresAt: Date | null; state: 'available' | 'used' | 'expired' }
  /** Points needed for the reward (optional). */
  rewardThreshold?: number | null
  /** Reward description, e.g. "Café gratis" (optional). */
  rewardDescription?: string | null
  /** Current offer message (campaign). Empty/undefined = no active offer. */
  offer?: string | null
  /** Customer display name. */
  customerName: string
  /**
   * Last points movement of the card, to pick the Apple update notification:
   * 'prize' = a scan crossed the threshold ("¡Ganaste un premio!"), 'earn' = a normal scan,
   * 'other' = redemption/adjustment/none (no notification for the counters).
   */
  lastMovement?: 'prize' | 'earn' | 'other'
  /**
   * Rendered notification texts from the program settings; null = that notice is off.
   * earn = each counted visit, prize = the visit that reaches the reward.
   */
  notices?: { earn: string | null; prize: string | null; redeem: string | null }
  /** Last visit notice saved on the card (Apple "Último aviso" field). */
  lastNotice?: string | null
  /** When true, the pass is voided/revoked (Apple voided:true, Google EXPIRED). */
  voided?: boolean
  /** Landing demo cards only: when the card expires (Apple expirationDate, so Wallet marks it expired on its own). */
  expiresAt?: Date | null
  /**
   * Landing demo card that already expired: the final voided pass carries no personal data (no name, no notices, no offer),
   * because Google keeps the object (accountName, messages) and the phone keeps the pass until the visitor removes it.
   */
  redacted?: boolean
  /**
   * "Cerca del local" (see @storehub/schemas loyalty-nearby.ts). Absent = the program never set a location: the pass is built
   * exactly as before. Present with `location: null` = the program has a location but this card does not carry it (feature
   * off or card not eligible): Google gets an explicit clear, Apple just leaves `locations` out.
   */
  nearby?: NearbyPassData
  branding: PassBranding
}

/** Default colors when the program has no branding override. */
export const DEFAULT_BRANDING: Required<Pick<PassBranding, 'bgColor' | 'fgColor' | 'labelColor'>> = {
  bgColor: '#1f2937', // slate-800
  fgColor: '#ffffff',
  labelColor: '#cbd5e1', // slate-300
}

/** Convert #RRGGBB to the "rgb(r, g, b)" format Apple/Google expect. */
export function hexToRgb(hex: string): string {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim())
  if (!m) return 'rgb(31, 41, 55)'
  const int = parseInt(m[1], 16)
  const r = (int >> 16) & 255
  const g = (int >> 8) & 255
  const b = int & 255
  return `rgb(${r}, ${g}, ${b})`
}
