import type { FastifyInstance } from 'fastify'
import { db, productModifierGroups, categoryModifierGroups } from '@storehub/db'
import { asc, sql } from 'drizzle-orm'
import { storeProductsOf } from '@storehub/schemas'

/**
 * Tenant config safe for the public: everything except payment credentials. `payments` holds
 * secrets (Mercado Pago and Point access tokens, terminal id); the public site, the POS and the
 * sales screen only need availability flags. Online checkout stays disabled during security
 * containment. Admins edit the real values through /api/admin/settings (requires settings.manage).
 */
export function publicTenantConfig(config: unknown): Record<string, unknown> {
  const c = (config && typeof config === 'object' ? config : {}) as Record<string, unknown>
  const { payments, ...rest } = c
  const p = (payments && typeof payments === 'object' ? payments : {}) as Record<string, unknown>
  const set = (v: unknown) => typeof v === 'string' && v.trim().length > 0
  return { ...rest, payments: { pointEnabled: set(p.pointTerminalId) && set(p.pointAccessToken), mercadoPagoEnabled: false } }
}

export async function publicRoutes(app: FastifyInstance) {
  app.get('/api/public/products', async (request) => {
    const { category, search, page = '1', pageSize = '200' } = request.query as Record<string, string>
    const tenantId = request.tenant.id
    const limit = Math.min(Number(pageSize), 500)
    const offset = (Number(page) - 1) * limit

    const items = await db.query.products.findMany({
      where: (p, { eq, and }) => {
        const conditions = [eq(p.tenantId, tenantId), eq(p.active, true), eq(p.visible, true)]
        if (category) conditions.push(eq(p.categoryId, category))
        if (search) conditions.push(sql`unaccent(${p.name}) ILIKE unaccent(${`%${search}%`})`)
        return and(...conditions)
      },
      limit, offset, orderBy: (p) => [asc(p.name)],
    })

    // Add hasModifiers flag
    const productIds = items.map(p => p.id)
    const categoryIds = [...new Set(items.map(p => p.categoryId))]
    const prodLinks = productIds.length > 0 ? await db.query.productModifierGroups.findMany({ where: (pmg, { inArray }) => inArray(pmg.productId, productIds), columns: { productId: true } }) : []
    const catLinks = categoryIds.length > 0 ? await db.query.categoryModifierGroups.findMany({ where: (cmg, { inArray }) => inArray(cmg.categoryId, categoryIds), columns: { categoryId: true } }) : []
    const prodsWithMods = new Set(prodLinks.map(l => l.productId))
    const catsWithMods = new Set(catLinks.map(l => l.categoryId))

    return { items: items.map(p => ({ ...p, hasModifiers: prodsWithMods.has(p.id) || catsWithMods.has(p.categoryId) })), page: Number(page), pageSize: limit }
  })

  // Public endpoint to get modifiers for a product (used by public store cart)
  app.get('/api/public/products/:productId/modifiers', async (request) => {
    const { productId } = request.params as { productId: string }
    const product = await db.query.products.findFirst({
      where: (p, { eq, and }) => and(eq(p.id, productId), eq(p.tenantId, request.tenant.id)),
      columns: { categoryId: true },
    })
    if (!product) return []

    const productLinks = await db.query.productModifierGroups.findMany({ where: (pmg, { eq }) => eq(pmg.productId, productId), with: { group: { with: { options: true } } } })
    const categoryLinks = product ? await db.query.categoryModifierGroups.findMany({ where: (cmg, { eq }) => eq(cmg.categoryId, product.categoryId), with: { group: { with: { options: true } } } }) : []

    // A link to a group of another store (left by the old missing check on the admin routes) is ignored.
    const allLinks = [...productLinks, ...categoryLinks].filter(l => l.group.tenantId === request.tenant.id)
    const seen = new Set<string>()
    return allLinks.filter(l => { if (seen.has(l.group.id)) return false; seen.add(l.group.id); return true })
      .filter(l => l.group.active)
      .map(l => ({ ...l.group, options: l.group.options.filter(o => o.active).sort((a, b) => a.sortOrder - b.sortOrder) }))
  })

  app.get('/api/public/info', async (request) => {
    const t = request.tenant
    return { name: t.name, slug: t.slug, giro: t.giro, config: publicTenantConfig(t.config) }
  })

  app.get('/api/public/categories', async (request) => {
    return db.query.categories.findMany({
      where: (c, { eq, and }) => and(eq(c.tenantId, request.tenant.id), eq(c.active, true)),
      orderBy: (c) => [asc(c.sortOrder)],
    })
  })

  // Active campaigns with resolved eligible product IDs (for POS preview)
  app.get('/api/public/campaigns', async (request) => {
    const { loadActiveCampaigns } = await import('../lib/campaign-loader.js')
    const { resolved, campaignDays } = await loadActiveCampaigns(request.tenant.id)
    return resolved.map(c => ({
      id: c.id,
      name: c.name,
      type: c.type,
      config: c.config,
      priority: c.priority,
      daysOfWeek: campaignDays[c.id] ?? [],
      eligibleProductIds: [...c.eligibleProductIds],
    }))
  })

  app.get('/:slug.pdf', async (request, reply) => {
    // Documents (PDFs) belong to the POS product: a Loyalty-only store has no way to manage them, so none is served.
    if (!storeProductsOf(request.tenant.config).pos) return reply.code(404).send({ error: 'Document not found' })
    const { slug } = request.params as { slug: string }
    const doc = await db.query.documents.findFirst({
      where: (d, { eq, and }) => and(eq(d.tenantId, request.tenant.id), eq(d.slug, slug), eq(d.active, true)),
    })
    if (!doc) return reply.code(404).send({ error: 'Document not found' })
    const url = doc.contentHash ? `${doc.filePath}?v=${doc.contentHash}` : doc.filePath
    return reply.redirect(url)
  })

  app.get('/api/public/docs/:slug', async (request, reply) => {
    // Documents (PDFs) belong to the POS product: a Loyalty-only store has no way to manage them, so none is served.
    if (!storeProductsOf(request.tenant.config).pos) return reply.code(404).send({ error: 'Document not found' })
    const { slug } = request.params as { slug: string }
    const doc = await db.query.documents.findFirst({
      where: (d, { eq, and }) => and(eq(d.tenantId, request.tenant.id), eq(d.slug, slug), eq(d.active, true)),
    })
    if (!doc) return reply.code(404).send({ error: 'Document not found' })
    const url = doc.contentHash ? `${doc.filePath}?v=${doc.contentHash}` : doc.filePath
    return reply.redirect(url)
  })

  // Serve PDF file directly (streamed from object storage)
  app.get('/api/public/docs/:slug/file', async (request, reply) => {
    // Documents (PDFs) belong to the POS product: a Loyalty-only store has no way to manage them, so none is served.
    if (!storeProductsOf(request.tenant.config).pos) return reply.code(404).send({ error: 'Document not found' })
    const { slug } = request.params as { slug: string }
    const doc = await db.query.documents.findFirst({
      where: (d, { eq, and }) => and(eq(d.tenantId, request.tenant.id), eq(d.slug, slug), eq(d.active, true)),
    })
    if (!doc) return reply.code(404).send({ error: 'Document not found' })

    const { storageClient, BUCKET } = await import('../plugins/storage.js')
    const filePath = `tenants/${request.tenant.id}/docs/${slug}.pdf`

    try {
      const etag = doc.contentHash ?? undefined
      reply.header('Content-Type', 'application/pdf')
      reply.header('Content-Disposition', `inline; filename="${slug}.pdf"`)
      if (etag) {
        reply.header('ETag', `"${etag}"`)
        // Same version as the client's: answer 304 before opening the file (no stream left unread).
        const ifNoneMatch = request.headers['if-none-match']
        if (ifNoneMatch === `"${etag}"`) {
          return reply.code(304).send()
        }
      }
      // Size up front so clients can show download progress (a stream alone is sent chunked, size unknown).
      const stat = await storageClient.statObject(BUCKET, filePath)
      reply.header('Content-Length', stat.size)
      const stream = await storageClient.getObject(BUCKET, filePath)
      return reply.send(stream)
    } catch (e: any) {
      return reply.code(404).send({ error: 'File not found in storage' })
    }
  })

  // Containment for SEC-004: client-calculated checkout is disabled.
  app.post('/api/public/checkout', async (_request, reply) => {
    return reply.code(503).send({
      error: 'Pagos en línea temporalmente deshabilitados. Puedes ordenar por WhatsApp.',
      code: 'PAYMENTS_SECURITY_CONTAINMENT',
    })
  })
}
