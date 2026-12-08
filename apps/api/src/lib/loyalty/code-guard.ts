/**
 * D13: limit on card codes that do not exist, per cashier (user) and store, on /api/admin/loyalty/scan and /operate.
 *
 * Why: balance cards (gift, cashback) are spent with their member code; this stops someone with a cashier session from
 * trying codes at the counter. The codes themselves (8 random characters out of 32) are the main defense; this is the
 * second layer (OWASP OAT-002 "Token Cracking").
 *
 * Rules (agreed with the owner, 2026-12-07):
 *  - Only well-formed member codes that do not exist in the store count. A malformed read (a product barcode) cannot
 *    belong to anyone, so it does not count; neither does a card UUID (phone lookups, old passes: not guessable).
 *  - A valid code does NOT reset the counter (else a known card between attempts would undo it).
 *  - More than 20 in any 10 minutes: that cashier gets 429 for 10 minutes on everything that arrives BY CODE, valid or
 *    not (answering valid codes during the lock would tell which ones exist). Lookups by phone keep working, and other
 *    cashiers are not affected. Nobody unlocks it earlier: only this cashier's own session can cause it.
 *  - One audit_log row when the lock starts (not per attempt).
 *  - Counter in Redis, shared by every API pod. Redis down or not configured: the check is skipped and logged ("fail
 *    open"); the per-IP limit on the routes stays as the backstop.
 * A normal cashier never gets near it: a stamps card that is not found is rare (a pass of another store, a typo).
 */
import type { FastifyRequest } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { db, auditLog, loyaltyCards } from '@storehub/db'
import { getRedis } from '../redis.js'

export const INVALID_CODE_MAX = 20
export const INVALID_CODE_WINDOW_MS = 10 * 60_000
export const INVALID_CODE_LOCK_MS = 10 * 60_000
export const CODE_LOCK_MESSAGE = 'Demasiados códigos no válidos. Espera unos minutos e intenta de nuevo.'

const countKey = (tenantId: string, userId: string) => `loyalty:bad-codes:${tenantId}:${userId}`
const lockKey = (tenantId: string, userId: string) => `loyalty:bad-codes-lock:${tenantId}:${userId}`

// Atomic in Redis (two pods recording at once count both): drop entries older than the window, add this one, and when
// the count passes the maximum start the lock (NX: only the first one sees "new lock", so the audit row is written once).
// The counter is cleared when the lock starts, so the cashier begins from zero after it. A request that passed the
// lock check just before another one started the lock finds the lock here (checked inside the same script) and is
// refused too, instead of counting from zero.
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
redis.call('ZADD', KEYS[1], now, ARGV[5])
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

// While Redis is down every request would log the same line: one per minute is enough.
let lastSkipLog = 0
function logSkipped(log: Log | undefined, err: unknown) {
  if (!log || Date.now() - lastSkipLog < 60_000) return
  lastSkipLog = Date.now()
  log.warn({ err: String((err as Error)?.message ?? err) }, 'invalid-code limit skipped: redis unavailable')
}

/** Milliseconds left on the cashier's lock; 0 when not locked or Redis is not available. */
export async function codeLockRemainingMs(tenantId: string, userId: string, log?: Log): Promise<number> {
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

/** Count one code that does not exist. 'locked_now' the first time the limit is passed; 'locked' if it already was. */
export async function recordInvalidCode(tenantId: string, userId: string, log?: Log, now = Date.now()): Promise<'ok' | 'locked_now' | 'locked'> {
  const redis = getRedis()
  if (!redis) return 'ok'
  try {
    const member = `${now}:${Math.random().toString(36).slice(2, 10)}`
    const [, state] = (await redis.eval(RECORD_LUA, 2, countKey(tenantId, userId), lockKey(tenantId, userId),
      now, INVALID_CODE_WINDOW_MS, INVALID_CODE_MAX, INVALID_CODE_LOCK_MS, member)) as [number, number]
    return state === 1 ? 'locked_now' : state === 2 ? 'locked' : 'ok'
  } catch (err) {
    logSkipped(log, err)
    return 'ok'
  }
}

export interface GuardStop { status: 404 | 429; body: { error: string }; retryAfterSec?: number }

const locked = (ms: number): GuardStop => ({ status: 429, body: { error: CODE_LOCK_MESSAGE }, retryAfterSec: Math.max(1, Math.ceil(ms / 1000)) })

/**
 * Run before a scan or an operation that names the card by code. `code`: the normalized member code, or null when the
 * value is not a well-formed member code (it is still blocked during a lock, but never counted). Returns null to go on,
 * or the reply to send. Card UUIDs (phone lookups) must not call this.
 */
export async function guardCardCode(request: FastifyRequest, code: string | null): Promise<GuardStop | null> {
  const tenantId = request.tenant.id
  const userId = request.user.id
  const left = await codeLockRemainingMs(tenantId, userId, request.log)
  if (left > 0) return locked(left)
  if (!code) return null
  const [found] = await db.select({ id: loyaltyCards.id }).from(loyaltyCards)
    .where(and(eq(loyaltyCards.tenantId, tenantId), eq(loyaltyCards.memberCode, code))).limit(1)
  if (found) return null
  const state = await recordInvalidCode(tenantId, userId, request.log)
  if (state === 'ok') return { status: 404, body: { error: 'Tarjeta no encontrada' } }
  if (state === 'locked_now') {
    request.log.warn({ userId, route: request.routeOptions?.url }, 'loyalty: cashier locked after too many invalid card codes')
    await db.insert(auditLog).values({
      tenantId, userId, eventType: 'loyalty_code_lockout', entityType: 'user', entityId: userId,
      payload: { maxInvalidCodes: INVALID_CODE_MAX, windowMinutes: INVALID_CODE_WINDOW_MS / 60_000, lockMinutes: INVALID_CODE_LOCK_MS / 60_000, route: request.routeOptions?.url ?? null },
    }).catch((err) => request.log.error({ err }, 'loyalty: could not write the lockout audit row'))
  }
  // 'locked': another request started the lock a moment ago; tell the real time left.
  if (state === 'locked') return locked((await codeLockRemainingMs(tenantId, userId, request.log)) || INVALID_CODE_LOCK_MS)
  return locked(INVALID_CODE_LOCK_MS)
}
