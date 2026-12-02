import type { FastifyInstance } from 'fastify'
import { db, productModifierGroups, categoryModifierGroups } from '@storehub/db'
import { asc, sql } from 'drizzle-orm'

/**
 * Tenant config safe for the public: everything except payment credentials. `payments` holds
 * secrets (Mercado Pago and Point access tokens, terminal id); the public site, the POS and the
 * sales screen only need to know whether each method is set up. Admins edit the real values
 * through /api/admin/settings (requires settings.manage).
 */
export function publicTenantConfig(config: unknown): Record<string, unknown> {
  const c = (config && typeof config === 'object' ? config : {}) as Record<string, unknown>
  const { payments, ...rest } = c
  const p = (payments && typeof payments === 'object' ? payments : {}) as Record<string, unknown>
  const set = (v: unknown) => typeof v === 'string' && v.trim().length > 0
  return { ...rest, payments: { pointEnabled: set(p.pointTerminalId) && set(p.pointAccessToken), mercadoPagoEnabled: set(p.mercadoPagoAccessToken) } }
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
    const product = await db.query.products.findFirst({ where: (p, { eq }) => eq(p.id, productId), columns: { categoryId: true } })

    const productLinks = await db.query.productModifierGroups.findMany({ where: (pmg, { eq }) => eq(pmg.productId, productId), with: { group: { with: { options: true } } } })
    const categoryLinks = product ? await db.query.categoryModifierGroups.findMany({ where: (cmg, { eq }) => eq(cmg.categoryId, product.categoryId), with: { group: { with: { options: true } } } }) : []

    const allLinks = [...productLinks, ...categoryLinks]
    const seen = new Set<string>()
    return allLinks.filter(l => { if (seen.has(l.group.id)) return false; seen.add(l.group.id); return true })
      .filter(l => l.group.active)
      .map(l => ({ ...l.group, options: l.group.options.filter(o => o.active).sort((a, b) => a.sortOrder - b.sortOrder) }))
  })

  app.get('/api/public/info', async (request) => {
    const t = request.tenant
    return { name: t.name, giro: t.giro, config: publicTenantConfig(t.config) }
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
    const { slug } = request.params as { slug: string }
    const doc = await db.query.documents.findFirst({
      where: (d, { eq, and }) => and(eq(d.tenantId, request.tenant.id), eq(d.slug, slug), eq(d.active, true)),
    })
    if (!doc) return reply.code(404).send({ error: 'Document not found' })
    const url = doc.contentHash ? `${doc.filePath}?v=${doc.contentHash}` : doc.filePath
    return reply.redirect(url)
  })

  app.get('/api/public/docs/:slug', async (request, reply) => {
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
    const { slug } = request.params as { slug: string }
    const doc = await db.query.documents.findFirst({
      where: (d, { eq, and }) => and(eq(d.tenantId, request.tenant.id), eq(d.slug, slug), eq(d.active, true)),
    })
    if (!doc) return reply.code(404).send({ error: 'Document not found' })

    const { storageClient, BUCKET } = await import('../plugins/storage.js')
    const filePath = `tenants/${request.tenant.id}/docs/${slug}.pdf`

    try {
      const stream = await storageClient.getObject(BUCKET, filePath)
      const etag = doc.contentHash ?? undefined
      reply.header('Content-Type', 'application/pdf')
      reply.header('Content-Disposition', `inline; filename="${slug}.pdf"`)
      if (etag) {
        reply.header('ETag', `"${etag}"`)
        // If client has same version, return 304
        const ifNoneMatch = request.headers['if-none-match']
        if (ifNoneMatch === `"${etag}"`) {
          return reply.code(304).send()
        }
      }
      return reply.send(stream)
    } catch (e: any) {
      return reply.code(404).send({ error: 'File not found in storage' })
    }
  })

  // Mercado Pago Checkout — creates a preference and returns the checkout URL
  app.post('/api/public/checkout', async (request, reply) => {
    const tenant = request.tenant
    const config = tenant.config as any
    const accessToken = config?.payments?.mercadoPagoAccessToken
    if (!accessToken) return reply.code(400).send({ error: 'Pagos en línea no configurados para esta tienda' })

    const { items, backUrl } = request.body as { items: Array<{ name: string; quantity: number; unitPrice: number; modifiers?: Array<{ name: string; price: number }> }>; backUrl: string }
    if (!items?.length) return reply.code(400).send({ error: 'items required' })

    // Build MP preference items
    const mpItems = items.map((item, idx) => {
      const modifiersText = item.modifiers?.length ? ` (${item.modifiers.map(m => m.name).join(', ')})` : ''
      return {
        id: `item-${idx}`,
        title: `${item.name}${modifiersText}`,
        quantity: item.quantity,
        unit_price: item.unitPrice,
        currency_id: 'MXN',
      }
    })

    try {
      const { MercadoPagoConfig, Preference } = await import('mercadopago')
      const client = new MercadoPagoConfig({ accessToken })
      const preference = new Preference(client)

      const backUrls = {
        success: `${backUrl}/checkout/success`,
        failure: `${backUrl}/checkout/failure`,
        pending: `${backUrl}/checkout/pending`,
      }
      request.log.debug({ backUrls, backUrl, itemCount: mpItems.length }, '[checkout] Creating MP preference')

      const host = request.headers['x-forwarded-host'] ?? request.headers.host ?? ''
      const webhookUrl = `https://${host}/api/webhooks/mercadopago`

      const result = await preference.create({
        body: {
          items: mpItems,
          back_urls: backUrls,
          auto_return: 'approved',
          statement_descriptor: tenant.name,
          external_reference: JSON.stringify({ tenantId: tenant.id, items: items }),
          notification_url: webhookUrl,
        },
      })

      request.log.debug({ checkoutUrl: result.init_point, preferenceId: result.id, backUrls }, '[checkout] Preference created')
      return { checkoutUrl: result.init_point, preferenceId: result.id }
    } catch (e: any) {
      console.error('[mercadopago] Error creating preference:', e.message)
      return reply.code(500).send({ error: 'Error al crear el pago. Verifica tu Access Token de Mercado Pago.' })
    }
  })
}
