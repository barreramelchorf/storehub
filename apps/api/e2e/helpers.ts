import { inject } from 'vitest'
import postgres from 'postgres'
import { call, API_URL, WEB_URL, type Store, type World } from './client'

export { call, API_URL, WEB_URL }
export type { Store, World }

declare module 'vitest' {
  export interface ProvidedContext {
    world: World
  }
}

export function world(): World {
  return inject('world')
}

/** Shortcut for calls made as a user of `store`. */
export function as(store: Store, who: 'admin' | 'cashier' = 'admin') {
  const token = who === 'admin' ? store.adminToken : store.cashierToken
  return {
    get: <T = any>(path: string) => call<T>('GET', path, { slug: store.slug, token }),
    post: <T = any>(path: string, body?: unknown) => call<T>('POST', path, { slug: store.slug, token, body: body ?? {} }),
    put: <T = any>(path: string, body?: unknown) => call<T>('PUT', path, { slug: store.slug, token, body: body ?? {} }),
    del: <T = any>(path: string) => call<T>('DELETE', path, { slug: store.slug, token }),
  }
}

/** Public (no login) calls to a store. */
export function publicOf(store: Store) {
  return {
    get: <T = any>(path: string) => call<T>('GET', path, { slug: store.slug }),
    post: <T = any>(path: string, body?: unknown) => call<T>('POST', path, { slug: store.slug, body: body ?? {} }),
  }
}

/** Unique, fake customer data. Emails use the reserved .invalid domain. */
let counter = 0
export function fakeCustomer(tag: string) {
  counter += 1
  const n = `${Date.now()}${counter}`.slice(-8)
  return {
    customerName: `Cliente ${tag}`,
    customerEmail: `${tag}-${n}@loyalty-test.invalid`,
    customerPhone: `55${n.padStart(8, '0')}`,
  }
}

export function lastSegment(url: string): string {
  return url.split('/').filter(Boolean).pop()!
}

/**
 * New users start with must_change_password = true and the API enforces it (SE-3). Fixtures that act as a user created
 * on purpose through the API (or as a store's first admin) settle it here, like a person who already changed the
 * temporary password. The forced-change flow itself is tested in must-change-password.e2e.test.ts.
 */
export async function settleUsers(where: { email?: string; tenantId?: string }) {
  const sql = postgres(process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub', { max: 1 })
  try {
    if (where.email) await sql`update users set must_change_password = false where email = ${where.email}`
    if (where.tenantId) await sql`update users set must_change_password = false where tenant_id = ${where.tenantId}`
  } finally { await sql.end() }
}
