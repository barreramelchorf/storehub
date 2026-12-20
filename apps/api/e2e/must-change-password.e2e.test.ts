import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'
import { SignJWT } from 'jose'
import { API_URL, as, call, world, type Store } from './helpers'

// SE-3 / SEC-022: the forced password change is enforced by the API (not only by the browser), a deactivated user
// cannot change a password or get tokens, and the current-password check has an attempt limit.
// Logins are limited per IP (the compose file raises the limit for local runs); still, most "devices" here are
// tokens signed with the real secret, exactly like `signTokens`, and the server verifies them for real.

const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const sql = postgres(DATABASE_URL, { max: 1 })
const PASSWORD = 'E2e-Test-Pass1!'
const NEW_PASSWORD = 'E2e-New-Pass1!'
const jwtSecret = new TextEncoder().encode(process.env.E2E_JWT_SECRET ?? 'dev-secret-change-in-production')
const CODE = 'must_change_password'
let counter = 0

afterAll(async () => { await sql.end() })

async function createUser(store: Store, roleName = 'cajero') {
  counter += 1
  const email = `mcp-${Date.now().toString(36)}-${counter}@loyalty-test.invalid`
  const roles = (await as(store).get('/api/admin/roles')).body as any[]
  const role = roles.find(r => r.name === roleName)
  const res = await as(store).post('/api/admin/users', { email, password: PASSWORD, roleId: role.id })
  expect([200, 201]).toContain(res.status)
  return { email, id: res.body.id as string }
}

async function login(store: Store, email: string, password = PASSWORD) {
  const res = await fetch(`${API_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-slug': store.slug },
    body: JSON.stringify({ email, password }),
  })
  const body: any = await res.json().catch(() => null)
  return { status: res.status, body, token: body?.accessToken as string, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0] }
}

async function device(store: Store, userId: string, claimMustChange = false) {
  const token = await new SignJWT({ userId, tenantId: store.id, permissions: [], mustChangePassword: claimMustChange, pv: 0, typ: 'access' })
    .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(jwtSecret)
  const refresh = await new SignJWT({ userId, tenantId: store.id, pv: 0, typ: 'refresh' })
    .setProtectedHeader({ alg: 'HS256' }).setJti(crypto.randomUUID()).setExpirationTime('7d').sign(jwtSecret)
  return { token, cookie: `refreshToken=${refresh}` }
}

async function authPost(store: Store, path: string, cookie: string, body: unknown = {}) {
  const res = await fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tenant-slug': store.slug, cookie },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

const sale = (store: Store, token: string) => call('POST', '/api/admin/sales', {
  slug: store.slug, token,
  body: { items: [{ productId: store.plainProductId, quantity: 1, unitPrice: 40 }], paymentMethod: 'cash' },
})
const get = (store: Store, token: string, path: string) => call('GET', path, { slug: store.slug, token })
const setFlag = (id: string, value: boolean) => sql`update users set must_change_password = ${value} where id = ${id}`

describe('cambio de contraseña obligatorio (SE-3)', () => {
  it('un usuario nuevo con la bandera: 403 con código en ventas y rutas admin; solo puede cambiar la contraseña; después todo funciona', async () => {
    const store = world().a
    const { email } = await createUser(store)
    const first = await login(store, email)
    expect(first.status).toBe(200)
    expect(first.body.mustChangePassword).toBe(true)

    for (const r of [
      await sale(store, first.token),
      await get(store, first.token, '/api/admin/products'),
      await get(store, first.token, '/api/admin/sales'),
      await get(store, first.token, '/api/admin/users'),
      await get(store, first.token, '/api/admin/settings'),
    ]) {
      expect(r.status).toBe(403)
      expect(r.body).toEqual({ error: 'Debes cambiar tu contraseña antes de continuar.', code: CODE })
    }
    // What the change screen needs.
    expect((await get(store, first.token, '/api/admin/profile')).status).toBe(200)
    expect((await get(store, first.token, '/api/public/info')).status).toBe(200)
    expect((await authPost(store, '/api/auth/refresh', first.cookie)).status).toBe(200)

    const change = await authPost(store, '/api/auth/change-password', first.cookie, { newPassword: NEW_PASSWORD })
    expect(change.status).toBe(200)
    const claims = JSON.parse(Buffer.from(change.body.accessToken.split('.')[1], 'base64url').toString())
    expect(claims.mustChangePassword).toBe(false)

    expect((await sale(store, change.body.accessToken)).status).toBe(201)
    expect((await get(store, change.body.accessToken, '/api/admin/products')).status).toBe(200)
    const again = await login(store, email, NEW_PASSWORD)
    expect(again.status).toBe(200)
    expect(again.body.mustChangePassword).toBe(false)
  })

  it('el servidor lee la bandera de la base de datos: un token que dice «sin cambio pendiente» no la evita', async () => {
    const store = world().a
    const { id } = await createUser(store)
    const d = await device(store, id, false)
    expect((await sale(store, d.token)).status).toBe(403)
    expect((await get(store, d.token, '/api/admin/profile')).status).toBe(200)
  })

  it('un administrador que marca a un usuario con sesión abierta lo obliga en su siguiente petición; con el cambio vuelve', async () => {
    const store = world().a
    const { id } = await createUser(store)
    await setFlag(id, false)
    const d = await device(store, id)
    expect((await get(store, d.token, '/api/admin/products')).status).toBe(200)

    expect((await as(store).put(`/api/admin/users/${id}`, { mustChangePassword: true })).status).toBe(200)
    const blocked = await get(store, d.token, '/api/admin/products')
    expect(blocked.status).toBe(403)
    expect(blocked.body.code).toBe(CODE)

    // The cookie flow does not ask for the current password while the flag is on.
    const change = await authPost(store, '/api/auth/change-password', d.cookie, { newPassword: NEW_PASSWORD })
    expect(change.status).toBe(200)
    expect((await get(store, change.body.accessToken, '/api/admin/products')).status).toBe(200)
  })

  it('con la bandera también se puede cambiar la contraseña desde el perfil (con la actual) y se levanta el bloqueo', async () => {
    const store = world().a
    const { id } = await createUser(store)
    const d = await device(store, id)
    expect((await get(store, d.token, '/api/admin/products')).status).toBe(403)
    const change = await call('PUT', '/api/admin/profile/password', {
      slug: store.slug, token: d.token, body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
    })
    expect(change.status).toBe(200)
    expect((await get(store, change.body.accessToken, '/api/admin/products')).status).toBe(200)
  })

  it('un administrador también queda bloqueado: no depende del rol', async () => {
    const store = world().a
    const { id } = await createUser(store, 'administrador')
    const d = await device(store, id)
    for (const path of ['/api/admin/users', '/api/admin/settings', '/api/admin/audit']) {
      const r = await get(store, d.token, path)
      expect(r.status).toBe(403)
      expect(r.body.code).toBe(CODE)
    }
  })
})

describe('usuario desactivado (SE-3)', () => {
  it('desactivado en la base (sin subir la versión de sesión): renovar y cambiar contraseña desde la cookie dan 401 y nada cambia', async () => {
    const store = world().a
    const { id, email } = await createUser(store)
    await setFlag(id, false)
    const d = await device(store, id)
    expect((await authPost(store, '/api/auth/refresh', d.cookie)).status).toBe(200)

    await sql`update users set active = false where id = ${id}`
    expect((await authPost(store, '/api/auth/refresh', d.cookie)).status).toBe(401)
    const change = await authPost(store, '/api/auth/change-password', d.cookie, { newPassword: NEW_PASSWORD, currentPassword: PASSWORD })
    expect(change.status).toBe(401)
    expect((await get(store, d.token, '/api/admin/profile')).status).toBe(401)
    const put = await call('PUT', '/api/admin/profile/password', {
      slug: store.slug, token: d.token, body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
    })
    expect(put.status).toBe(401)

    // The password did not change and login is refused for an inactive user.
    const [row] = await sql`select password_hash from users where id = ${id}`
    expect(row.password_hash).toBeTruthy()
    expect((await login(store, email)).status).toBe(401)
    await sql`update users set active = true where id = ${id}`
    expect((await login(store, email)).status).toBe(200) // old password still the one that works
  })

  it('una cookie de otra tienda no cambia la contraseña en esta', async () => {
    const { a, b } = world()
    const { id } = await createUser(a)
    await setFlag(id, false)
    const d = await device(a, id)
    const r = await authPost(b, '/api/auth/change-password', d.cookie, { newPassword: NEW_PASSWORD, currentPassword: PASSWORD })
    expect(r.status).toBe(401)
    expect((await authPost(a, '/api/auth/change-password', d.cookie, { newPassword: NEW_PASSWORD, currentPassword: 'Wrong-Pass9!' })).status).toBe(400)
  })
})

describe('intentos de contraseña actual (SE-3)', () => {
  it('cambio por cookie: 5 intentos malos y el sexto se limita, aunque sea la contraseña correcta', async () => {
    const store = world().a
    const { id } = await createUser(store)
    await setFlag(id, false)
    const d = await device(store, id)
    for (let i = 0; i < 5; i++) {
      const r = await authPost(store, '/api/auth/change-password', d.cookie, { newPassword: NEW_PASSWORD, currentPassword: `Wrong-Pass${i}!` })
      expect(r.status).toBe(400)
    }
    const blocked = await authPost(store, '/api/auth/change-password', d.cookie, { newPassword: NEW_PASSWORD, currentPassword: PASSWORD })
    expect(blocked.status).toBe(429)
    expect(blocked.body.error).toMatch(/^Demasiados intentos con la contraseña actual\./)
    const [row] = await sql`select must_change_password from users where id = ${id}`
    expect(row.must_change_password).toBe(false)
  })

  it('el perfil comparte el contador: intentos por una ruta y por la otra suman', async () => {
    const store = world().a
    const { id } = await createUser(store)
    await setFlag(id, false)
    const d = await device(store, id)
    const viaProfile = (currentPassword: string) => call('PUT', '/api/admin/profile/password', {
      slug: store.slug, token: d.token, body: { currentPassword, newPassword: NEW_PASSWORD },
    })
    for (let i = 0; i < 3; i++) expect((await viaProfile(`Wrong-Pass${i}!`)).status).toBe(400)
    for (let i = 0; i < 2; i++) {
      expect((await authPost(store, '/api/auth/change-password', d.cookie, { newPassword: NEW_PASSWORD, currentPassword: `Wrong-Pass${i}!` })).status).toBe(400)
    }
    expect((await viaProfile(PASSWORD)).status).toBe(429)
  })

  it('el límite es por cuenta: otro usuario no se ve afectado', async () => {
    const store = world().a
    const { id } = await createUser(store)
    await setFlag(id, false)
    const d = await device(store, id)
    const ok = await authPost(store, '/api/auth/change-password', d.cookie, { newPassword: NEW_PASSWORD, currentPassword: PASSWORD })
    expect(ok.status).toBe(200)
  })
})
