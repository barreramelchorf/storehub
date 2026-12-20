import { describe, it, expect } from 'vitest'
import { SignJWT } from 'jose'
import { API_URL, as, call, world, settleUsers, type Store } from './helpers'

// SEC-015 / D-14: session version (`pv`) and token types. HTTP against the production image, real database and Redis.
// Logins are limited per IP (30 / 15 min) and the whole e2e suite is close to that limit, so only the flows where the
// login itself matters use a real login. Other "devices" get tokens signed with the real secret, exactly like
// `signTokens` (typ + pv, a new user is at version 0); the server still verifies them for real, so the checks under test
// (type, signature, version, deny list) are the production ones.

const PASSWORD = 'E2e-Test-Pass1!'
const NEW_PASSWORD = 'E2e-New-Pass1!'
const jwtSecret = new TextEncoder().encode(process.env.E2E_JWT_SECRET ?? 'dev-secret-change-in-production')
let counter = 0

async function createUser(store: Store, roleName = 'cajero') {
  counter += 1
  const email = `sess-${Date.now().toString(36)}-${counter}@loyalty-test.invalid`
  const roles = (await as(store).get('/api/admin/roles')).body as any[]
  const role = roles.find(r => r.name === roleName)
  const res = await as(store).post('/api/admin/users', { email, password: PASSWORD, roleId: role.id })
  expect([200, 201]).toContain(res.status)
  return { email, id: res.body.id as string }
}

interface Device { token: string; cookie: string }

async function login(store: Store, email: string, password = PASSWORD): Promise<Device> {
  const res = await fetch(`${API_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-slug': store.slug },
    body: JSON.stringify({ email, password }),
  })
  expect(res.status).toBe(200)
  const body: any = await res.json()
  return { token: body.accessToken, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0] }
}

/** A second/third device without spending a login (see the note at the top). New users are at session version 0. */
async function forgedDevice(store: Store, userId: string, pv = 0): Promise<Device> {
  const access = await new SignJWT({ userId, tenantId: store.id, permissions: [], mustChangePassword: false, pv, typ: 'access' })
    .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(jwtSecret)
  const refreshTok = await new SignJWT({ userId, tenantId: store.id, pv, typ: 'refresh' })
    .setProtectedHeader({ alg: 'HS256' }).setJti(crypto.randomUUID()).setExpirationTime('7d').sign(jwtSecret)
  return { token: access, cookie: `refreshToken=${refreshTok}` }
}

/** POST to an /api/auth route the way the browser does: with the refresh cookie. */
async function authPost(store: Store, path: string, cookie: string, body: unknown = {}) {
  const res = await fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-slug': store.slug, ...(cookie && { cookie }) },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => null), setCookie: res.headers.get('set-cookie') ?? '' }
}

const refresh = (store: Store, d: { cookie: string }) => authPost(store, '/api/auth/refresh', d.cookie)
const profile = (store: Store, token: string) => call('GET', '/api/admin/profile', { slug: store.slug, token })
const cookieValue = (c: string) => c.split('=')[1]

describe('tipos de token', () => {
  it('el token de renovación como Bearer da 401; el de acceso como cookie de renovación da 401; la renovación normal funciona', async () => {
    const store = world().a
    const { email } = await createUser(store)
    const d = await login(store, email)

    expect((await profile(store, d.token)).status).toBe(200)
    expect((await profile(store, cookieValue(d.cookie))).status).toBe(401)

    const accessAsCookie = await refresh(store, { cookie: `refreshToken=${d.token}` })
    expect(accessAsCookie.status).toBe(401)

    const ok = await refresh(store, d)
    expect(ok.status).toBe(200)
    expect((await profile(store, ok.body.accessToken)).status).toBe(200)
    // Refreshing does not rotate the cookie: the session keeps its original end date.
    expect(ok.setCookie).toBe('')
    // And the same cookie keeps working for the next refresh (the cash register refreshes every hour).
    expect((await refresh(store, d)).status).toBe(200)
  })

  it('tokens de antes del despliegue (sin typ ni pv): se aceptan una vez por su tipo, la cookie se cambia sin alargar su vencimiento', async () => {
    const store = world().a
    const { email, id } = await createUser(store)
    const exp = Math.floor(Date.now() / 1000) + 3 * 24 * 3600
    const legacyRefresh = await new SignJWT({ userId: id, tenantId: store.id })
      .setProtectedHeader({ alg: 'HS256' }).setExpirationTime(exp).sign(jwtSecret)
    const legacyAccess = await new SignJWT({ userId: id, tenantId: store.id, permissions: ['sales.create'], mustChangePassword: false })
      .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(jwtSecret)

    expect((await profile(store, legacyAccess)).status).toBe(200)
    expect((await profile(store, legacyRefresh)).status).toBe(401) // old refresh as Bearer
    expect((await refresh(store, { cookie: `refreshToken=${legacyAccess}` })).status).toBe(401) // old access as cookie

    const r = await refresh(store, { cookie: `refreshToken=${legacyRefresh}` })
    expect(r.status).toBe(200)
    expect((await profile(store, r.body.accessToken)).status).toBe(200)
    const upgraded = r.setCookie.split(';')[0].split('=')[1]
    const claims = JSON.parse(Buffer.from(upgraded.split('.')[1], 'base64url').toString())
    expect(claims).toMatchObject({ typ: 'refresh', pv: 0 })
    expect(claims.exp).toBe(exp)

    // A password reset still ends the old tokens: they count as version 0.
    const reset = await as(store).put(`/api/admin/users/${id}`, { password: NEW_PASSWORD })
    expect(reset.status).toBe(200)
    expect((await profile(store, legacyAccess)).status).toBe(401)
    expect((await refresh(store, { cookie: `refreshToken=${legacyRefresh}` })).status).toBe(401)
  })
})

describe('cerrar sesión en un dispositivo y en todos', () => {
  it('cerrar sesión en el dispositivo 1 no cierra el 2; "cerrar todas" cierra los demás y este', async () => {
    const store = world().a
    const { email, id } = await createUser(store)
    const d1 = await login(store, email)
    const d2 = await login(store, email)
    const d3 = await forgedDevice(store, id)

    const out = await authPost(store, '/api/auth/logout', d1.cookie)
    expect(out.status).toBe(200)
    expect(out.setCookie).toContain('refreshToken=;')
    // The stolen copy of device 1's cookie is dead too (server side deny list).
    expect((await refresh(store, d1)).status).toBe(401)
    expect((await refresh(store, d2)).status).toBe(200)
    expect((await profile(store, d2.token)).status).toBe(200)

    const all = await call('POST', '/api/admin/profile/logout-all', { slug: store.slug, token: d2.token, body: {} })
    expect(all.status).toBe(200)
    for (const d of [d2, d3]) {
      expect((await profile(store, d.token)).status).toBe(401)
      expect((await refresh(store, d)).status).toBe(401)
    }
  })

  it('"cerrar todas" exige sesión', async () => {
    const res = await call('POST', '/api/admin/profile/logout-all', { slug: world().a.slug, body: {} })
    expect(res.status).toBe(401)
  })
})

describe('cambio y restablecimiento de contraseña, desactivación', () => {
  it('cambiar la contraseña desde el perfil termina las demás sesiones y deja viva la de este dispositivo', async () => {
    const store = world().a
    const { email, id } = await createUser(store)
    const d1 = await login(store, email)
    const d2 = await forgedDevice(store, id)

    const change = await call('PUT', '/api/admin/profile/password', {
      slug: store.slug, token: d1.token, body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
    })
    expect(change.status).toBe(200)
    expect(change.body.accessToken).toBeTruthy()
    const newCookie = change.headers.get('set-cookie')!.split(';')[0]

    expect((await profile(store, d1.token)).status).toBe(401)
    expect((await profile(store, d2.token)).status).toBe(401)
    expect((await refresh(store, d1)).status).toBe(401)
    expect((await refresh(store, d2)).status).toBe(401)
    // The cookie from before the change cannot be used to change the password again (SE-1 attack chain, step 3).
    const replay = await authPost(store, '/api/auth/change-password', d2.cookie, { newPassword: 'E2e-Attack-Pass1!', currentPassword: PASSWORD })
    expect(replay.status).toBe(401)

    expect((await profile(store, change.body.accessToken)).status).toBe(200)
    expect((await refresh(store, { cookie: newCookie })).status).toBe(200)
  })

  it('el cambio de contraseña obligatorio (cookie) también termina las sesiones viejas', async () => {
    const store = world().a
    const { email, id } = await createUser(store)
    const d1 = await login(store, email)
    const d2 = await forgedDevice(store, id)
    const change = await authPost(store, '/api/auth/change-password', d1.cookie, { newPassword: NEW_PASSWORD })
    expect(change.status).toBe(200)
    expect((await profile(store, d2.token)).status).toBe(401)
    expect((await refresh(store, d2)).status).toBe(401)
    expect((await profile(store, change.body.accessToken)).status).toBe(200)
  })

  it('el restablecimiento por un administrador termina las sesiones y la contraseña nueva entra', async () => {
    const store = world().a
    const { email, id } = await createUser(store)
    const d = await forgedDevice(store, id)
    const reset = await as(store).put(`/api/admin/users/${id}`, { password: NEW_PASSWORD, mustChangePassword: true })
    expect(reset.status).toBe(200)
    expect((await profile(store, d.token)).status).toBe(401)
    expect((await refresh(store, d)).status).toBe(401)
    const again = await login(store, email, NEW_PASSWORD)
    expect((await profile(store, again.token)).status).toBe(200)
  })

  it('editar a un usuario sin tocar la contraseña no cierra sus sesiones', async () => {
    const store = world().a
    const { id } = await createUser(store)
    const d = await forgedDevice(store, id)
    const roles = (await as(store).get('/api/admin/roles')).body as any[]
    const res = await as(store).put(`/api/admin/users/${id}`, { roleId: roles.find(r => r.name === 'cajero').id })
    expect(res.status).toBe(200)
    expect((await profile(store, d.token)).status).toBe(200)
    expect((await refresh(store, d)).status).toBe(200)
  })

  it('un administrador que cambia su propia contraseña desde Usuarios sigue con sesión', async () => {
    const store = world().a
    const { id, email } = await createUser(store, 'administrador')
    await settleUsers({ email }) // an admin editing users is past the forced change
    const d = await forgedDevice(store, id)
    const res = await call('PUT', `/api/admin/users/${id}`, { slug: store.slug, token: d.token, body: { password: NEW_PASSWORD } })
    expect(res.status).toBe(200)
    expect((await profile(store, res.body.accessToken)).status).toBe(200)
    expect((await refresh(store, { cookie: res.headers.get('set-cookie')!.split(';')[0] })).status).toBe(200)
    expect((await refresh(store, d)).status).toBe(401)
  })

  it('desactivar termina las sesiones y reactivar no las revive', async () => {
    const store = world().a
    const { id } = await createUser(store)
    const d = await forgedDevice(store, id)
    expect((await as(store).del(`/api/admin/users/${id}`)).status).toBe(200)
    expect((await profile(store, d.token)).status).toBe(401)
    expect((await refresh(store, d)).status).toBe(401)
    expect((await as(store).post(`/api/admin/users/${id}/reactivate`)).status).toBe(200)
    expect((await profile(store, d.token)).status).toBe(401)
    expect((await refresh(store, d)).status).toBe(401)
  })

  it('las sesiones de otro usuario de la misma tienda no se tocan', async () => {
    const store = world().a
    const a = await createUser(store)
    const b = await createUser(store)
    const db = await forgedDevice(store, b.id)
    await as(store).put(`/api/admin/users/${a.id}`, { password: NEW_PASSWORD })
    expect((await profile(store, db.token)).status).toBe(200)
    expect((await refresh(store, db)).status).toBe(200)
  })
})
