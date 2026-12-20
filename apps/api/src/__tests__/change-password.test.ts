import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import bcrypt from 'bcryptjs'

const mocks = vi.hoisted(() => ({
  findUser: vi.fn(),
  update: vi.fn(),
  updateWhere: vi.fn(),
  signTokens: vi.fn(),
  verifyToken: vi.fn(),
}))

vi.mock('@storehub/db', async () => {
  const { pgTable, uuid, integer } = await import('drizzle-orm/pg-core')
  const users = pgTable('users', { id: uuid('id'), sessionVersion: integer('session_version') })
  return {
    db: {
      query: { users: { findFirst: mocks.findUser } },
      update: mocks.update,
    },
    users,
    roles: {},
  }
})

vi.mock('../plugins/jwt.js', () => ({
  signTokens: mocks.signTokens,
  verifyToken: mocks.verifyToken,
}))

import cookie from '@fastify/cookie'
import { authRoutes } from '../routes/auth.js'

const CURRENT_PASSWORD = 'Current-Pass1!'
const NEW_PASSWORD = 'New-Pass2!'

function dbUser(overrides: Record<string, unknown> = {}) {
  return {
    id: 'user-1',
    tenantId: 'tenant-a',
    passwordHash: bcrypt.hashSync(CURRENT_PASSWORD, 10),
    mustChangePassword: false,
    sessionVersion: 0,
    role: { permissions: ['sales.create'] },
    ...overrides,
  }
}

async function postChangePassword(body: Record<string, unknown>, refreshCookie?: string) {
  const app = Fastify()
  await app.register(cookie)
  await app.register(authRoutes)
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/change-password',
    payload: body,
    headers: refreshCookie ? { cookie: `refreshToken=${refreshCookie}` } : {},
  })
  await app.close()
  return response
}

describe('POST /api/auth/change-password (SEC-022)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.verifyToken.mockImplementation(async (token: string) => {
      if (token !== 'good-refresh' && token !== 'good-refresh-brute') throw new Error('invalid')
      return { userId: token === 'good-refresh' ? 'user-1' : 'user-brute', tenantId: 'tenant-a', pv: 0 }
    })
    mocks.signTokens.mockResolvedValue({ accessToken: 'new-access', refreshToken: 'new-refresh' })
    mocks.updateWhere.mockReturnValue({ returning: async () => [{ sessionVersion: 1 }] })
    mocks.update.mockImplementation(() => ({ set: () => ({ where: mocks.updateWhere }) }))
  })

  it('sin contraseña actual: rechazado cuando el cambio no es obligatorio', async () => {
    mocks.findUser.mockResolvedValue(dbUser())

    const response = await postChangePassword({ newPassword: NEW_PASSWORD }, 'good-refresh')

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: 'Escribe tu contraseña actual.' })
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('contraseña actual incorrecta: rechazado y sin cambio', async () => {
    mocks.findUser.mockResolvedValue(dbUser())

    const response = await postChangePassword({ newPassword: NEW_PASSWORD, currentPassword: 'Wrong-Pass9!' }, 'good-refresh')

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: 'La contraseña actual no es correcta.' })
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('con la contraseña actual correcta: cambia la contraseña y reemite tokens', async () => {
    mocks.findUser.mockResolvedValue(dbUser())

    const response = await postChangePassword({ newPassword: NEW_PASSWORD, currentPassword: CURRENT_PASSWORD }, 'good-refresh')

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ accessToken: 'new-access' })
    expect(mocks.update).toHaveBeenCalled()
    // D-14: the new tokens carry the bumped session version.
    expect(mocks.signTokens).toHaveBeenCalledWith(expect.objectContaining({ pv: 1 }))
    expect(mocks.verifyToken).toHaveBeenCalledWith('good-refresh', 'refresh')
  })

  it('flujo mustChangePassword sin contraseña actual: permitido solo con esa bandera', async () => {
    mocks.findUser.mockResolvedValue(dbUser({ mustChangePassword: true }))

    const response = await postChangePassword({ newPassword: NEW_PASSWORD }, 'good-refresh')

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ accessToken: 'new-access' })
    expect(mocks.update).toHaveBeenCalled()
  })

  it('cookie de antes de un cambio de contraseña (versión distinta): 401 y sin cambio', async () => {
    mocks.findUser.mockResolvedValue(dbUser({ sessionVersion: 1 }))

    const response = await postChangePassword({ newPassword: NEW_PASSWORD, currentPassword: CURRENT_PASSWORD }, 'good-refresh')

    expect(response.statusCode).toBe(401)
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('contraseña actual: el sexto intento en 15 minutos da 429 aunque sea la correcta (límite por cuenta)', async () => {
    mocks.findUser.mockResolvedValue(dbUser({ id: 'user-brute' }))

    for (let i = 0; i < 5; i++) {
      const r = await postChangePassword({ newPassword: NEW_PASSWORD, currentPassword: 'Wrong-Pass9!' }, 'good-refresh-brute')
      expect(r.statusCode).toBe(400)
    }
    const blocked = await postChangePassword({ newPassword: NEW_PASSWORD, currentPassword: CURRENT_PASSWORD }, 'good-refresh-brute')
    expect(blocked.statusCode).toBe(429)
    expect(blocked.json().error).toMatch(/^Demasiados intentos con la contraseña actual\./)
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('sin cookie de sesión: 401', async () => {
    const response = await postChangePassword({ newPassword: NEW_PASSWORD })

    expect(response.statusCode).toBe(401)
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('cookie inválida o expirada: 401', async () => {
    const response = await postChangePassword({ newPassword: NEW_PASSWORD }, 'bad-refresh')

    expect(response.statusCode).toBe(401)
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('contraseña nueva débil: rechazada por el schema antes de tocar la sesión', async () => {
    const response = await postChangePassword({ newPassword: 'short' }, 'good-refresh')

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ error: 'Mínimo 8 caracteres' })
    expect(mocks.verifyToken).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('la contraseña nueva queda hasheada y verifica solo contra la nueva', async () => {
    mocks.findUser.mockResolvedValue(dbUser())
    let captured: Record<string, unknown> | undefined
    mocks.update.mockImplementation(() => ({
      set: (values: Record<string, unknown>) => { captured = values; return { where: mocks.updateWhere } },
    }))

    const response = await postChangePassword({ newPassword: NEW_PASSWORD, currentPassword: CURRENT_PASSWORD }, 'good-refresh')

    expect(response.statusCode).toBe(200)
    expect(captured).toMatchObject({ mustChangePassword: false })
    const hash = captured!.passwordHash as string
    expect(await bcrypt.compare(NEW_PASSWORD, hash)).toBe(true)
    expect(await bcrypt.compare(CURRENT_PASSWORD, hash)).toBe(false)
  })
})
