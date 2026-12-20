/**
 * Rate-limit policy for the API, in one place.
 *
 * Client IP: Traefik (Service externalTrafficPolicy=Local, see
 * infra/infrastructure/traefik) forwards the REAL client IP in X-Forwarded-For. The API
 * trusts that header only when the TCP peer is inside the cluster pod network
 * (`TRUST_PROXY`), so `request.ip` is the real client IP for traffic coming through
 * Traefik and a spoofed header sent by anyone else is ignored.
 *
 * Policy:
 *  - general / storage / Apple web service: generous per-IP floods guards (legit traffic is high),
 *  - login: FAILED attempts per account + client IP (10 / 15 min), a higher per-account cap from any IP (50 / 15 min)
 *    and a per-IP ceiling over all accounts (30 / 15 min) against spraying,
 *  - public enrollment and recovery: per-IP caps against scripted mass registration.
 *    Customers on a shop's WiFi share one public IP, so these caps are not tight.
 */
import type { FastifyReply, FastifyRequest } from 'fastify'

/**
 * Which TCP peers may set X-Forwarded-For (CIDR list, comma separated). Default: the
 * k3s pod network, where Traefik runs. NEVER `true` (that would trust any client).
 */
export const TRUST_PROXY = process.env.TRUST_PROXY || '10.42.0.0/16'

/**
 * Default for every route (per client IP): only a flood safety net. 600 by default; GENERAL_IP_LIMIT_MAX overrides it
 * (local Docker Compose only: the whole e2e suite runs from localhost and can pass 600 requests in one minute).
 */
const generalMax = Number(process.env.GENERAL_IP_LIMIT_MAX)
export const GENERAL_LIMIT = { max: Number.isInteger(generalMax) && generalMax > 0 ? generalMax : 600, timeWindow: '1 minute' } as const

/** Public images/files served by the API: a store page can request dozens at once. */
export const STORAGE_LIMIT = { max: 3000, timeWindow: '1 minute' } as const

/** Apple Wallet web service: after a campaign, every device pulls 2-3 times at once. */
export const APPLE_WS_LIMIT = { max: 2000, timeWindow: '1 minute' } as const

/**
 * Failed logins per ACCOUNT + client IP. This is the strict limit against guessing one password: one address gets 10
 * wrong tries per account. A different address does not share it, so a stranger cannot lock a cashier out of their own
 * login from the outside (SE-4). Only failures count: a correct password is never refused below LOGIN_ACCOUNT_LIMIT.
 */
export const LOGIN_ACCOUNT_IP_LIMIT = { max: 10, windowMs: 15 * 60_000 } as const

/**
 * Failed logins per ACCOUNT from ANY address: the backstop against a guesser who rotates addresses. Above this the
 * account is closed to everyone for the rest of the window, correct password included. Reaching it needs 5 or more
 * addresses, each already capped by LOGIN_ACCOUNT_IP_LIMIT and by LOGIN_IP_LIMIT.
 */
export const LOGIN_ACCOUNT_LIMIT = { max: 50, windowMs: 15 * 60_000 } as const

/**
 * Login attempts per client IP across ALL accounts (credential spraying). 30 by default; LOGIN_IP_LIMIT_MAX overrides it
 * (local Docker Compose only: the whole e2e suite logs in from localhost far more than 30 times in 15 minutes).
 * The per-account LOGIN_LIMIT above has no override: the e2e keeps testing it as in production.
 */
const loginIpMax = Number(process.env.LOGIN_IP_LIMIT_MAX)
export const LOGIN_IP_LIMIT = { max: Number.isInteger(loginIpMax) && loginIpMax > 0 ? loginIpMax : 30, windowMs: 15 * 60_000 } as const

/**
 * Card operations at the counter (spend balance, cashback purchase, coupon, discount) per client IP: the shop's cashiers
 * share one, so it is roomy. 120 by default; OPERATE_IP_LIMIT_MAX overrides it (local Docker Compose, for the e2e suite).
 */
const operateMax = Number(process.env.OPERATE_IP_LIMIT_MAX)
export const OPERATE_LIMIT = { max: Number.isInteger(operateMax) && operateMax > 0 ? operateMax : 120, timeWindow: '1 minute' } as const

/**
 * Live card search (scanner, POS window, cashier's Cards tab) per USER: typing a name in live mode sends 3-6 requests, so 60 a
 * minute is roomy for a busy counter and stops scripts (spec loyalty-search §4). The second limit, on distinct cards
 * seen, is lib/loyalty/search-guard.ts.
 */
export const SEARCH_LIMIT = { max: 60, timeWindow: '1 minute' } as const

/**
 * Public card enrollment per client IP (a shop's WiFi shares one IP: keep it roomy). 60 by default; ENROLL_IP_LIMIT_MAX
 * overrides it (local Docker Compose raises it so one e2e run, all from localhost, does not hit it). Not set in the cluster.
 */
const enrollMax = Number(process.env.ENROLL_IP_LIMIT_MAX)
export const ENROLL_IP_LIMIT = { max: Number.isInteger(enrollMax) && enrollMax > 0 ? enrollMax : 60, timeWindow: '1 hour' } as const

/** Logo uploads by the admin panel (each one is decoded and re-encoded by sharp). */
export const LOGO_UPLOAD_LIMIT = { max: 60, timeWindow: '10 minutes' } as const

/** Public "recover my card" requests per client IP. */
export const RECOVER_IP_LIMIT = { max: 30, timeWindow: '1 hour' } as const

/**
 * Human wait time in Spanish from the milliseconds left in the window
 * (e.g. 45000 -> "45 segundos", 125000 -> "3 minutos", 61000 -> "2 minutos").
 */
export function formatWait(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000))
  if (seconds < 60) return `${seconds} ${seconds === 1 ? 'segundo' : 'segundos'}`
  const minutes = Math.ceil(seconds / 60)
  return `${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}`
}

/** Login identifier (username or email) in the form the limits count it: trimmed, lower case, bounded. */
export function loginIdentifier(body: unknown): string {
  const b = (body ?? {}) as { email?: unknown; username?: unknown }
  const raw = b.username || b.email
  return (typeof raw === 'string' ? raw : '').trim().toLowerCase().slice(0, 120) || 'anon'
}

export interface WindowLimiter {
  /** Counts one hit for `key` and says whether it is still within the limit. */
  hit(key: string): { allowed: boolean; retryAfterMs: number }
  /** Takes back one hit of `key` (a reserved attempt that turned out fine). Never goes below zero. */
  refund(key: string): void
}

/**
 * Fixed-window counter kept in memory (per API replica, like @fastify/rate-limit's
 * default store). The window starts at the first hit; blocked hits do not extend it.
 * The map is bounded so a flood of distinct keys cannot grow memory without limit.
 */
export function createWindowLimiter(opts: {
  max: number
  windowMs: number
  now?: () => number
  maxKeys?: number
}): WindowLimiter {
  const { max, windowMs, now = Date.now, maxKeys = 10_000 } = opts
  const entries = new Map<string, { count: number; resetAt: number }>()

  function prune(t: number) {
    for (const [k, e] of entries) if (e.resetAt <= t) entries.delete(k)
    // Still too many live keys: drop the oldest ones.
    for (const k of entries.keys()) {
      if (entries.size <= maxKeys) break
      entries.delete(k)
    }
  }

  return {
    hit(key) {
      const t = now()
      let e = entries.get(key)
      if (!e || e.resetAt <= t) {
        if (entries.size >= maxKeys) prune(t)
        e = { count: 0, resetAt: t + windowMs }
        entries.set(key, e)
      }
      e.count += 1
      return e.count > max
        ? { allowed: false, retryAfterMs: e.resetAt - t }
        : { allowed: true, retryAfterMs: 0 }
    },
    refund(key) {
      const e = entries.get(key)
      if (e && e.count > 0 && e.resetAt > now()) e.count -= 1
    },
  }
}

export interface LoginAttempt {
  allowed: boolean
  retryAfterMs: number
  /** Call when the password was correct: the attempt stops counting as a failure. */
  succeeded(): void
}

/**
 * Login failure limits (SE-4, AI-3). `begin()` reserves one failure in both counters BEFORE the password is checked, so
 * parallel guesses cannot all slip under the limit while bcrypt runs; `succeeded()` gives the reservation back, so only
 * wrong passwords count. The key uses the store the request RESOLVED to (`request.tenant.id`), never the raw
 * `x-tenant-slug` header: an invented name falls back to the default store, and counting the raw header would give every
 * invented name its own fresh allowance against the same real accounts.
 * A refused attempt does not reach the password check, so it cannot be used to measure anything.
 */
export function createLoginGuard(opts: { now?: () => number } = {}) {
  const perIp = createWindowLimiter({ ...LOGIN_ACCOUNT_IP_LIMIT, now: opts.now })
  const perAccount = createWindowLimiter({ ...LOGIN_ACCOUNT_LIMIT, now: opts.now })
  return {
    begin(tenantId: string, identifier: string, ip: string): LoginAttempt {
      const account = `login:${tenantId}:${identifier}`
      const ipKey = `${account}:${ipLimitKey(ip)}`
      const a = perIp.hit(ipKey)
      // Refused here: this address already used its tries, so it does not spend the account-wide budget.
      if (!a.allowed) return { allowed: false, retryAfterMs: a.retryAfterMs, succeeded() {} }
      const b = perAccount.hit(account)
      if (!b.allowed) {
        perIp.refund(ipKey)
        return { allowed: false, retryAfterMs: b.retryAfterMs, succeeded() {} }
      }
      return { allowed: true, retryAfterMs: 0, succeeded() { perIp.refund(ipKey); perAccount.refund(account) } }
    },
  }
}

/** 429 in Spanish for a refused login (the web shows `error` as is). */
export function loginBlockedReply(reply: FastifyReply, retryAfterMs: number) {
  reply.header('retry-after', Math.ceil(retryAfterMs / 1000))
  return reply.code(429).send({ error: `Demasiados intentos. Intenta de nuevo en ${formatWait(retryAfterMs)}.` })
}

/**
 * Attempts to prove the CURRENT password when changing it (routes/auth.ts and routes/profile.ts share this one counter).
 * Keyed by account, so a stolen session cannot be used to guess the password, from any IP. Per API replica, like the
 * other window limiters (SEC-019).
 */
export const CURRENT_PASSWORD_LIMIT = { max: 5, windowMs: 15 * 60_000 } as const
const currentPasswordLimiter = createWindowLimiter(CURRENT_PASSWORD_LIMIT)

/** Counts one current-password attempt for `userId`. When over the limit, answers 429 in Spanish and returns true. */
export function currentPasswordLimited(userId: string, reply: FastifyReply): boolean {
  const r = currentPasswordLimiter.hit(`current-password:${userId}`)
  if (r.allowed) return false
  reply.header('retry-after', Math.ceil(r.retryAfterMs / 1000))
  reply.code(429).send({ error: `Demasiados intentos con la contraseña actual. Intenta de nuevo en ${formatWait(r.retryAfterMs)}.` })
  return true
}

/** Fastify hook that rejects with a Spanish 429 once `request.ip` exceeds the limiter. */
export function ipLimitHook(limiter: WindowLimiter) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const r = limiter.hit(request.ip)
    if (r.allowed) return
    reply.header('retry-after', Math.ceil(r.retryAfterMs / 1000))
    return reply.code(429).send({
      statusCode: 429,
      error: 'Too Many Requests',
      message: `Demasiados intentos desde tu red. Intenta de nuevo en ${formatWait(r.retryAfterMs)}.`,
    })
  }
}

/**
 * Landing demo (routes/loyalty-demo.ts), per client IP. Creating a card is stricter than real enrollment per hour
 * and all demo routes are capped further by per-card and global limits in lib/loyalty/demo-logic.ts (those hold across
 * API replicas, because they are counted in the database).
 */
// The max values can be raised by environment for local e2e runs (docker-compose.yml); production uses these defaults.
const envInt = (name: string, fallback: number) => {
  const n = Number(process.env[name])
  return Number.isInteger(n) && n > 0 ? n : fallback
}
export const DEMO_CREATE_IP_LIMIT = { max: envInt('DEMO_CREATE_IP_MAX', 20), timeWindow: '1 hour' } as const
export const DEMO_ACTION_IP_LIMIT = { max: envInt('DEMO_ACTION_IP_MAX', 120), timeWindow: '1 hour' } as const
/** Status polling by the page (every few seconds while the visitor installs the card). */
export const DEMO_STATUS_IP_LIMIT = { max: envInt('DEMO_STATUS_IP_MAX', 600), timeWindow: '1 hour' } as const

/**
 * Rate-limit key of a client address. IPv4 as is. IPv6: the /64 prefix, because one connection usually owns a whole /64
 * (millions of addresses) and counting each address alone would make the limit meaningless. IPv4-mapped IPv6
 * (::ffff:1.2.3.4) counts as that IPv4; a zone id (fe80::1%eth0) is ignored.
 */
export function ipLimitKey(ip: string): string {
  let a = String(ip ?? '').trim().toLowerCase()
  const zone = a.indexOf('%')
  if (zone >= 0) a = a.slice(0, zone)
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a)
  if (mapped) return mapped[1]
  if (!a.includes(':')) return a
  // Expand "::" so the first four groups are always the same four positions.
  let head: string[]
  let tail: string[] = []
  if (a.includes('::')) {
    const [h, t] = a.split('::')
    head = h ? h.split(':') : []
    tail = t ? t.split(':') : []
    while (head.length + tail.length < 8) tail.unshift('0')
  } else {
    head = a.split(':')
  }
  const groups = [...head, ...tail].slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '') || '0')
  while (groups.length < 4) groups.push('0')
  return `${groups.join(':')}::/64`
}

/** keyGenerator for the demo routes: same limiter plugin as the rest of the API, counting IPv6 by /64. */
export const demoIpKey = (request: Pick<FastifyRequest, 'ip'>) => ipLimitKey(request.ip)
export const DEMO_CREATE_RATE = { ...DEMO_CREATE_IP_LIMIT, keyGenerator: demoIpKey }
export const DEMO_ACTION_RATE = { ...DEMO_ACTION_IP_LIMIT, keyGenerator: demoIpKey }
export const DEMO_STATUS_RATE = { ...DEMO_STATUS_IP_LIMIT, keyGenerator: demoIpKey }

/**
 * Cash movements (POST /api/admin/cash-movements), per user: 10 per minute. An exit bigger than the expected cash answers
 * 409 without the figure (the close is a blind count), but 409 vs 201 is still one bit per request; the limit keeps a
 * cashier from narrowing the expected cash down by bisection. A real cashier registers a few a day. Counted per API
 * replica, like the login limit. CASH_MOVEMENT_USER_MAX raises it for the local e2e (docker-compose.yml); not set in the cluster.
 */
export const CASH_MOVEMENT_LIMIT = { max: envInt('CASH_MOVEMENT_USER_MAX', 10), timeWindow: '1 minute' } as const

/** Key of that limit: store + user (never the IP: a shop shares one). It runs at `preHandler`, after authenticate. */
export function cashMovementRateKey(request: { tenant?: { id: string }; user?: { id: string }; ip: string }): string {
  return `cash-movement:${request.tenant?.id ?? 'no-tenant'}:${request.user?.id ?? request.ip}`
}

/**
 * URL for the request log line. The customer-search endpoints carry a name or phone in the query string (`q`, `search`,
 * `phone`); that is customer data and must not reach the logs (AGENTS.md), so those values are replaced.
 */
export function logSafeUrl(url: string): string {
  const i = url.indexOf('?')
  if (i < 0) return url
  return url.slice(0, i + 1) + url.slice(i + 1).replace(/(^|&)(q|search|phone)=[^&]*/g, '$1$2=[redacted]')
}
