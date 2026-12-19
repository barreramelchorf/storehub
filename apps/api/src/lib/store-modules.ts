/**
 * `config.modules` mixes two kinds of keys:
 *  - Store-controlled: the store admin switches them in Configuración.
 *  - Plan keys (`loyalty`, `loyaltyMultiProgram`, `loyaltyCardTypes`, `pos`, `inventory`, `analytics`, any future key):
 *    sold separately, changed ONLY by the platform (PUT /api/platform/tenants/:id).
 * PUT /api/admin/settings must never let the browser write a plan key, nor restore a stale copy of one.
 */
export const STORE_CONTROLLED_MODULES = ['multicomanda', 'modifiers', 'requireCashAmount', 'tipReminder', 'cashSessions'] as const

/** Keeps every stored key as it is and takes only the allow-listed boolean keys from the incoming value. */
export function mergeStoreModules(stored: unknown, incoming: unknown): Record<string, unknown> {
  const current = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {}
  const merged: Record<string, unknown> = { ...current }
  if (incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
    for (const key of STORE_CONTROLLED_MODULES) {
      const v = (incoming as Record<string, unknown>)[key]
      if (typeof v === 'boolean') merged[key] = v
    }
  }
  return merged
}
