import { db, featureFlags } from '@storehub/db'
import { and, eq } from 'drizzle-orm'

/**
 * Internal development flags per store (table feature_flags, migration 0055). They are switched with
 * scripts/feature-flag.mjs; they are not in tenants.config, the platform API, Configuración or any public answer.
 * A store without a row has the flag OFF.
 */
export const FEATURE_FLAGS = ['point_server_order'] as const
export type FeatureFlag = (typeof FEATURE_FLAGS)[number]

/**
 * Each API process remembers a flag for this long. A change written to the database is therefore seen by EVERY replica
 * within this time (each one asks the database again once its own copy is older), with no messaging between replicas.
 * 5 s: short enough that turning a flag off is "now" for a person, long enough that a busy POS does not query on every
 * request. The worker is a separate process and reads the database directly.
 */
export const FEATURE_FLAG_CACHE_TTL_MS = 5_000

const cache = new Map<string, { on: boolean; at: number }>()

export function clearFeatureFlagCache() { cache.clear() }

/**
 * Is the flag ON for this store? If the database cannot be read, the last known value is used (even if older than the
 * TTL); with none, the error is thrown so the request fails before doing anything (a charge never starts on a guess).
 */
export async function featureFlagOn(tenantId: string, flag: FeatureFlag, now: number = Date.now()): Promise<boolean> {
  const key = `${tenantId}:${flag}`
  const hit = cache.get(key)
  if (hit && now - hit.at < FEATURE_FLAG_CACHE_TTL_MS) return hit.on
  try {
    const [row] = await db.select({ enabled: featureFlags.enabled }).from(featureFlags)
      .where(and(eq(featureFlags.tenantId, tenantId), eq(featureFlags.flag, flag))).limit(1)
    const on = row?.enabled === true
    cache.set(key, { on, at: now })
    return on
  } catch (e) {
    if (hit) return hit.on
    throw e
  }
}
