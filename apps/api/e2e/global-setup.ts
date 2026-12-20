/**
 * Creates two isolated stores through the platform API before the suite and deletes them afterwards.
 *
 * Safety: this only runs against a local stack. It refuses to start if the API or database host is
 * not localhost, because teardown deletes rows directly from the database.
 */
import type { GlobalSetupContext } from 'vitest/node'
import postgres from 'postgres'
import { API_URL, call, type Store, type World } from './client'

const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PASSWORD = 'E2e-Test-Pass1!'
const PREFIX = 'e2e-'

function assertLocal() {
  const apiHost = new URL(API_URL).hostname
  const dbHost = new URL(DATABASE_URL).hostname
  const local = new Set(['localhost', '127.0.0.1', '::1'])
  if (!local.has(apiHost) || !local.has(dbHost)) {
    throw new Error(`E2E refuses to run against non-local hosts (api=${apiHost}, db=${dbHost}).`)
  }
}

async function platform(method: string, path: string, body?: unknown) {
  const res = await call(method, path, { headers: { 'x-platform-key': PLATFORM_KEY }, body })
  return res
}

async function must<T>(label: string, p: Promise<{ status: number; body: T }>, expected = [200, 201]) {
  const res = await p
  if (!expected.includes(res.status)) {
    throw new Error(`Setup failed at "${label}": HTTP ${res.status} ${JSON.stringify(res.body)}`)
  }
  return res.body
}

async function createStore(label: string): Promise<Store> {
  const slug = `${PREFIX}${label}-${Date.now().toString(36)}`
  const adminEmail = `admin@${slug}.invalid`
  const cashierEmail = `cashier@${slug}.invalid`

  const created: any = await must('create store', platform('POST', '/api/platform/tenants', {
    name: `E2E ${label}`, slug, adminEmail, adminPassword: PASSWORD,
  }))
  const id: string = created.tenant.id
  await must('enable loyalty', platform('PUT', `/api/platform/tenants/${id}`, { loyaltyEnabled: true }))

  const login = async (email: string) => {
    const r: any = await must(`login ${email}`, call('POST', '/api/auth/login', { slug, body: { email, password: PASSWORD } }))
    return r.accessToken as string
  }
  // New users start with must_change_password = true and the API enforces it (SE-3). The suite's fixtures act as
  // already-settled users; the forced-change flow has its own tests (must-change-password.e2e.test.ts).
  const settle = async (where: string) => {
    const sql = postgres(DATABASE_URL, { max: 1 })
    try { await sql`update users set must_change_password = false where tenant_id = ${id} and email = ${where}` } finally { await sql.end() }
  }
  await settle(adminEmail)
  const adminToken = await login(adminEmail)
  const admin = { slug, token: adminToken }

  const roles: any[] = await must('roles', call('GET', '/api/admin/roles', admin))
  const cashierRole = roles.find((r) => r.name === 'cajero')
  if (!cashierRole) throw new Error('Role "cajero" not found')
  const cashier: any = await must('create cashier', call('POST', '/api/admin/users', {
    ...admin, body: { email: cashierEmail, password: PASSWORD, roleId: cashierRole.id },
  }))
  await settle(cashierEmail)
  const cashierToken = await login(cashierEmail)

  const category: any = await must('category', call('POST', '/api/admin/categories', { ...admin, body: { name: 'Bebidas' } }))
  const product: any = await must('product', call('POST', '/api/admin/products', {
    ...admin, body: { categoryId: category.id, name: 'Café E2E', price: 100, stock: 50 },
  }))
  const plain: any = await must('plain product', call('POST', '/api/admin/products', {
    ...admin, body: { categoryId: category.id, name: 'Galleta E2E', price: 40, stock: 50 },
  }))
  const group: any = await must('modifier group', call('POST', '/api/admin/modifiers', { ...admin, body: { name: 'Extras' } }))
  const option: any = await must('modifier option', call('POST', `/api/admin/modifiers/${group.id}/options`, {
    ...admin, body: { name: 'Shot extra', price: 5 },
  }))
  await must('assign modifier', call('POST', `/api/admin/modifiers/${group.id}/assign`, { ...admin, body: { productIds: [product.id] } }))

  const me: any = await must('users', call('GET', '/api/admin/users', admin))
  const adminId = (me as any[]).find((u) => u.email === adminEmail)?.id

  return {
    id, slug, adminToken, cashierToken, adminId, cashierId: cashier.id,
    categoryId: category.id, productId: product.id, productPrice: 100, plainProductId: plain.id,
    extraId: option.id, extraPrice: 5,
  }
}

async function deleteStores(ids: string[], slugs: string[]) {
  if (ids.length === 0) return
  const sql = postgres(DATABASE_URL, { max: 1 })
  try {
    // sale_items.product_id has no ON DELETE CASCADE, so sales go first (their items cascade from them).
    // Every other table that points at tenants cascades.
    await sql`delete from sales where tenant_id = any(${ids}::uuid[])`
    await sql`delete from tenants where id = any(${ids}::uuid[])`
    const left = await sql`select count(*)::int as n from tenants where id = any(${ids}::uuid[])`
    if (left[0].n !== 0) throw new Error(`Cleanup left ${left[0].n} E2E stores behind (${slugs.join(', ')})`)
  } finally {
    await sql.end()
  }
}

export default async function setup({ provide }: GlobalSetupContext) {
  assertLocal()

  const health = await fetch(`${API_URL}/health`).catch(() => null)
  if (!health?.ok) {
    throw new Error(`The API is not answering at ${API_URL}. Start the stack first: docker compose up -d`)
  }

  // Leftovers from a run that crashed before teardown.
  const existing: any = await must('list stores', platform('GET', '/api/platform/tenants'))
  const stale = (existing as any[]).filter((t) => String(t.slug).startsWith(PREFIX))
  await deleteStores(stale.map((t) => t.id), stale.map((t) => t.slug))

  const created: Store[] = []
  try {
    const a = await createStore('a'); created.push(a)
    const b = await createStore('b'); created.push(b)
    provide('world', { a, b } satisfies World)
  } catch (e) {
    await deleteStores(created.map((s) => s.id), created.map((s) => s.slug))
    throw e
  }

  return async function teardown() {
    // Remove uploaded product images from object storage, then the stores themselves.
    for (const s of created) {
      const products: any = await call('GET', '/api/admin/products', { slug: s.slug, token: s.adminToken })
      for (const p of (Array.isArray(products.body) ? products.body : products.body?.items ?? [])) {
        if (p.images?.length) await call('DELETE', `/api/admin/products/${p.id}/image`, { slug: s.slug, token: s.adminToken })
      }
    }
    await deleteStores(created.map((s) => s.id), created.map((s) => s.slug))
  }
}
