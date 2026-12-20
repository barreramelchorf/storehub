/**
 * StoreHub sells two products separately: POS and Loyalty. `config.modules.loyalty` says if the store has Loyalty.
 * `config.modules.pos` says if it has POS, with ONE rule for old stores: an absent key means POS is on. Only an explicit
 * `false` is a Loyalty-only store (stores created before this rule never had the key).
 */
export interface StoreProducts { pos: boolean; loyalty: boolean }

export function storeProductsOf(tenantConfig: unknown): StoreProducts {
  const m = ((tenantConfig as { modules?: Record<string, unknown> } | null | undefined)?.modules ?? {}) as Record<string, unknown>
  return { pos: m.pos !== false, loyalty: m.loyalty === true }
}

/** Shown by the API when a Loyalty-only store calls a POS route. */
export const POS_NOT_CONTRACTED = 'Esta tienda no tiene contratado el punto de venta.'
export const POS_NOT_CONTRACTED_CODE = 'pos_not_contracted'

/** Shown by the API when a store without Loyalty (never contracted, or turned off) calls a Loyalty route. */
export const LOYALTY_NOT_CONTRACTED = 'Esta tienda no tiene Lealtad contratada.'
export const LOYALTY_NOT_CONTRACTED_CODE = 'loyalty_not_contracted'

/** Permissions of the default roles. Loyalty-only stores get no sales, inventory, analytics, cash or documents (PDF) permissions. */
export const ROLE_PERMISSIONS = {
  pos: {
    administrador: ['sales.create','sales.view','sales.delete','sales.override_price','sales.discount','sales.backdate','inventory.view','inventory.manage','inventory.restock','analytics.view','audit.view','settings.manage','users.manage','documents.manage','cash.view','loyalty.scan','loyalty.manage'],
    gerente: ['sales.create','sales.view','sales.delete','sales.override_price','sales.discount','sales.backdate','inventory.view','inventory.manage','inventory.restock','analytics.view','audit.view','documents.manage','cash.view','loyalty.scan','loyalty.manage'],
    cajero: ['sales.create','sales.delete','sales.discount','loyalty.scan'],
    almacenista: ['inventory.view','inventory.restock'],
    cajero_almacenista: ['sales.create','sales.delete','sales.discount','inventory.view','inventory.restock','loyalty.scan'],
  },
  loyaltyOnly: {
    administrador: ['settings.manage','users.manage','audit.view','loyalty.scan','loyalty.manage'],
    gerente: ['audit.view','loyalty.scan','loyalty.manage'],
    cajero: ['loyalty.scan'],
  },
} as const satisfies Record<string, Record<string, readonly string[]>>

/** Default roles a store gets: with POS all five (the original set), Loyalty-only just the three that make sense. */
export function defaultRolesFor(pos: boolean): { name: string; permissions: string[] }[] {
  const set = pos ? ROLE_PERMISSIONS.pos : ROLE_PERMISSIONS.loyaltyOnly
  return Object.entries(set).map(([name, permissions]) => ({ name, permissions: [...permissions] }))
}
