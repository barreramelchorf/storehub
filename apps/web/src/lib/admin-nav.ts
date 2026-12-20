import { storeProductsOf } from '@storehub/schemas'

export interface AdminNavItem { permission: string; alsoPermissions?: string[]; pos?: boolean; module?: string }

/**
 * Whether the signed-in user may see a panel section. Used for the menu AND for the redirect when the URL is typed by hand
 * (M-6: a section of a product the store does not have used to open anyway). The server refuses the same requests (MO-1),
 * this only keeps the screens honest.
 *
 * `config` is the store's public config; until it loads (`undefined`) nothing is hidden by product, so a reload on a valid
 * page is not bounced before the config arrives. `module: 'loyalty'` follows `storeProductsOf` (only a boolean `true`);
 * the store's own switches (e.g. `cashSessions`) need `true` too, as the menu has always done.
 */
export function canAccessNav(item: AdminNavItem, permissions: string[], config: unknown | undefined, configLoaded: boolean): boolean {
  if (!permissions.includes(item.permission) && !(item.alsoPermissions ?? []).some((p) => permissions.includes(p))) return false
  if (!configLoaded) return true
  if (item.pos && !storeProductsOf(config).pos) return false
  if (item.module === 'loyalty') return storeProductsOf(config).loyalty
  if (item.module) return (config as { modules?: Record<string, unknown> } | null | undefined)?.modules?.[item.module] === true
  return true
}
