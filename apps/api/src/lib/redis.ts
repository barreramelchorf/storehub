/**
 * Shared Redis connection (REDIS_URL: the cluster's redis-v2, or the `redis` service in Docker Compose).
 *
 * First user: the per-cashier invalid-code limit (lib/loyalty/code-guard.ts), which must be shared by every API pod
 * (prod runs 2-6). Callers treat Redis as optional: when it is not configured or not reachable they skip the check
 * ("fail open") and log it, so a Redis outage never stops the counter. No offline queue: a command while disconnected
 * fails at once instead of waiting.
 */
import { Redis } from 'ioredis'

let client: Redis | null | undefined
let lastErrorLog = 0

export function getRedis(): Redis | null {
  if (client !== undefined) return client
  const url = process.env.REDIS_URL
  if (!url) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'REDIS_URL is not set: the invalid card code limit (D13) is off' }))
    client = null
    return client
  }
  // A hung Redis must not slow every scan down: each command gives up after 300 ms (and the caller skips the check).
  client = new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 1, connectTimeout: 2000, commandTimeout: 300 })
  client.on('error', (err) => {
    // At most one line per minute while Redis is down (ioredis retries the connection on its own).
    if (Date.now() - lastErrorLog < 60_000) return
    lastErrorLog = Date.now()
    console.error(JSON.stringify({ level: 'error', msg: 'redis error', error: String(err?.message ?? err).slice(0, 200) }))
  })
  return client
}

export async function closeRedis(): Promise<void> {
  if (client) await client.quit().catch(() => {})
  client = undefined
}
