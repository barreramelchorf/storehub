import { randomUUID } from 'node:crypto'
import { SignJWT, jwtVerify } from 'jose'

const secret = new TextEncoder().encode(process.env.JWT_SECRET ?? 'dev-secret')

export type TokenType = 'access' | 'refresh'

export interface JwtPayload {
  userId: string
  tenantId: string
  permissions: string[]
  mustChangePassword?: boolean
  /** Session version the token was issued with (users.session_version). Missing = 0 (tokens from before SEC-015). */
  pv?: number
  /** Token type. Missing only on tokens issued before SEC-015 (see `verifyToken`). */
  typ?: TokenType
  /** Refresh tokens only: id used to revoke this one device's token on logout. */
  jti?: string
  exp?: number
}

/**
 * Sessions end at the refresh token's expiry: the refresh token is NOT renewed by `/api/auth/refresh`, so a session
 * lasts at most JWT_REFRESH_EXPIRES (7 days) from the last login or password change, however often it is refreshed.
 * `refreshExp` (seconds since epoch) lets the one-time upgrade of a pre-SEC-015 cookie keep its original expiry.
 */
export async function signTokens(payload: Omit<JwtPayload, 'typ' | 'jti' | 'exp'>, opts: { refreshExp?: number } = {}) {
  const pv = payload.pv ?? 0
  const accessToken = await new SignJWT({ ...payload, pv, typ: 'access' })
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime(process.env.JWT_ACCESS_EXPIRES ?? '1h')
    .sign(secret)

  const refresh = new SignJWT({ userId: payload.userId, tenantId: payload.tenantId, pv, typ: 'refresh' })
    .setProtectedHeader({ alg: 'HS256' })
    .setJti(randomUUID())
  const refreshToken = await refresh
    .setExpirationTime(opts.refreshExp ?? process.env.JWT_REFRESH_EXPIRES ?? '7d')
    .sign(secret)

  return { accessToken, refreshToken }
}

/**
 * Verifies the signature and expiry AND that the token is of the expected type, so a refresh token (7 days, httpOnly
 * cookie) is never accepted as a Bearer access token and an access token is never accepted as a refresh cookie.
 *
 * Tokens issued before SEC-015 have no `typ`. They are told apart by shape, which an attacker cannot forge without the
 * signing key: the old access token carried `permissions`, the old refresh token did not. They are accepted until they
 * expire (at most 7 days after the deploy) and `pv` missing counts as 0, so a later password change still ends them.
 * Remove this branch (and `isLegacyToken` users) a week after SEC-015 is in production.
 */
export async function verifyToken(token: string, expected: TokenType): Promise<JwtPayload> {
  const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] })
  const p = payload as unknown as JwtPayload
  if (p.typ !== undefined) {
    if (p.typ !== expected) throw new Error('wrong token type')
  } else {
    const looksLikeAccess = Array.isArray(p.permissions)
    if ((expected === 'access') !== looksLikeAccess) throw new Error('wrong token type')
  }
  if (typeof p.userId !== 'string' || typeof p.tenantId !== 'string') throw new Error('malformed token')
  return p
}

export function isLegacyToken(p: JwtPayload): boolean {
  return p.typ === undefined
}
