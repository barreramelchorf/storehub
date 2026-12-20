import type { FastifyInstance } from 'fastify'
import { db, documents } from '@storehub/db'
import { eq, and } from 'drizzle-orm'
import { documentSchema } from '@storehub/schemas'
import { authenticate } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'
import { createHash } from 'crypto'

export async function documentRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  app.get('/api/admin/documents', { preHandler: requirePermission('documents.manage') }, async (request) => {
    return db.query.documents.findMany({ where: (d, { eq }) => eq(d.tenantId, request.tenant.id) })
  })

  app.post('/api/admin/documents', { preHandler: requirePermission('documents.manage') }, async (request, reply) => {
    const data = await request.file()
    if (!data) return reply.code(400).send({ error: 'File required' })

    const fields = data.fields as Record<string, any>
    const name = fields?.name?.value ?? fields?.name ?? data.filename
    const slug = fields?.slug?.value ?? fields?.slug

    if (!slug) return reply.code(400).send({ error: `Slug is required. Received fields: ${Object.keys(fields || {}).join(', ')}` })

    const meta = documentSchema.safeParse({ name, slug, active: true })
    if (!meta.success) return reply.code(400).send({ error: meta.error.issues.map((i: any) => i.message).join(', ') })

    // Check slug uniqueness
    const existing = await db.query.documents.findFirst({ where: (d, { eq, and }) => and(eq(d.tenantId, request.tenant.id), eq(d.slug, meta.data.slug)) })
    if (existing) return reply.code(409).send({ error: 'Slug already exists' })

    // Upload to object storage
    const chunks: Buffer[] = []
    for await (const chunk of data.file) chunks.push(chunk)
    const buffer = Buffer.concat(chunks)

    // Calculate MD5 hash
    const contentHash = createHash('md5').update(buffer).digest('hex')

    const { storageClient, BUCKET, ensureBucket, getPublicUrl } = await import('../plugins/storage.js')
    await ensureBucket()
    const filePath = `tenants/${request.tenant.id}/docs/${meta.data.slug}.pdf`
    await storageClient.putObject(BUCKET, filePath, buffer, buffer.length, { 'Content-Type': 'application/pdf' })

    const [doc] = await db.insert(documents).values({ ...meta.data, tenantId: request.tenant.id, filePath: getPublicUrl(filePath), contentHash }).returning()
    return reply.code(201).send(doc)
  })

  // Update file for an existing document (same slug, new content)
  app.put('/api/admin/documents/:id/file', { preHandler: requirePermission('documents.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }

    const doc = await db.query.documents.findFirst({ where: (d, { eq, and }) => and(eq(d.id, id), eq(d.tenantId, request.tenant.id)) })
    if (!doc) return reply.code(404).send({ error: 'Not found' })

    const data = await request.file()
    if (!data) return reply.code(400).send({ error: 'File required' })

    const chunks: Buffer[] = []
    for await (const chunk of data.file) chunks.push(chunk)
    const buffer = Buffer.concat(chunks)

    // Calculate MD5 hash
    const contentHash = createHash('md5').update(buffer).digest('hex')

    // Re-upload to object storage (same path, overwrites)
    const { storageClient, BUCKET, ensureBucket } = await import('../plugins/storage.js')
    await ensureBucket()
    const filePath = `tenants/${request.tenant.id}/docs/${doc.slug}.pdf`
    await storageClient.putObject(BUCKET, filePath, buffer, buffer.length, { 'Content-Type': 'application/pdf' })

    // Update hash in DB
    const [updated] = await db.update(documents).set({ contentHash }).where(and(eq(documents.id, id), eq(documents.tenantId, request.tenant.id))).returning()
    return updated
  })

  app.put('/api/admin/documents/:id', { preHandler: requirePermission('documents.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const body = documentSchema.partial().safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() })

    if (Object.keys(body.data).length === 0) return reply.code(400).send({ error: 'No hay cambios que guardar.' })

    const [updated] = await db.update(documents).set(body.data).where(and(eq(documents.id, id), eq(documents.tenantId, request.tenant.id))).returning()
    if (!updated) return reply.code(404).send({ error: 'Not found' })
    return updated
  })

  app.delete('/api/admin/documents/:id', { preHandler: requirePermission('documents.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const [deleted] = await db.delete(documents).where(and(eq(documents.id, id), eq(documents.tenantId, request.tenant.id))).returning()
    if (!deleted) return reply.code(404).send({ error: 'Not found' })

    // Remove file from object storage
    try {
      const { storageClient, BUCKET } = await import('../plugins/storage.js')
      const filePath = `tenants/${request.tenant.id}/docs/${deleted.slug}.pdf`
      await storageClient.removeObject(BUCKET, filePath)
    } catch (e) {
      // Log but don't fail the request — DB record is already gone
      request.log.warn({ err: e, docId: id }, 'Failed to remove document file from storage')
    }

    return { ok: true }
  })
}
