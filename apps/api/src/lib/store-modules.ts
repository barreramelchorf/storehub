/**
 * `config.modules` mixes two kinds of keys:
 *  - Store-controlled: the store admin switches them in Configuración.
 *  - Plan keys (`loyalty`, `loyaltyMultiProgram`, `loyaltyCardTypes`, `pos`, `inventory`, `analytics`, any future key):
 *    sold separately, changed ONLY by the platform (PUT /api/platform/tenants/:id).
 * PUT /api/admin/settings must never let the browser write a plan key, nor restore a stale copy of one.
 */
export const STORE_CONTROLLED_MODULES = ['multicomanda', 'modifiers', 'requireCashAmount', 'tipReminder', 'cashSessions'] as const

/** Plan keys: the products and add-ons a store contracts. Written by the platform only. */
export const PLAN_MODULES = ['pos', 'inventory', 'analytics', 'loyalty', 'loyaltyMultiProgram', 'loyaltyCardTypes', 'pointServerOrder'] as const
// `pointServerOrder` (batch L21, D-5): the Point charge amount is decided by the server from the cart. OFF unless the
// platform turns it on for a store (it is the way back if the flow misbehaves); the store cannot change it. Needs POS.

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

/**
 * `config.modules` of a NEW store (POST /api/platform/tenants). The products chosen by the platform always win over
 * whatever `modules` came in the base config; `inventory` and `analytics` follow POS.
 */
export function newTenantModules(baseModules: unknown, products: { pos: boolean; loyalty: boolean }): Record<string, unknown> {
  const base = baseModules && typeof baseModules === 'object' && !Array.isArray(baseModules) ? (baseModules as Record<string, unknown>) : {}
  return { ...base, pos: products.pos, inventory: products.pos, analytics: products.pos, ...(products.loyalty ? { loyalty: true } : {}) }
}
