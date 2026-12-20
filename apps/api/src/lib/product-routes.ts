import type { FastifyInstance, RouteOptions } from 'fastify'
import { requireProduct, type Product } from '../middleware/pos-enabled.js'

/**
 * Which product each route belongs to, and what stays open when a store does not have Loyalty (MO-1, PV-1).
 *
 * ONE place decides it, by URL prefix, when the route is registered (`registerProductGate` below, an `onRoute` hook). A new
 * route under a gated prefix gets the gate without its author doing anything; a new route under no known prefix makes
 * `__tests__/product-gating.test.ts` fail until it is classified here.
 */
export type RouteClass =
  | 'loyalty'      // Loyalty panel: needs the Loyalty product (with the exceptions in LOYALTY_OFF_ALLOWED)
  | 'pos+loyalty'  // POS and Loyalty integration: needs both (POS is enforced by the group in app.ts)
  | 'pos'          // POS product: enforced by the group in app.ts (requirePosProduct)
  | 'store-admin'  // Any store, any product: users, profile, settings, audit, branding
  | 'public'       // No session. Loyalty public routes check the product themselves (loyalty-public.ts)
  | 'device'       // Wallet devices and callbacks: no tenant in the request, resolved by card (batch L26, decision D-2)
  | 'platform'     // Platform API key
  | 'auth' | 'webhook' | 'health'

/** First match wins, so the more specific prefixes go first. */
const PREFIX_CLASSES: readonly (readonly [prefix: string, cls: RouteClass])[] = [
  ['/api/admin/loyalty', 'loyalty'],
  ['/api/admin/pos', 'pos+loyalty'],
  ...['categories', 'products', 'inventory', 'bulk', 'modifiers', 'campaigns', 'point', 'sales', 'notifications', 'cash-session', 'cash-sessions', 'cash-movements',
    'analytics', 'documents'].map((p) => [`/api/admin/${p}`, 'pos'] as const),
  ...['users', 'roles', 'profile', 'audit', 'settings', 'branding'].map((p) => [`/api/admin/${p}`, 'store-admin'] as const),
  ['/api/auth', 'auth'],
  ['/api/platform', 'platform'],
  ['/api/webhooks', 'webhook'],
  ['/api/wallet', 'device'],
  ['/api/public', 'public'],
  ['/health', 'health'],
  ['/:slug.pdf', 'public'],
]

/** Class of a route URL as Fastify registers it (`/api/admin/loyalty/cards/:id`), or null when nothing classifies it. */
export function classifyRoute(url: string): RouteClass | null {
  for (const [prefix, cls] of PREFIX_CLASSES) if (url === prefix || url.startsWith(`${prefix}/`)) return cls
  return null
}

/**
 * Decision D-1 (owner, 2026-12-20): when a store does NOT have Loyalty (never contracted, or turned off), the panel is
 * READ-ONLY plus SPENDING EXISTING BALANCE. Allowed: listing and looking up cards, programs and campaigns; spending an
 * existing gift/cashback balance; using an existing coupon; redeeming an already earned reward. Everything that creates or
 * adds value (scan to add stamps/points, point adjustments, top-ups, selling cards, campaigns, creating/editing programs, delivery
 * links, nearby, logo, expiry, void/delete, reverting a movement) is refused with 403 `loyalty_not_contracted`.
 *
 * Keys are "METHOD url-as-registered". HEAD counts as GET. A route not listed here is refused: to open one more, add it here
 * Batch L03 added block/unblock (protects a customer whose card was stolen), `balance-adjust` (negative only) and the read-only
 * `lookup` and `access`; void and revert stay out because they change value.
 */
export const LOYALTY_OFF_ALLOWED: ReadonlySet<string> = new Set([
  // Read-only
  'GET /api/admin/loyalty/programs',
  'GET /api/admin/loyalty/location',
  'GET /api/admin/loyalty/program',
  'GET /api/admin/loyalty/cards',
  'GET /api/admin/loyalty/cards/search',
  'GET /api/admin/loyalty/cards/by-phone',
  'GET /api/admin/loyalty/cards/:id',
  'GET /api/admin/loyalty/programs/:id/notice-stats',
  'GET /api/admin/loyalty/programs/:id/expiry',
  'GET /api/admin/loyalty/programs/:id/expiry/cancel',
  'GET /api/admin/loyalty/campaigns',
  'GET /api/admin/loyalty/campaigns/:id',
  'GET /api/admin/loyalty/campaigns/audience',
  'GET /api/admin/loyalty/access',     // tells the panel whether to open read-only (a store that had Loyalty) or not at all
  // Spend what the customer already has
  'POST /api/admin/loyalty/lookup',    // the read-only scanner: shows the card, never adds a visit or a point
  'POST /api/admin/loyalty/operate',   // spend gift/cashback balance, use a coupon. Inside (L03): no new cashback, no discount use
  'POST /api/admin/loyalty/redeem',    // redeem a reward already earned
  // Protect the customer (L03): a stolen card must be blockable whatever the plan. Neither adds value.
  'POST /api/admin/loyalty/cards/:id/block',
  'POST /api/admin/loyalty/cards/:id/unblock',
  // Correct a balance (L03): only TAKING money off passes; the handler refuses a positive adjustment with 403 when Loyalty is off.
  'POST /api/admin/loyalty/cards/:id/balance-adjust',
])

const routeKey = (method: string, url: string) => `${method === 'HEAD' ? 'GET' : method} ${url}`

/**
 * Adds the gate to every route whose class needs Loyalty. Must be registered on the root instance BEFORE the routes (an
 * `onRoute` hook only sees routes registered after it, and child plugins inherit it). The gate is appended to the route's
 * own `preHandler`, so it runs after the instance hooks (resolveTenant, authenticate) and the route's permission check:
 * a visitor still gets 401, and a user without permission still gets "Forbidden".
 */
export function registerProductGate(app: FastifyInstance) {
  app.addHook('onRoute', (route: RouteOptions) => {
    const cls = classifyRoute(route.url)
    if (cls !== 'loyalty' && cls !== 'pos+loyalty') return
    const url = route.url
    const gate = requireProduct('loyalty' satisfies Product, cls === 'loyalty' ? (request) => LOYALTY_OFF_ALLOWED.has(routeKey(request.method, url)) : undefined)
    route.preHandler = ([] as unknown[]).concat(route.preHandler ?? [], gate) as RouteOptions['preHandler']
  })
}
