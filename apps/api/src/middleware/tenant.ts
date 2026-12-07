import type { FastifyRequest, FastifyReply } from 'fastify'
import { db, tenants } from '@storehub/db'
import { isDemoTenant } from '../lib/loyalty/demo-logic.js'

declare module 'fastify' {
  interface FastifyRequest {
    tenant: typeof tenants.$inferSelect
  }
}

export async function resolveTenant(request: FastifyRequest, reply: FastifyReply) {
  // Public and SSR requests may select a tenant explicitly. Authenticated routes
  // additionally require the user's tenant to match in authenticate().
  const tenantSlug = request.headers['x-tenant-slug'] as string | undefined

  const rawHost = (request.headers['x-forwarded-host'] as string) ?? request.hostname
  const host = rawHost.toLowerCase().split(':')[0]
  const platformDomain = process.env.PLATFORM_DOMAIN ?? 'localhost'

  let slug = tenantSlug ?? null

  if (!slug && host.endsWith(`.${platformDomain}`)) {
    slug = host.slice(0, host.length - platformDomain.length - 1)
  }

  let tenant
  if (slug) {
    tenant = await db.query.tenants.findFirst({ where: (t, { eq }) => eq(t.slug, slug!) })
  }
  if (!tenant) {
    tenant = await db.query.tenants.findFirst({ where: (t, { eq }) => eq(t.customDomain, host) })
  }
  if (!tenant && process.env.DEFAULT_TENANT_SLUG) {
    tenant = await db.query.tenants.findFirst({ where: (t, { eq }) => eq(t.slug, process.env.DEFAULT_TENANT_SLUG!) })
  }

  if (!tenant) return reply.code(404).send({ error: 'Tenant not found' })
  // The landing demo store is only reachable through routes/loyalty-demo.ts (own routes, no tenant resolution). Every store
  // route (public enrollment, recovery, store pages, login, panel) answers as if it did not exist: otherwise cards with
  // email/phone and no expiry could be created there, outside the demo limits and reachable by campaigns and notices.
  if (isDemoTenant(tenant)) return reply.code(404).send({ error: 'Tenant not found' })
  request.tenant = tenant
}
