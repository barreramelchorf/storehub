import { db, products, categories, roles, modifierGroups, campaigns, users } from '@storehub/db'
import { and, eq, inArray } from 'drizzle-orm'

/**
 * Single place that answers "do these ids belong to this store?" for every id that arrives from the client
 * (URL or body). Tenant isolation is done in application code (no RLS yet, SEC-010), so any route that takes an id
 * of a product, category, role, extras group, campaign or user must go through here before using it.
 *
 * Unknown, malformed (not a UUID) and foreign ids are all the same answer: not owned. Never a database error.
 */
const TABLES = { products, categories, roles, modifierGroups, campaigns, users } as const
export type OwnedTable = keyof typeof TABLES

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value)
}

/** The subset of `ids` that exists in `table` for this tenant. */
export async function ownedIds(table: OwnedTable, ids: readonly unknown[], tenantId: string): Promise<Set<string>> {
  const unique = [...new Set(ids.filter(isUuid).map((id) => id.toLowerCase()))]
  if (unique.length === 0) return new Set()
  const t = TABLES[table]
  const rows = await db.select({ id: t.id }).from(t).where(and(eq(t.tenantId, tenantId), inArray(t.id, unique)))
  return new Set(rows.map((r) => r.id))
}

/** True only when `ids` is an array of ids and every one of them belongs to the tenant. */
export async function allOwned(table: OwnedTable, ids: unknown, tenantId: string): Promise<boolean> {
  if (!Array.isArray(ids)) return false
  if (ids.length === 0) return true
  if (!ids.every(isUuid)) return false
  const owned = await ownedIds(table, ids, tenantId)
  return ids.every((id) => owned.has(id.toLowerCase()))
}

/** True when `id` is a UUID of a row of `table` that belongs to the tenant. */
export async function owns(table: OwnedTable, id: unknown, tenantId: string): Promise<boolean> {
  return isUuid(id) && (await ownedIds(table, [id], tenantId)).has(id.toLowerCase())
}
