import { describe, it, expect } from 'vitest'
import { SignJWT } from 'jose'
import { signTokens, verifyToken } from '../plugins/jwt.js'

const secret = new TextEncoder().encode(process.env.JWT_SECRET ?? 'dev-secret')
// Tokens as issued before SEC-015: no `typ`, no `pv`, no `jti`.
const legacyAccess = () => new SignJWT({ userId: 'u1', tenantId: 't1', permissions: ['sales.create'] })
  .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(secret)
const legacyRefresh = () => new SignJWT({ userId: 'u1', tenantId: 't1' })
  .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('7d').sign(secret)

describe('JWT', () => {
  const payload = { userId: 'u1', tenantId: 't1', permissions: ['sales.create'], pv: 3 }

  it('signs and verifies tokens, each as its own type', async () => {
    const { accessToken, refreshToken } = await signTokens(payload)
    const access = await verifyToken(accessToken, 'access')
    expect(access).toMatchObject({ userId: 'u1', tenantId: 't1', pv: 3, typ: 'access' })
    expect(access.permissions).toContain('sales.create')
    const refresh = await verifyToken(refreshToken, 'refresh')
    expect(refresh).toMatchObject({ userId: 'u1', tenantId: 't1', pv: 3, typ: 'refresh' })
    expect(refresh.jti).toBeTruthy()
  })

  it('refuses a refresh token as access and an access token as refresh', async () => {
    const { accessToken, refreshToken } = await signTokens(payload)
    await expect(verifyToken(refreshToken, 'access')).rejects.toThrow()
    await expect(verifyToken(accessToken, 'refresh')).rejects.toThrow()
  })

  it('rejects invalid token', async () => {
    await expect(verifyToken('invalid.token.here', 'access')).rejects.toThrow()
  })

  it('a refresh token can keep an earlier expiry (cookie upgrade never extends the session)', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600
    const { refreshToken } = await signTokens(payload, { refreshExp: exp })
    expect((await verifyToken(refreshToken, 'refresh')).exp).toBe(exp)
  })

  it('tokens from before SEC-015 are accepted only as their own kind, with pv missing', async () => {
    expect((await verifyToken(await legacyAccess(), 'access')).pv).toBeUndefined()
    expect((await verifyToken(await legacyRefresh(), 'refresh')).userId).toBe('u1')
    await expect(verifyToken(await legacyRefresh(), 'access')).rejects.toThrow()
    await expect(verifyToken(await legacyAccess(), 'refresh')).rejects.toThrow()
  })
})
