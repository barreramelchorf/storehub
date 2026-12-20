import type { FastifyInstance } from 'fastify'
import { db, products, productModifierGroups, categoryModifierGroups } from '@storehub/db'
import { eq, and, asc, sql, inArray } from 'drizzle-orm'
import { productSchema } from '@storehub/schemas'
import { authenticate } from '../middleware/auth.js'
import { requirePermission, requireAnyPermission } from '../middleware/permissions.js'
import { owns } from '../lib/owned-ids.js'

export async function productRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  app.get('/api/admin/products', { preHandler: requireAnyPermission('inventory.view', 'sales.create') }, async (request) => {
    const { page = '1', pageSize = '20', category, search } = request.query as Record<string, string>
    const limit = Math.min(Number(pageSize), 500)
    const offset = (Number(page) - 1) * limit

    const items = await db.query.products.findMany({
      where: (p, { eq, and }) => {
        const conditions = [eq(p.tenantId, request.tenant.id)]
        if (category) conditions.push(eq(p.categoryId, category))
        if (search) conditions.push(sql`unaccent(${p.name}) ILIKE unaccent(${`%${search}%`})`)
        return and(...conditions)
      },
      limit, offset, orderBy: (p) => [asc(p.name)]
    })

    // Check which products have modifiers (product-level OR category-level)
    const productIds = items.map(p => p.id)
    const categoryIds = [...new Set(items.map(p => p.categoryId))]

    const modifierLinks = productIds.length > 0
      ? await db.query.productModifierGroups.findMany({
          where: (pmg, { inArray }) => inArray(pmg.productId, productIds),
          columns: { productId: true },
        })
      : []

    const categoryModLinks = categoryIds.length > 0
      ? await db.query.categoryModifierGroups.findMany({
          where: (cmg, { inArray }) => inArray(cmg.categoryId, categoryIds),
          columns: { categoryId: true },
        })
      : []

    const productsWithDirectModifiers = new Set(modifierLinks.map(l => l.productId))
    const categoriesWithModifiers = new Set(categoryModLinks.map(l => l.categoryId))

    return { items: items.map(p => ({ ...p, hasModifiers: productsWithDirectModifiers.has(p.id) || categoriesWithModifiers.has(p.categoryId) })), page: Number(page), pageSize: limit }
  })

  app.post('/api/admin/products', { preHandler: requirePermission('inventory.manage') }, async (request, reply) => {
    const body = productSchema.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() })
    if (!(await owns('categories', body.data.categoryId, request.tenant.id))) return reply.code(400).send({ error: 'Elige una categoría válida.' })

    const [product] = await db.insert(products).values({ ...body.data, tenantId: request.tenant.id, price: String(body.data.price) }).returning()
    return reply.code(201).send(product)
  })

  app.get('/api/admin/products/:id', { preHandler: requirePermission('inventory.view') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const product = await db.query.products.findFirst({ where: (p, { eq, and }) => and(eq(p.id, id), eq(p.tenantId, request.tenant.id)) })
    if (!product) return reply.code(404).send({ error: 'Not found' })
    return product
  })

  app.put('/api/admin/products/:id', { preHandler: requirePermission('inventory.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const body = productSchema.partial().safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() })
    if (body.data.categoryId !== undefined && !(await owns('categories', body.data.categoryId, request.tenant.id))) return reply.code(400).send({ error: 'Elige una categoría válida.' })

    if (Object.keys(body.data).length === 0) return reply.code(400).send({ error: 'No hay cambios que guardar.' })

    const { price, ...rest } = body.data; const values: Record<string, any> = { ...rest }; if (price !== undefined) values.price = String(price)
    const [updated] = await db.update(products).set(values).where(and(eq(products.id, id), eq(products.tenantId, request.tenant.id))).returning()
    if (!updated) return reply.code(404).send({ error: 'Not found' })
    return updated
  })

  app.delete('/api/admin/products/:id', { preHandler: requirePermission('inventory.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    try {
      const [deleted] = await db.delete(products).where(and(eq(products.id, id), eq(products.tenantId, request.tenant.id))).returning()
      if (!deleted) return reply.code(404).send({ error: 'Not found' })

      // Remove images from object storage
      const images = (deleted.images as string[]) ?? []
      if (images.length > 0) {
        try {
          const { storageClient, BUCKET } = await import('../plugins/storage.js')
          for (const imageUrl of images) {
            // Extract path from URL: .../storehub/tenants/{id}/products/{file} → tenants/{id}/products/{file}
            const match = imageUrl.match(/\/storehub\/(.+)$/)
            if (match) await storageClient.removeObject(BUCKET, match[1])
          }
        } catch (e) {
          request.log.warn({ err: e, productId: id }, 'Failed to remove product images from storage')
        }
      }

      return { ok: true }
    } catch (e: any) {
      if (e.code === '23503') {
        return reply.code(400).send({ error: 'Este producto tiene ventas registradas y no se puede eliminar. Desactívalo desde Editar si no quieres que aparezca en el POS.' })
      }
      throw e
    }
  })
}
