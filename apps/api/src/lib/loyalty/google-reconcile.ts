/**
 * Ask Google which cards are really on Android (worker job, hourly). Feeds the panel ("Instalada en Android") and
 * backfills cards from before migration 0037; it never removes anyone from sends on a guess (install-state.ts).
 *
 * Which cards, per run (at most RECONCILE_LIMIT, oldest check first):
 *  - never checked (rows from before 0037, a 'del' callback, …);
 *  - link opened and last check older than 20 h (daily: catches lost or out-of-order callbacks);
 *  - everything else older than 7 days (weekly sweep: catches any path we did not foresee).
 * A card with a Google object gets googleLinkOpenedAt (the object is created when the link is opened), so cards
 * saved before we recorded link opens keep receiving notices.
 */
import { db, loyaltyCards } from '@storehub/db'
import { and, asc, eq, inArray, isNull, isNotNull, lt, or, sql } from 'drizzle-orm'
import { getGoogleConfig } from './config.js'
import { loyaltyOnSql } from './store-loyalty.js'
import { getGoogleObjectState, googleAccessToken } from './google-pass.js'

const RECONCILE_LIMIT = 2000
const CONCURRENCY = 5

export async function reconcileGoogleInstalls(opts: { log: (msg: string, extra?: Record<string, unknown>) => void; shouldStop?: () => boolean; now?: Date }): Promise<{ checked: number; onAndroid: number; failed: number }> {
  const totals = { checked: 0, onAndroid: 0, failed: 0 }
  if (!getGoogleConfig()) return totals
  const now = opts.now ?? new Date()
  const day = new Date(now.getTime() - 20 * 3600_000)
  const week = new Date(now.getTime() - 7 * 24 * 3600_000)
  const rows = await db.select({ id: loyaltyCards.id }).from(loyaltyCards)
    .where(and(
      inArray(loyaltyCards.status, ['active', 'blocked']),
      // MO-3: only stores that have Loyalty (no Google calls for a store that turned it off; they resume when it is back on).
      sql`${loyaltyCards.tenantId} in (select t.id from tenants t where ${loyaltyOnSql(sql`t.config`)})`,
      or(
        isNull(loyaltyCards.googleCheckedAt),
        and(isNotNull(loyaltyCards.googleLinkOpenedAt), lt(loyaltyCards.googleCheckedAt, day)),
        lt(loyaltyCards.googleCheckedAt, week),
      ),
    ))
    .orderBy(sql`${loyaltyCards.googleCheckedAt} asc nulls first`, asc(loyaltyCards.id))
    .limit(RECONCILE_LIMIT)
  if (rows.length === 0) return totals
  const token = await googleAccessToken()
  if (!token) { opts.log('google reconcile: sin token'); return totals }

  for (let i = 0; i < rows.length; i += CONCURRENCY) {
    if (opts.shouldStop?.()) break
    await Promise.all(rows.slice(i, i + CONCURRENCY).map(async ({ id }) => {
      const state = await getGoogleObjectState(id, token).catch(() => null)
      if (!state) { totals.failed++; return } // Google failed: leave it as it was, next run asks again
      totals.checked++
      if (state.hasUsers) totals.onAndroid++
      await db.update(loyaltyCards).set({
        googleCheckedAt: new Date(),
        googleHasUsers: state.found ? state.hasUsers === true : false,
        ...(state.found ? { googleLinkOpenedAt: sql`coalesce(${loyaltyCards.googleLinkOpenedAt}, now())` } : {}),
      }).where(eq(loyaltyCards.id, id))
    }))
  }
  opts.log('google reconcile', totals)
  return totals
}
