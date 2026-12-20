/**
 * "Does this store have Loyalty?" for everything that is NOT an HTTP request: worker jobs, campaigns, notices, stamps
 * given when a sale is approved (MO-3). One rule, two spellings:
 *  - `storeHasLoyalty` / `storeLoyaltyState`: TypeScript, from the tenant row (uses `storeProductsOf`, the only reader of
 *    `config.modules`; a missing or non-`true` `loyalty` is OFF).
 *  - `loyaltyOnSql`: the same rule inside a SQL query, for jobs that scan many stores at once. It compares the jsonb value
 *    with the boolean `true`, exactly like `storeProductsOf` (the text "true" is NOT on; `->>` would have said yes).
 * The routes keep using `requireProduct` (middleware/pos-enabled.ts); it reads the same `storeProductsOf`.
 */
import { db } from '@storehub/db'
import { sql, type SQL } from 'drizzle-orm'
import { storeProductsOf, loyaltyAddonsOf, cardTypeAllowed, type LoyaltyAddons } from '@storehub/schemas'

/** SQL condition: the tenant whose `config` column is `config` has Loyalty on. `config` is e.g. sql`t.config`. */
export function loyaltyOnSql(config: SQL): SQL {
  return sql`coalesce((${config}->'modules'->'loyalty') = 'true'::jsonb, false)`
}

/** SQL condition: the tenant has the card-types add-on (only meaningful together with Loyalty on). */
export function cardTypesOnSql(config: SQL): SQL {
  return sql`(${loyaltyOnSql(config)} and coalesce((${config}->'modules'->'loyaltyCardTypes') = 'true'::jsonb, false))`
}

export interface StoreLoyaltyState { loyalty: boolean; addons: LoyaltyAddons }

/** What the store has, read fresh from the database (a switch-off takes effect on the next job, not on the next deploy). */
export async function storeLoyaltyState(tenantId: string): Promise<StoreLoyaltyState | null> {
  const tenant = await db.query.tenants.findFirst({ where: (t, { eq }) => eq(t.id, tenantId), columns: { config: true } })
  if (!tenant) return null
  return { loyalty: storeProductsOf(tenant.config).loyalty, addons: loyaltyAddonsOf(tenant.config) }
}

/** True when the store exists and has Loyalty on. */
export async function storeHasLoyalty(tenantId: string): Promise<boolean> {
  return (await storeLoyaltyState(tenantId))?.loyalty === true
}

/** Why a store may not send anything to a program (a campaign, a re-issue), or null when it may. */
export async function programSendRefusal(tenantId: string, program: { cardType: string | null }): Promise<'loyalty_off' | 'addon_removed' | null> {
  const state = await storeLoyaltyState(tenantId)
  if (!state?.loyalty) return 'loyalty_off'
  if (!cardTypeAllowed(program.cardType, state.addons)) return 'addon_removed'
  return null
}

/**
 * The store HAD Loyalty and it is now off: it has at least one program but `modules.loyalty` is not `true`. The panel then opens in
 * read-only mode (look up cards, spend balance, redeem earned prizes, block). A store that never had Loyalty (no programs) is NOT
 * read-only: it must not see Loyalty at all (the products are sold separately).
 */
export async function loyaltyReadOnlyOf(tenant: { id: string; config: unknown }): Promise<boolean> {
  if (storeProductsOf(tenant.config).loyalty) return false
  const program = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.tenantId, tenant.id), columns: { id: true } })
  return !!program
}
