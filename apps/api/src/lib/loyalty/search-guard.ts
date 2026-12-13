/**
 * Limit on how many DIFFERENT cards one cashier can see through the live search (.kiro/specs/loyalty-search.md, §4).
 *
 * Why: the search shows a customer's name and last 4 digits. Without a limit, someone with a cashier session could run
 * hundreds of 3-letter searches and collect the customer base. 60 requests per minute (rate-limits.ts) alone still
 * allows 600 rows per minute, so this counts distinct cards revealed.
 *
 * Rules (owner, 2026-12-08):
 *  - More than 300 different cards returned to the same user in 10 minutes: 429 for 10 minutes, one audit row when the
 *    lock starts. Typing "maria" letter by letter returns the same cards again and does not add to the count.
 *  - Only users without `loyalty.manage` (cashiers). Admin and manager already see the whole list.
 *  - The request that crosses the limit is refused too (its results are not sent).
 *  - Counter in Redis (ZSET + Lua, same pattern as code-guard.ts), shared by every API pod. Redis down or not
 *    configured: the check is skipped and logged ("fail open"); the per-user rate limit remains.
 *  - The text searched is never stored.
 * Not reused from code-guard.ts: that one counts invalid codes, this counts valid cards; other key and other message.
 */
import type { FastifyRequest } from 'fastify'
import { db, auditLog } from '@storehub/db'
import { getRedis } from '../redis.js'

export const SEARCH_DISTINCT_MAX = 300
export const SEARCH_DISTINCT_WINDOW_MS = 10 * 60_000
export const SEARCH_LOCK_MS = 10 * 60_000
export const SEARCH_LOCK_MESSAGE = 'Hiciste muchas búsquedas seguidas. Espera unos minutos e intenta de nuevo. Si necesitas ayuda, avisa a un administrador.'

const countKey = (tenantId: string, userId: string) => `loyalty:search-seen:${tenantId}:${userId}`
const lockKey = (tenantId: string, userId: string) => `loyalty:search-lock:${tenantId}:${userId}`

// Returns { count, state }: state 0 = under the limit, 1 = lock started now, 2 = already locked.
const RECORD_LUA = `
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local max = tonumber(ARGV[3])
local lockMs = tonumber(ARGV[4])
if redis.call('EXISTS', KEYS[2]) == 1 then
  return {0, 2}
end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
for i = 5, #ARGV do
  redis.call('ZADD', KEYS[1], now, ARGV[i])
end
redis.call('PEXPIRE', KEYS[1], window)
local n = redis.call('ZCARD', KEYS[1])
if n > max then
  if redis.call('SET', KEYS[2], '1', 'PX', lockMs, 'NX') then
    redis.call('DEL', KEYS[1])
    return {n, 1}
  end
  return {n, 2}
end
return {n, 0}
`

type Log = Pick<FastifyRequest['log'], 'warn' | 'error'>

let lastSkipLog = 0
function logSkipped(log: Log | undefined, err: unknown) {
  if (!log || Date.now() - lastSkipLog < 60_000) return
  lastSkipLog = Date.now()
  log.warn({ err: String((err as Error)?.message ?? err) }, 'card search limit skipped: redis unavailable')
}

export interface SearchStop { status: 429; body: { error: string }; retryAfterSec: number }

const locked = (ms: number): SearchStop => ({ status: 429, body: { error: SEARCH_LOCK_MESSAGE }, retryAfterSec: Math.max(1, Math.ceil(ms / 1000)) })

/** Milliseconds left on the user's search lock; 0 when not locked or Redis is not available. */
export async function searchLockRemainingMs(tenantId: string, userId: string, log?: Log): Promise<number> {
  const redis = getRedis()
  if (!redis) return 0
  try {
    const ttl = await redis.pttl(lockKey(tenantId, userId))
    return ttl > 0 ? ttl : 0
  } catch (err) {
    logSkipped(log, err)
    return 0
  }
}

/** Before running a search: the reply to send when this user is locked, or null. */
export async function checkSearchLock(request: FastifyRequest): Promise<SearchStop | null> {
  const left = await searchLockRemainingMs(request.tenant.id, request.user.id, request.log)
  return left > 0 ? locked(left) : null
}

/**
 * After the search ran: count the cards it would return. Returns the reply to send instead of the results when this
 * search crossed the limit (or the lock started a moment ago), or null.
 */
export async function recordSeenCards(request: FastifyRequest, cardIds: string[], now = Date.now()): Promise<SearchStop | null> {
  if (cardIds.length === 0) return null
  const redis = getRedis()
  if (!redis) return null
  const tenantId = request.tenant.id
  const userId = request.user.id
  let state: number
  try {
    ;[, state] = (await redis.eval(RECORD_LUA, 2, countKey(tenantId, userId), lockKey(tenantId, userId),
      now, SEARCH_DISTINCT_WINDOW_MS, SEARCH_DISTINCT_MAX, SEARCH_LOCK_MS, ...cardIds)) as [number, number]
  } catch (err) {
    logSkipped(request.log, err)
    return null
  }
  if (state === 0) return null
  if (state === 1) {
    request.log.warn({ userId }, 'loyalty: cashier locked after too many different cards seen in the search')
    await db.insert(auditLog).values({
      tenantId, userId, eventType: 'loyalty_search_lockout', entityType: 'user', entityId: userId,
      payload: { maxDistinctCards: SEARCH_DISTINCT_MAX, windowMinutes: SEARCH_DISTINCT_WINDOW_MS / 60_000, lockMinutes: SEARCH_LOCK_MS / 60_000 },
    }).catch((err) => request.log.error({ err }, 'loyalty: could not write the search lockout audit row'))
    return locked(SEARCH_LOCK_MS)
  }
  return locked((await searchLockRemainingMs(tenantId, userId, request.log)) || SEARCH_LOCK_MS)
}
