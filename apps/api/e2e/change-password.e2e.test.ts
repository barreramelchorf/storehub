import { describe, it, expect, beforeAll } from 'vitest'
import { API_URL, as, world, type Store } from './helpers'

const INITIAL_PASSWORD = 'E2e-Test-Pass1!'
const NEW_PASSWORD = 'E2e-New-Pass1!'
const NEW_PASSWORD_2 = 'E2e-New-Pass2!'
let counter = 0

// NOTE: logins are rate-limited per client IP (30 / 15 min), so this suite
// keeps them to a minimum: one shared "settled" user for the tests that need
// the flag already cleared, and one fresh user for the must-change flow.

// Creates a fresh user (mustChangePassword=true by default).
async function createUser(store: Store) {
  counter += 1
  const email = `pwd-${Date.now().toString(36)}-${counter}@loyalty-test.invalid`
  const roles = (await as(store).get('/api/admin/roles')).body as any[]
  const role = roles.find(r => r.name === 'cajero')
  const res = await as(store).post('/api/admin/users', { email, password: INITIAL_PASSWORD, roleId: role.id })
  expect([200, 201]).toContain(res.status)
  return email
}

async function login(store: Store, email: string, password: string) {
  const res = await fetch(`${API_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-slug': store.slug },
    body: JSON.stringify({ email, password }),
  })
  const body = await res.json().catch(() => null)
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]
  return { status: res.status, body, cookie }
}

async function changePassword(store: Store, cookie: string, body: Record<string, unknown>) {
  const res = await fetch(`${API_URL}/api/auth/change-password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-slug': store.slug, cookie },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

// Shared user already past the forced change (mustChangePassword=false). The
// tests below run in order and mutate this user's password: NEW_PASSWORD at
// setup, NEW_PASSWORD_2 after the "correct current password" test.
let settledEmail: string
let settledCookie: string

describe('change-password exige la contraseña actual (SEC-022)', () => {
  beforeAll(async () => {
    const store = world().a
    settledEmail = await createUser(store)
    const first = await login(store, settledEmail, INITIAL_PASSWORD)
    expect(first.status).toBe(200)
    expect(first.body.mustChangePassword).toBe(true)
    const change = await changePassword(store, first.cookie, { newPassword: NEW_PASSWORD })
    expect(change.status).toBe(200)
    const settled = await login(store, settledEmail, NEW_PASSWORD)
    expect(settled.status).toBe(200)
    expect(settled.body.mustChangePassword).toBe(false)
    settledCookie = settled.cookie
  })

  it('flujo mustChangePassword sin contraseña actual: permitido solo con esa bandera; la nueva entra y la vieja no', async () => {
    const store = world().a
    const email = await createUser(store)

    const first = await login(store, email, INITIAL_PASSWORD)
    expect(first.status).toBe(200)
    expect(first.body.mustChangePassword).toBe(true)
    expect(first.cookie).toContain('refreshToken=')

    const change = await changePassword(store, first.cookie, { newPassword: NEW_PASSWORD })
    expect(change.status).toBe(200)
    expect(change.body.accessToken).toBeTruthy()

    const withNew = await login(store, email, NEW_PASSWORD)
    expect(withNew.status).toBe(200)
    expect(withNew.body.mustChangePassword).toBe(false)

    const withOld = await login(store, email, INITIAL_PASSWORD)
    expect(withOld.status).toBe(401)
  })

  it('sin contraseña actual fuera del flujo obligatorio: rechazado y la contraseña no cambia', async () => {
    const store = world().a

    const change = await changePassword(store, settledCookie, { newPassword: NEW_PASSWORD_2 })
    expect(change.status).toBe(400)
    expect(change.body.error).toBe('Escribe tu contraseña actual.')

    const stillOld = await login(store, settledEmail, NEW_PASSWORD)
    expect(stillOld.status).toBe(200)
  })

  it('con la contraseña actual correcta: permitido; la nueva entra y la anterior no', async () => {
    const store = world().a

    const change = await changePassword(store, settledCookie, { newPassword: NEW_PASSWORD_2, currentPassword: NEW_PASSWORD })
    expect(change.status).toBe(200)

    const withNew = await login(store, settledEmail, NEW_PASSWORD_2)
    expect(withNew.status).toBe(200)
    settledCookie = withNew.cookie // the following test uses this session
    const withOld = await login(store, settledEmail, NEW_PASSWORD)
    expect(withOld.status).toBe(401)
  })

  it('con la contraseña actual incorrecta: rechazado y la contraseña no cambia', async () => {
    const store = world().a

    const change = await changePassword(store, settledCookie, { newPassword: NEW_PASSWORD, currentPassword: 'E2e-Wrong-Pass9!' })
    expect(change.status).toBe(400)
    expect(change.body.error).toBe('La contraseña actual no es correcta.')

    const unchanged = await login(store, settledEmail, NEW_PASSWORD_2)
    expect(unchanged.status).toBe(200)
  })
})
