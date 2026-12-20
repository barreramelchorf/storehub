import type { FastifyInstance } from 'fastify'
import { db, tenants, auditLog } from '@storehub/db'
import { eq } from 'drizzle-orm'
import { authenticate } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'
import { managedLogoProblem } from '../lib/branding/logo-store.js'
import { onStoreLogoChanged, pruneLogosSafely } from '../lib/branding/logo-events.js'
import { parseManagedLogoUrl, logoFileUrl } from '../lib/branding/logo-image.js'
import { mergeStoreModules } from '../lib/store-modules.js'
import { redactTenant, mergePaymentsConfig } from '../lib/tenant-config.js'

export async function settingsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  app.get('/api/admin/settings', { preHandler: requirePermission('settings.manage') }, async (request) => {
    return redactTenant(request.tenant)
  })

  app.put('/api/admin/settings', { preHandler: requirePermission('settings.manage') }, async (request, reply) => {
    const { name, config } = request.body as { name?: string; config?: any }
    const tenantId = request.tenant.id
    const updates: any = {}
    if (name) updates.name = name

    // The store logo is not part of the form's own fields: the form replaces `config` as a whole, so
    // without this rule every save of Configuración would drop it. Rules for `config.branding.logoUrl`:
    //   missing / undefined -> keep the logo the store has now (also what an older web page sends)
    //   '' or null          -> remove it
    //   a string            -> must be a logo uploaded by THIS store (POST /api/admin/branding/logo),
    //                          or the very same URL the store already has (legacy URLs set by API)
    const incomingLogo: unknown = config && typeof config === 'object' ? config.branding?.logoUrl : undefined
    if (incomingLogo !== undefined && incomingLogo !== null && typeof incomingLogo !== 'string') {
      return reply.code(400).send({ error: 'El logo no es válido. Súbelo de nuevo.' })
    }

    const result = await db.transaction(async (tx) => {
      // Lock the row: two admins saving at once must not undo each other's logo.
      const [current] = await tx.select({ config: tenants.config }).from(tenants).where(eq(tenants.id, tenantId)).for('update')
      const currentLogo: string | undefined = (current?.config as any)?.branding?.logoUrl || undefined

      if (config) {
        let nextLogo: string | undefined
        if (incomingLogo === undefined) nextLogo = currentLogo
        else if (incomingLogo === null || incomingLogo.trim() === '') nextLogo = undefined
        else if (incomingLogo === currentLogo) nextLogo = currentLogo
        else {
          if (!parseManagedLogoUrl(incomingLogo)) return { error: 'Sube el logo desde Configuración → Logo de la tienda.' }
          const problem = await managedLogoProblem(incomingLogo, tenantId)
          if (problem) return { error: problem }
          // Always store the relative path: an absolute URL with our path on another host would
          // otherwise reach the store page <img> as it is.
          const m = parseManagedLogoUrl(incomingLogo)!
          nextLogo = logoFileUrl(m.tenantId, m.hash, 'master')
        }
        const { logoUrl: _ignored, ...branding } = (config.branding ?? {}) as Record<string, unknown>
        // `modules` is merged against the stored value: plan keys (loyalty*, pos, ...) are never taken from the browser.
        const modules = mergeStoreModules((current?.config as any)?.modules, config.modules)
        // Credentials: the browser never has them (GET is redacted), so a save that does not send a token keeps the stored one.
        const payments = mergePaymentsConfig((current?.config as any)?.payments, config.payments)
        const { payments: _p, ...configRest } = config
        updates.config = { ...configRest, ...(payments ? { payments } : {}), modules, ...(Object.keys(branding).length > 0 || nextLogo ? { branding: { ...branding, ...(nextLogo ? { logoUrl: nextLogo } : {}) } } : {}) }
        const logoChanged = (nextLogo ?? '') !== (currentLogo ?? '')
        if (logoChanged) {
          await tx.insert(auditLog).values({
            tenantId, userId: request.user.id, eventType: 'store_logo_changed', entityType: 'tenant', entityId: tenantId,
            payload: { removed: !nextLogo, hash: parseManagedLogoUrl(nextLogo)?.hash ?? null },
          })
        }
        const [updated] = await tx.update(tenants).set(updates).where(eq(tenants.id, tenantId)).returning()
        return { tenant: updated, logoChanged }
      }
      if (Object.keys(updates).length === 0) return { tenant: undefined, logoChanged: false }
      const [updated] = await tx.update(tenants).set(updates).where(eq(tenants.id, tenantId)).returning()
      return { tenant: updated, logoChanged: false }
    })

    if ('error' in result) return reply.code(400).send({ error: result.error })
    if (result.logoChanged) void onStoreLogoChanged(tenantId, result.tenant?.config, request.log)
    else if (incomingLogo !== undefined) pruneLogosSafely(tenantId, request.log)
    return redactTenant((result.tenant ?? request.tenant) as any)
  })
}
