import type { FastifyInstance } from 'fastify'
import { db, tenants, roles, users } from "@storehub/db"
import { eq, and } from "drizzle-orm"
import { defaultRolesFor, normalizeUsername, usernameProblem } from '@storehub/schemas'
import { newTenantModules } from '../lib/store-modules.js'
import { redactTenant, parseNewTenantConfig } from '../lib/tenant-config.js'
import bcrypt from 'bcryptjs'
import { demoTenantSlug, isDemoTenant } from '../lib/loyalty/demo-logic.js'

/**
 * The landing demo store ("Café Demo StoreHub", DEMO_TENANT_SLUG) is managed ONLY by apps/api/src/scripts/seed-demo-store.ts.
 * The platform panel must not be able to break it by mistake (switching loyalty off, renaming it, a custom domain, add-ons:
 * the demo needs loyalty on and exactly one active stamps program), nor create a real store that would be taken for it.
 */
const DEMO_LOCKED = 'Es la tienda de la demo de la landing: no se modifica desde aquí. Se administra con seed-demo-store.ts.'

/** `products`: ['pos'] | ['loyalty'] | ['pos','loyalty']; undefined = POS only (old behaviour of the endpoint). */
function parseProducts(value: unknown): { pos: boolean; loyalty: boolean } | { error: string } {
  if (value === undefined) return { pos: true, loyalty: false }
  const valid = Array.isArray(value) && value.length > 0 && value.every((v) => v === 'pos' || v === 'loyalty')
  if (!valid) return { error: 'products debe ser una lista con "pos", "loyalty" o ambos.' }
  return { pos: value.includes('pos'), loyalty: value.includes('loyalty') }
}

export async function platformRoutes(app: FastifyInstance) {
  app.addHook('preHandler', async (request, reply) => {
    const key = request.headers['x-platform-key']
    if (!key || key !== process.env.PLATFORM_API_KEY) {
      return reply.code(401).send({ error: 'Unauthorized' })
    }
  })

  app.post('/api/platform/tenants', async (request, reply) => {
    const { name, slug, giro, adminEmail, adminPassword, adminUsername, config, products } = request.body as any
    if (!name || !slug || !adminEmail || !adminPassword) {
      return reply.code(400).send({ error: 'name, slug, adminEmail, adminPassword required' })
    }
    // A store with the demo slug or config.demo would be treated as the demo (blocked on every store route).
    if (slug === demoTenantSlug() || (config && typeof config === 'object' && 'demo' in config)) {
      return reply.code(400).send({ error: 'Ese slug o esa configuración están reservados para la tienda de la demo de la landing.' })
    }
    // `products` = what the store contracted. Omitted = POS only (what this endpoint always did).
    const chosen = parseProducts(products)
    if ('error' in chosen) return reply.code(400).send({ error: chosen.error })
    const { pos: withPos, loyalty: withLoyalty } = chosen

    // The first administrator can log in with the email or with this username (default "admin"). Same rules as Usuarios.
    if (adminUsername != null && typeof adminUsername !== 'string') return reply.code(400).send({ error: 'Usuario del administrador no válido.' })
    const adminUser = normalizeUsername(adminUsername) ?? 'admin'
    const userProblem = usernameProblem(adminUser)
    if (userProblem) return reply.code(400).send({ error: userProblem })

    // The platform may choose products and store switches; everything else goes through the same schema as Configuración.
    let baseConfig: any
    if (config !== undefined && config !== null) {
      const parsedConfig = parseNewTenantConfig(config)
      if (!parsedConfig.ok) return reply.code(400).send({ error: parsedConfig.error })
      if (parsedConfig.notes.length > 0) request.log.warn({ slug, notes: parsedConfig.notes }, 'platform: config keys dropped')
      baseConfig = parsedConfig.config
    } else baseConfig = {
      branding: { primaryColor: '#635BFF', secondaryColor: '#0A2540' },
      contact: {}, social: {},
      modules: { pos: true, inventory: true, analytics: true },
      meta: { title: name },
    }
    const modules = newTenantModules(baseConfig.modules, { pos: withPos, loyalty: withLoyalty })

    const passwordHash = await bcrypt.hash(adminPassword, 10)
    // One transaction: a failure in the middle must not leave a store without roles or without its admin.
    const { tenant, admin } = await db.transaction(async (tx) => {
      const [tenant] = await tx.insert(tenants).values({ name, slug, giro: giro ?? 'other', config: { ...baseConfig, modules } }).returning()
      let adminRoleId = ''
      for (const r of defaultRolesFor(withPos)) {
        const [row] = await tx.insert(roles).values({ tenantId: tenant.id, name: r.name, isDefault: true, permissions: r.permissions }).returning()
        if (r.name === 'administrador') adminRoleId = row.id
      }
      const [admin] = await tx.insert(users).values({ tenantId: tenant.id, email: adminEmail, username: adminUser, passwordHash, roleId: adminRoleId }).returning()
      return { tenant, admin }
    })

    return reply.code(201).send({ tenant: redactTenant(tenant), admin: { id: admin.id, email: admin.email, username: admin.username } })
  })

  app.get('/api/platform/tenants', async () => {
    const rows = await db.query.tenants.findMany({ columns: { id: true, slug: true, name: true, giro: true, customDomain: true, config: true, createdAt: true } })
    // `demo`: the panel lists it apart and read-only (the server refuses changes anyway, see PUT).
    return rows.map((t) => ({ ...redactTenant(t), demo: isDemoTenant(t) }))
  })

  app.put('/api/platform/tenants/:id', async (request, reply) => {
    const { id } = request.params as { id: string }
    const { name, customDomain, giro, loyaltyEnabled, multiProgramEnabled, cardTypesEnabled, posEnabled, pointServerOrderEnabled } = request.body as any
    const target = await db.query.tenants.findFirst({ where: (t, { eq }) => eq(t.id, id), columns: { slug: true, config: true } })
    if (!target) return reply.code(404).send({ error: 'Tenant not found' })
    if (isDemoTenant(target)) return reply.code(409).send({ error: DEMO_LOCKED, demo: true })
    const updates: any = {}
    if (name) updates.name = name
    if (customDomain !== undefined) updates.customDomain = customDomain || null
    if (giro) updates.giro = giro

    // Products and add-ons are toggled centrally from the platform panel (NOT by tenant: PUT /api/admin/settings ignores them).
    // Merge into config.modules so we don't clobber branding/other modules. The row is locked: Configuración saves
    // (which lock it too) cannot interleave with this read-modify-write.
    // `loyaltyMultiProgram` and `loyaltyCardTypes` (gift, cashback, coupon, discount: D14) depend on `loyalty`: they
    // can only be on if loyalty is on, and turning loyalty off also turns them off.
    // `pos` (posEnabled): false = Loyalty-only store. Nothing is deleted when it goes off (sales, products, cash, roles stay);
    // when it comes back on, the default roles get their POS permissions again.
    // `pointServerOrderEnabled` (D-5, Point charge decided by the server) must be a real boolean: a stray string must not switch a flow that moves money.
    if (pointServerOrderEnabled !== undefined && typeof pointServerOrderEnabled !== 'boolean') return reply.code(400).send({ error: 'pointServerOrderEnabled debe ser true o false.' })
    const touchesModules = [loyaltyEnabled, multiProgramEnabled, cardTypesEnabled, posEnabled, pointServerOrderEnabled].some((v) => v !== undefined)
    let problem: string | null = null
    const updated = await db.transaction(async (tx) => {
      let posTurnedOn = false
      if (touchesModules) {
        const [current] = await tx.select({ config: tenants.config }).from(tenants).where(eq(tenants.id, id)).for('update')
        const config = (current?.config as any) ?? {}
        const modules = { ...(config.modules ?? {}) }
        const wasPos = modules.pos !== false

        if (loyaltyEnabled !== undefined) modules.loyalty = Boolean(loyaltyEnabled)
        if (multiProgramEnabled !== undefined) modules.loyaltyMultiProgram = Boolean(multiProgramEnabled)
        if (cardTypesEnabled !== undefined) modules.loyaltyCardTypes = Boolean(cardTypesEnabled)
        if (posEnabled !== undefined) {
          const on = Boolean(posEnabled)
          modules.pos = on; modules.inventory = on; modules.analytics = on
        }
        if (pointServerOrderEnabled !== undefined) modules.pointServerOrder = pointServerOrderEnabled
        // Point belongs to POS: without it the flow is off.
        if (modules.pos === false) modules.pointServerOrder = false
        // Enforce dependency: both add-ons require loyalty.
        if (!modules.loyalty) {
          modules.loyaltyMultiProgram = false
          modules.loyaltyCardTypes = false
        }
        // A store must keep at least one product.
        if (modules.pos === false && modules.loyalty !== true) {
          problem = 'La tienda debe tener contratado al menos un producto (punto de venta o lealtad).'
          return undefined
        }
        posTurnedOn = !wasPos && modules.pos !== false
        updates.config = { ...config, modules }
      }
      const [row] = await tx.update(tenants).set(updates).where(eq(tenants.id, id)).returning()
      if (row && posTurnedOn) await restorePosRoles(tx, id)
      return row
    })
    if (problem) return reply.code(400).send({ error: problem })
    if (!updated) return reply.code(404).send({ error: 'Tenant not found' })
    return redactTenant(updated)
  })
}

/**
 * Loyalty-only -> POS + Loyalty: default roles regain the POS permissions (union with what they have, so nothing a role
 * already had is taken away), and the default roles a Loyalty-only store never got are created. Roles that are not
 * `isDefault` (custom ones) are not touched.
 */
async function restorePosRoles(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], tenantId: string) {
  for (const r of defaultRolesFor(true)) {
    const [existing] = await tx.select().from(roles).where(and(eq(roles.tenantId, tenantId), eq(roles.name, r.name))).limit(1)
    if (!existing) {
      await tx.insert(roles).values({ tenantId, name: r.name, isDefault: true, permissions: r.permissions })
    } else if (existing.isDefault) {
      const merged = [...new Set([...(existing.permissions as string[]), ...r.permissions])]
      await tx.update(roles).set({ permissions: merged }).where(eq(roles.id, existing.id))
    }
  }
}
