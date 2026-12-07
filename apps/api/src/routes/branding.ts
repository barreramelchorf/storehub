import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { db, auditLog } from '@storehub/db'
import { authenticate } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'
import { LOGO_UPLOAD_LIMIT } from '../lib/rate-limits.js'
import { LOGO_MAX_UPLOAD_BYTES, LogoError, logoFileUrl, normalizeLogo } from '../lib/branding/logo-image.js'
import { saveLogo } from '../lib/branding/logo-store.js'
import { pruneLogosSafely } from '../lib/branding/logo-events.js'

/**
 * Logo upload. Two entry points with the permission of what the logo is for:
 *   - store logo   -> settings.manage  (the store's name, colors and logo live in Configuración)
 *   - program logo -> loyalty.manage   (the program form)
 * Uploading only STORES the image and returns its URL. The URL is attached to the store / program
 * when the admin saves that form, which is also what refreshes the cards (see settings.ts and
 * loyalty-admin.ts). Storage is under `tenants/<token tenant>/logo/`: the tenant never comes from the body.
 */
async function handleLogoUpload(request: FastifyRequest, reply: FastifyReply, kind: 'store' | 'program') {
  const tenantId = request.tenant.id

  let file
  try {
    file = await request.file({ limits: { fileSize: LOGO_MAX_UPLOAD_BYTES } })
  } catch (e: any) {
    request.log.error({ err: e?.message }, '[logo] multipart parsing failed')
    return reply.code(400).send({ error: 'No se pudo leer el archivo. Intenta de nuevo.' })
  }
  if (!file) return reply.code(400).send({ error: 'Elige una imagen para el logo.' })

  const chunks: Buffer[] = []
  for await (const chunk of file.file) chunks.push(chunk)
  if (file.file.truncated) return reply.code(400).send({ error: 'La imagen pesa más de 10 MB. Elige una más ligera.' })

  try {
    const logo = await normalizeLogo(Buffer.concat(chunks))
    await saveLogo(tenantId, logo)
    await db.insert(auditLog).values({
      tenantId, userId: request.user.id, eventType: 'logo_uploaded', entityType: 'tenant', entityId: tenantId,
      payload: { kind, hash: logo.hash, width: logo.width, height: logo.height },
    })
    pruneLogosSafely(tenantId, request.log)
    return { url: logoFileUrl(tenantId, logo.hash, 'master'), width: logo.width, height: logo.height }
  } catch (e) {
    if (e instanceof LogoError) return reply.code(400).send({ error: e.message })
    request.log.error({ err: e }, '[logo] upload failed')
    return reply.code(500).send({ error: 'No se pudo guardar el logo. Intenta de nuevo.' })
  }
}

export async function brandingRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)
  const config = { rateLimit: { ...LOGO_UPLOAD_LIMIT } }
  app.post('/api/admin/branding/logo', { preHandler: requirePermission('settings.manage'), config },
    (request, reply) => handleLogoUpload(request, reply, 'store'))
  app.post('/api/admin/loyalty/logo', { preHandler: requirePermission('loyalty.manage'), config },
    (request, reply) => handleLogoUpload(request, reply, 'program'))
}
