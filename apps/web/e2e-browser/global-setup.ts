/**
 * Before the suite: checks the stack, creates three isolated stores (POS + Loyalty, Loyalty only, POS only) through the
 * platform API and hands them to the specs. After the suite: deletes them. Refuses to run unless the API, the web and the
 * database are on localhost, because the cleanup deletes rows straight from the database.
 */
import type { GlobalSetupContext } from 'vitest/node'
import { API_URL, WEB_URL, assertLocal } from './support/env'
import { call, platform, must } from './support/api'
import { STORE_PREFIX, deleteStores, staleStoreIds, settleUsers, openDb } from './support/db'
import { ensureChrome } from './support/browser'
import type { TestStore, TestUser, World } from './support/world'

export const PASSWORD = 'E2e-Web-Pass1!'

async function checkStack() {
  const api = await fetch(`${API_URL}/health`).catch(() => null)
  if (!api?.ok) throw new Error(`The API is not answering at ${API_URL}. Start the stack first (docs/local-testing.md).`)
  const web = await fetch(`${WEB_URL}/`).catch(() => null)
  if (!web?.ok) throw new Error(`The web is not answering at ${WEB_URL}. Start the stack first (docs/local-testing.md).`)
  // The browser talks to ONE origin: the web production image calls relative /api URLs, so the web origin must forward them to the
  // API (the `edge` service of docker-compose.prod-image.yml). A web that answers /api with HTML would break login in every spec.
  const viaWeb = await fetch(`${WEB_URL}/api/auth/refresh`, { method: 'POST', headers: { 'x-tenant-slug': 'e2e-web-probe' } }).catch(() => null)
  const type = viaWeb?.headers.get('content-type') ?? ''
  if (!type.includes('application/json')) {
    throw new Error(`${WEB_URL}/api is not reaching the API (got ${viaWeb?.status} ${type}). Run the stack with docker-compose.prod-image.yml (it includes the /api proxy).`)
  }
}

interface StoreOptions {
  suffix: string
  products: Array<'pos' | 'loyalty'>
  extraUsers?: boolean
}

async function createStore(runTag: string, opts: StoreOptions): Promise<TestStore> {
  const slug = `${STORE_PREFIX}${runTag}-${opts.suffix}`
  const admin: TestUser = { email: `admin@${slug}.invalid`, password: PASSWORD }
  const withPos = opts.products.includes('pos')
  const withLoyalty = opts.products.includes('loyalty')

  const created: any = await must(`create ${opts.suffix} store`, platform('POST', '/api/platform/tenants', {
    name: `E2E Web ${opts.suffix}`, slug, adminEmail: admin.email, adminPassword: PASSWORD, products: opts.products,
    config: {
      branding: { primaryColor: '#635BFF', secondaryColor: '#0A2540' },
      contact: {}, social: {},
      modules: { pos: withPos, inventory: withPos, analytics: withPos, cashSessions: withPos },
      meta: { title: `E2E Web ${opts.suffix}` },
    },
  }))
  const store: TestStore = { id: created.tenant.id, slug, admin, products: opts.products }
  try {
    // The platform-created admin must change the password on first login: clear the flag now. (password.spec.ts covers the flag
    // with its own user.) Users created below get it too, so settle once at the end.
    await settleUsers(store.id)
    const login: any = await must(`login ${opts.suffix} admin`, call('POST', '/api/auth/login', { slug, body: { email: admin.email, password: PASSWORD } }))
    const auth = { slug, token: login.accessToken as string }

    if (opts.extraUsers) {
      const roles: any[] = await must('roles', call('GET', '/api/admin/roles', auth))
      const adminRole = roles.find((r) => r.name === 'administrador')
      const cashierRole = roles.find((r) => r.name === 'cajero')
      if (!adminRole || !cashierRole) throw new Error('Roles "administrador"/"cajero" not found')
      store.admin2 = { email: `admin2@${slug}.invalid`, password: PASSWORD }
      store.cashier = { email: `cashier@${slug}.invalid`, password: PASSWORD }
      await must('create admin2', call('POST', '/api/admin/users', { ...auth, body: { email: store.admin2.email, password: PASSWORD, roleId: adminRole.id } }))
      await must('create cashier', call('POST', '/api/admin/users', { ...auth, body: { email: store.cashier.email, password: PASSWORD, roleId: cashierRole.id } }))
      // A cashier role without sales.discount (the default cashier has it): roles are created by SQL, like the API e2e suite does.
      const sql = openDb()
      let noDiscountRoleId = ''
      try {
        const [row] = await sql`insert into roles (tenant_id, name, permissions) values (${store.id}::uuid, 'cajero-sin-descuento', ${sql.json(['sales.create', 'sales.delete', 'loyalty.scan'])}) returning id`
        noDiscountRoleId = row.id as string
      } finally { await sql.end() }
      store.cashierNoDiscount = { email: `cashier-nd@${slug}.invalid`, password: PASSWORD }
      await must('create cashier without discount', call('POST', '/api/admin/users', { ...auth, body: { email: store.cashierNoDiscount.email, password: PASSWORD, roleId: noDiscountRoleId } }))
      await settleUsers(store.id)
    }

    if (withLoyalty) {
      await must('loyalty program', call('POST', '/api/admin/loyalty/programs', {
        ...auth,
        body: { name: 'Sellos E2E Web', pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1, rewardThreshold: 5, rewardDescription: 'Café gratis' },
      }))
    }
    if (withPos) {
      store.productName = `Producto ${opts.suffix} ${runTag}`
      const category: any = await must('category', call('POST', '/api/admin/categories', { ...auth, body: { name: 'Bebidas' } }))
      await must('product', call('POST', '/api/admin/products', { ...auth, body: { categoryId: category.id, name: store.productName, price: 100, stock: 50 } }))
      // cashSessions is on: the POS gates checkout on an open cash session.
      await must('open cash session', call('POST', '/api/admin/cash-session/open', { ...auth, body: { openingFloat: 100 } }))
    }
    return store
  } catch (e) {
    await deleteStores([store.id])
    throw e
  }
}

export default async function setup({ provide }: GlobalSetupContext) {
  assertLocal()
  await checkStack()
  await ensureChrome()

  // Leftovers from a run that crashed before its teardown.
  const stale = await staleStoreIds()
  await deleteStores(stale)

  const runTag = Date.now().toString(36)
  const created: TestStore[] = []
  const build = async (o: StoreOptions) => { const s = await createStore(runTag, o); created.push(s); return s }
  try {
    const world: World = {
      full: await build({ suffix: 'full', products: ['pos', 'loyalty'], extraUsers: true }),
      loyaltyOnly: await build({ suffix: 'loyalty', products: ['loyalty'] }),
      posOnly: await build({ suffix: 'pos', products: ['pos'] }),
    }
    provide('world', world)
    console.log(`\n[browser-e2e] stores ready: ${Object.values(world).map((s) => s.slug).join(', ')}`)
  } catch (e) {
    await deleteStores(created.map((s) => s.id))
    throw e
  }

  // Teardown: everything of this run (also stores a spec created with the run prefix), then check nothing is left.
  return async () => {
    const sql = openDb()
    let ids: string[] = []
    try {
      ids = (await sql`select id from tenants where slug like ${`${STORE_PREFIX}${runTag}-%`}`).map((r) => r.id as string)
    } finally {
      await sql.end()
    }
    await deleteStores(ids)
    console.log(`[browser-e2e] ${ids.length} stores deleted`)
  }
}
