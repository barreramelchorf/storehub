import Fastify, { type RouteOptions } from 'fastify'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import multipart from '@fastify/multipart'
import rateLimit from '@fastify/rate-limit'
import cookie from '@fastify/cookie'
import { healthRoutes } from './routes/health.js'
import { authRoutes } from './routes/auth.js'
import { categoryRoutes } from './routes/categories.js'
import { productRoutes } from './routes/products.js'
import { inventoryRoutes } from './routes/inventory.js'
import { bulkRoutes } from './routes/bulk.js'
import { modifierRoutes } from './routes/modifiers.js'
import { campaignRoutes } from './routes/campaigns.js'
import { pointRoutes } from './routes/point.js'
import { saleRoutes } from './routes/sales.js'
import { cashSessionRoutes } from './routes/cash-sessions.js'
import { cashMovementRoutes } from './routes/cash-movements.js'
import { analyticsRoutes } from './routes/analytics.js'
import { documentRoutes } from './routes/documents.js'
import { uploadRoutes } from './routes/upload.js'
import { userRoutes } from './routes/users.js'
import { profileRoutes } from './routes/profile.js'
import { auditRoutes } from './routes/audit.js'
import { notificationRoutes } from './routes/notifications.js'
import { settingsRoutes } from './routes/settings.js'
import { brandingRoutes } from './routes/branding.js'
import { requirePosProduct } from './middleware/pos-enabled.js'
import { registerProductGate } from './lib/product-routes.js'
import { platformRoutes } from "./routes/platform.js"
import { webhookRoutes } from './routes/webhooks.js'
import { publicRoutes } from './routes/public.js'
import { storageRoutes } from './routes/storage.js'
import { loyaltyPublicRoutes, loyaltyPassRoutes } from './routes/loyalty-public.js'
import { loyaltyDemoRoutes } from './routes/loyalty-demo.js'
import { loyaltyAdminRoutes } from './routes/loyalty-admin.js'
import { loyaltyBalanceRoutes } from './routes/loyalty-balance.js'
import { posLoyaltyRoutes } from './routes/pos-loyalty.js'
import { loyaltyAppleWsRoutes } from './routes/loyalty-apple-ws.js'
import { loyaltyGoogleCallbackRoutes } from './routes/loyalty-google-callback.js'
import { resolveTenant } from './middleware/tenant.js'
import { GENERAL_LIMIT, TRUST_PROXY, formatWait, logSafeUrl } from './lib/rate-limits.js'

/**
 * Builds the whole API (plugins, hooks and every route) without listening or touching Redis/Wallet, so tests can inspect
 * and call the real routes (`app.inject`). `server.ts` is the only caller that starts it.
 * `options.onRoute` sees every route after the product gate was added (a test can append a last handler).
 */
export interface BuildAppOptions { logger?: boolean; onRoute?: (route: RouteOptions) => void }

export async function buildApp(options: BuildAppOptions = {}) {
  const app = Fastify({
    // Real client IP from X-Forwarded-For, trusted ONLY from the pod network (Traefik).
    trustProxy: TRUST_PROXY,
    logger: options.logger === false ? false : {
      level: process.env.LOG_LEVEL ?? 'info',
      serializers: {
        // Default request fields + the raw proxy headers (remoteAddress is the resolved
        // client IP, i.e. request.ip after trustProxy).
        req(req) {
          return {
            method: req.method,
            url: logSafeUrl(req.url),
            hostname: req.hostname,
            remoteAddress: req.ip,
            remotePort: req.socket?.remotePort,
            xForwardedFor: req.headers['x-forwarded-for'],
            xRealIp: req.headers['x-real-ip'],
          }
        },
      },
    },
  })

  // Product gate by route prefix (MO-1): BEFORE any route is registered. See lib/product-routes.ts.
  registerProductGate(app)
  if (options.onRoute) app.addHook('onRoute', options.onRoute)

  await app.register(cors, { origin: true, credentials: true })
  await app.register(helmet)
  await app.register(multipart, {
    limits: { fileSize: 50 * 1024 * 1024 }, // 50MB
    // Safari/WebKit may send file parts without a filename in the
    // Content-Disposition. Busboy's default treats a part as a file only if
    // it has a filename or content-type application/octet-stream, so those
    // uploads get parsed as fields and request.file() returns null.
    // Force any part named 'file' to always be treated as a file.
    isPartAFile: (fieldName, _contentType, fileName) =>
      fieldName === 'file' || fileName !== undefined,
  })
  await app.register(cookie)
  await app.register(rateLimit, {
    ...GENERAL_LIMIT,
    errorResponseBuilder: (_request, context) => ({
      statusCode: 429,
      error: 'Too Many Requests',
      message: `Demasiadas solicitudes. Intenta de nuevo en ${formatWait(context.ttl)}.`,
    }),
  })

  app.setErrorHandler((error, request, reply) => {
    // Postgres 22P02 (invalid_text_representation): a malformed id or value from the request, e.g. "x" where a
    // UUID goes. It is the client's mistake, not a server failure: answer 400 without the database message.
    const pgCode = (error as any)?.code ?? (error as any)?.cause?.code
    if (pgCode === '22P02') {
      request.log.warn({ url: request.url }, 'invalid input value (22P02)')
      return reply.code(400).send({ error: 'Dato inválido' })
    }
    app.log.error(error)
    reply.code(error.statusCode ?? 500).send({ error: error.message })
  })

  // Public routes (no tenant needed)
  await app.register(healthRoutes)
  await app.register(storageRoutes)

  // All tenant-scoped routes
  await app.register(async (tenantApp) => {
    tenantApp.addHook('preHandler', resolveTenant)
    await tenantApp.register(authRoutes)
  })

  // Platform routes (no tenant needed, API key auth)
  await app.register(platformRoutes)
  await app.register(webhookRoutes)

  // Apple Wallet web service (no tenant scope: device knows only passTypeId +
  // serialNumber; auth is the per-pass ApplePass token). Contract fixed by Apple.
  await app.register(loyaltyAppleWsRoutes)

  // Google Wallet save/delete callbacks (no tenant scope: the card comes from the signed object id).
  await app.register(loyaltyGoogleCallbackRoutes)

  // Loyalty pass downloads (no tenant scope: opened directly by the browser from
  // the platform domain; tenant is resolved from the card id, not the host).
  await app.register(loyaltyPassRoutes)

  // Landing demo (no tenant scope: always the demo store, see routes/loyalty-demo.ts).
  await app.register(loyaltyDemoRoutes)

  // Tenant-scoped routes
  await app.register(async (tenantApp) => {
    tenantApp.addHook("preHandler", resolveTenant)
    await tenantApp.register(publicRoutes)
    // POS product routes: a Loyalty-only store (config.modules.pos === false) gets 403 on all of them.
    await tenantApp.register(async (posApp) => {
      posApp.addHook('preHandler', requirePosProduct)
      await posApp.register(categoryRoutes)
      await posApp.register(productRoutes)
      await posApp.register(inventoryRoutes)
      await posApp.register(bulkRoutes)
      await posApp.register(modifierRoutes)
      await posApp.register(campaignRoutes)
      await posApp.register(pointRoutes)
      await posApp.register(saleRoutes)
      await posApp.register(notificationRoutes) // Point alerts and cashier discounts: POS product only
      await posApp.register(cashSessionRoutes)
      await posApp.register(cashMovementRoutes)
      await posApp.register(analyticsRoutes)
      await posApp.register(uploadRoutes) // product images
      await posApp.register(documentRoutes) // PDFs (menus, price lists): part of the POS product
      await posApp.register(posLoyaltyRoutes) // the POS + Loyalty integration
    })
    await tenantApp.register(userRoutes)
    await tenantApp.register(profileRoutes)
    await tenantApp.register(auditRoutes)
    await tenantApp.register(settingsRoutes)
    await tenantApp.register(brandingRoutes)
    await tenantApp.register(loyaltyPublicRoutes)
    await tenantApp.register(loyaltyAdminRoutes)
    await tenantApp.register(loyaltyBalanceRoutes)
  })

  return app
}
