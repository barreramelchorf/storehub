// Direct database access: only for cleaning up the stores this suite creates and for clearing the forced-password flag
// of the users it creates. Callers must have passed assertLocal() first.
import postgres from 'postgres'
import { DATABASE_URL } from './env'

/** Slug prefix of every store the suite creates; also how leftovers of a crashed run are found. */
export const STORE_PREFIX = 'e2e-web-'

export function openDb() {
  return postgres(DATABASE_URL, { max: 1 })
}

/** Deletes stores by id. Sales go first: sale_items.product_id and sales.user_id/cash_session_id are NO ACTION foreign keys. */
export async function deleteStores(ids: string[]) {
  if (ids.length === 0) return
  const sql = openDb()
  try {
    await sql.begin(async (tx) => {
      await tx`delete from sales where tenant_id = any(${ids}::uuid[])`
      await tx`delete from tenants where id = any(${ids}::uuid[])`
    })
    const left = await sql`select slug from tenants where id = any(${ids}::uuid[])`
    if (left.length > 0) throw new Error(`Cleanup left browser-e2e stores behind: ${left.map((r) => r.slug).join(', ')}`)
  } finally {
    await sql.end()
  }
}

/** Stores of a previous run that crashed before its teardown. */
export async function staleStoreIds(): Promise<string[]> {
  const sql = openDb()
  try {
    const rows = await sql`select id from tenants where slug like ${STORE_PREFIX + '%'}`
    return rows.map((r) => r.id as string)
  } finally {
    await sql.end()
  }
}

/** Users created through the admin API must change their password on first login; the specs that are not about that flag clear it. */
export async function settleUsers(tenantId: string) {
  const sql = openDb()
  try {
    await sql`update users set must_change_password = false where tenant_id = ${tenantId}::uuid`
  } finally {
    await sql.end()
  }
}

export async function mustChangePassword(email: string): Promise<boolean> {
  const sql = openDb()
  try {
    const rows = await sql`select must_change_password as m from users where email = ${email}`
    return rows[0]?.m === true
  } finally {
    await sql.end()
  }
}

export async function setMustChangePassword(email: string, value: boolean) {
  const sql = openDb()
  try {
    await sql`update users set must_change_password = ${value} where email = ${email}`
  } finally {
    await sql.end()
  }
}
