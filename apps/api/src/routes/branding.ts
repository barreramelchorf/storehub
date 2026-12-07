import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { db, auditLog } from '@storehub/db'
import { authenticate } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'
import { LOGO_UPLOAD_LIMIT } from '../lib/rate-limits.js'
import { LOGO_MAX_UPLOAD_BYTES, LogoError, MSG_TOO_HEAVY, findLogoBox, logoFileUrl, normalizeLogo } from '../lib/branding/logo-image.js'
import { saveLogo } from '../lib/branding/logo-store.js'
import { countProgramsUsingStoreLogo, pruneLogosSafely } from '../lib/branding/logo-events.js'

/**
 * Logo upload. Two entry points with the permission of what the logo is for:
 *   - store logo   -> settings.manage  (the store's name, colors and logo live in Configuración)
 *   - program logo -> loyalty.manage   (the program form)
 * Uploading only STORES the image and returns its URL. The URL is attached to the store / program
 * when the admin saves that form, which is also what refreshes the cards (see settings.ts and
 * loyalty-admin.ts). Storage is under `tenants/<token tenant>/logo/`: the tenant never comes from the body.
 *
 * Multipart fields: `file` (the ORIGINAL image) and, optionally, `crop` + `sourceWidth` + `sourceHeight`
 * (see normalizeLogo). Without `crop` the upload behaves as before the cropper existed.
 */

interface ParsedUpload { file: Buffer | null; fields: Record<string, string> }

const FIELDS = new Set(['crop', 'sourceWidth', 'sourceHeight'])

/** Read the multipart body in any field order. Returns LogoError material for the caller to send. */
async function readUpload(request: FastifyRequest): Promise<ParsedUpload> {
  const out: ParsedUpload = { file: null, fields: {} }
  for await (const part of request.parts({ limits: { fileSize: LOGO_MAX_UPLOAD_BYTES } })) {
    if (part.type === 'file') {
      if (out.file) { part.file.resume(); continue } // only the first file counts
      const chunks: Buffer[] = []
      for await (const chunk of part.file) chunks.push(chunk)
      if (part.file.truncated) throw new LogoError(MSG_TOO_HEAVY)
      out.file = Buffer.concat(chunks)
    } else if (FIELDS.has(part.fieldname) && typeof part.value === 'string') {
      out.fields[part.fieldname] = part.value.slice(0, 200)
    }
  }
  return out
}

async function handleLogoUpload(request: FastifyRequest, reply: FastifyReply, kind: 'store' | 'program') {
  const tenantId = request.tenant.id
  try {
    let upload: ParsedUpload
    try {
      upload = await readUpload(request)
    } catch (e) {
      if (e instanceof LogoError) throw e
      request.log.error({ err: (e as Error)?.message }, '[logo] multipart parsing failed')
      return reply.code(400).send({ error: 'No se pudo leer el archivo. Intenta de nuevo.' })
    }
    if (!upload.file) return reply.code(400).send({ error: 'Elige una imagen para el logo.' })

    const { crop, sourceWidth, sourceHeight } = upload.fields
    const logo = await normalizeLogo(upload.file, crop === undefined ? {} : { crop, sourceWidth, sourceHeight })
    await saveLogo(tenantId, logo)
    await db.insert(auditLog).values({
      tenantId, userId: request.user.id, eventType: 'logo_uploaded', entityType: 'tenant', entityId: tenantId,
      payload: { kind, hash: logo.hash, width: logo.width, height: logo.height, cropped: crop !== undefined },
    })
    pruneLogosSafely(tenantId, request.log)
    // `cropped` tells the page that THIS server understood the crop (an older pod ignores unknown fields).
    return { url: logoFileUrl(tenantId, logo.hash, 'master'), width: logo.width, height: logo.height, cropped: crop !== undefined }
  } catch (e) {
    if (e instanceof LogoError) return reply.code(400).send({ error: e.message })
    request.log.error({ err: e }, '[logo] upload failed')
    return reply.code(500).send({ error: 'No se pudo guardar el logo. Intenta de nuevo.' })
  }
}

/** "Quitar márgenes": box of the logo inside the (reduced) image the page sends. Stores nothing. */
async function handleLogoTrim(request: FastifyRequest, reply: FastifyReply) {
  try {
    let upload: ParsedUpload
    try {
      upload = await readUpload(request)
    } catch (e) {
      if (e instanceof LogoError) throw e
      return reply.code(400).send({ error: 'No se pudo leer el archivo. Intenta de nuevo.' })
    }
    if (!upload.file) return reply.code(400).send({ error: 'Elige una imagen para el logo.' })
    return await findLogoBox(upload.file)
  } catch (e) {
    if (e instanceof LogoError) return reply.code(400).send({ error: e.message })
    request.log.error({ err: e }, '[logo] trim failed')
    return reply.code(500).send({ error: 'No se pudo revisar la imagen. Intenta de nuevo.' })
  }
}

export async function brandingRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)
  const config = { rateLimit: { ...LOGO_UPLOAD_LIMIT } }
  app.post('/api/admin/branding/logo', { preHandler: requirePermission('settings.manage'), config },
    (request, reply) => handleLogoUpload(request, reply, 'store'))
  app.post('/api/admin/loyalty/logo', { preHandler: requirePermission('loyalty.manage'), config },
    (request, reply) => handleLogoUpload(request, reply, 'program'))
  app.post('/api/admin/branding/logo/trim', { preHandler: requirePermission('settings.manage'), config }, handleLogoTrim)
  app.post('/api/admin/loyalty/logo/trim', { preHandler: requirePermission('loyalty.manage'), config }, handleLogoTrim)

  // How many programs show the STORE logo (no logo of their own). The page asks before saving a
  // change of the store logo: customers are only affected when this is above 0.
  app.get('/api/admin/branding/logo/impact', { preHandler: requirePermission('settings.manage') }, async (request) => {
    return { programs: await countProgramsUsingStoreLogo(request.tenant.id, request.tenant.config) }
  })
}
