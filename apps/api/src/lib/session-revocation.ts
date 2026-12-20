/**
 * "Cerrar sesión" on ONE device: the refresh token of that device is put on a deny list until it would have expired
 * anyway. Other devices of the same user keep working (ending all of them is the session version, users.session_version).
 *
 * Redis is optional here, like in lib/redis.ts: if it is missing or down, revoking is skipped and the check passes
 * ("fail open"), so a Redis outage can never log out the cash register. The cookie is still cleared on that device and
 * the token expires on its own; only a stolen copy of that one cookie would survive, and "cerrar todas" (session
 * version, in the database) still ends it.
 */
import { getRedis } from './redis.js'

const key = (jti: string) => `revoked-refresh:${jti}`

export async function revokeRefreshToken(jti: string | undefined, exp: number | undefined): Promise<void> {
  if (!jti || !exp) return
  const ttl = Math.ceil(exp - Date.now() / 1000)
  if (ttl <= 0) return
  try { await getRedis()?.set(key(jti), '1', 'EX', ttl) } catch { /* fail open, see above */ }
}

export async function isRefreshTokenRevoked(jti: string | undefined): Promise<boolean> {
  if (!jti) return false
  try { return (await getRedis()?.exists(key(jti))) === 1 } catch { return false }
}
