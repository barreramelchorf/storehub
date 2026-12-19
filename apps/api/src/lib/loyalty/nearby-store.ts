/**
 * Server rules for "Cerca del local" (see @storehub/schemas loyalty-nearby.ts).
 * Pure helpers used by routes/loyalty-admin.ts so they are unit tested without a database.
 *
 * The stored value is `loyalty_programs.notifications.nearby = { enabled, message, location }`. The program form sends
 * `enabled` + `message`; the `location` is written ONLY by PUT /api/admin/loyalty/location and is never taken from a
 * program save (a stale or tampered form cannot move or erase it).
 */
import { resolveNearby, nearbyMessageProblem, cardTypeOf, type NearbyInput, type NearbyLocation } from '@storehub/schemas'

export type NearbyMerge = { ok: true; nearby: Record<string, unknown> | undefined } | { ok: false; error: string }

/**
 * `nearby` value to store when a program is saved.
 *  - `incoming` undefined (older web page that does not know the field): the stored one is kept as it is.
 *  - turning it on needs a confirmed location and a card type that uses it; the text may only use the variables of its type.
 *  - `location` always comes from `stored` (the program's current value) or, for a new program, from a sibling program.
 */
export function mergeNearby(
  stored: unknown,
  incoming: NearbyInput | undefined,
  cardType: string | null | undefined,
  inheritedLocation: NearbyLocation | null = null,
): NearbyMerge {
  const current = resolveNearby(stored)
  const location = current.location ?? inheritedLocation
  if (!incoming) {
    const keep = stored && typeof stored === 'object' ? (stored as { nearby?: unknown }).nearby : undefined
    if (keep !== undefined) return { ok: true, nearby: keep as Record<string, unknown> }
    return { ok: true, nearby: location ? { enabled: false, message: '', location } : undefined }
  }
  const message = incoming.message.trim()
  if (incoming.enabled) {
    if (cardTypeOf(cardType) === 'gift') return { ok: false, error: 'Las tarjetas de regalo no usan este aviso.' }
    if (!location) return { ok: false, error: 'Primero marca la ubicación de tu local y confírmala.' }
  }
  const problem = message ? nearbyMessageProblem(message, cardType) : null
  if (problem) return { ok: false, error: problem }
  return { ok: true, nearby: { enabled: incoming.enabled, message, ...(location ? { location } : {}) } }
}

/** Whether the pass content of a program's cards changes between two stored values (a re-issue is needed). */
export function nearbyPassChanged(before: unknown, after: unknown): boolean {
  const a = resolveNearby(before), b = resolveNearby(after)
  if (a.enabled !== b.enabled) return true
  // Text and point only matter on the pass while the feature is on (off = off before and after).
  if (!b.enabled) return false
  return a.message !== b.message || a.location?.lat !== b.location?.lat || a.location?.lng !== b.location?.lng
}
