import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'
import { call, as, world } from './helpers'

// Usernames are unique per store without distinguishing case (migration 0046), have a format (no "@", 3-32 chars), and
// the login finds them without distinguishing case. Few logins on purpose: the API allows 30 per IP every 15 minutes and the whole suite shares them. Failed logins answer in Spanish without saying if the user exists.

const PLATFORM_KEY = process.env.E2E_PLATFORM_KEY ?? 'dev-platform-key-not-a-secret'
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://storehub:storehub@localhost:5432/storehub'
const PASSWORD = 'E2e-Test-Pass1!'
const sql = postgres(DATABASE_URL, { max: 1 })
const tag = Date.now().toString(36)
const mail = (n: string) => `${n}-${tag}@loyalty-test.invalid`
const slugs: string[] = []
const platform = (method: string, path: string, body?: unknown) => call(method, path, { headers: { 'x-platform-key': PLATFORM_KEY }, body })
const login = (slug: string, body: Record<string, string>) => call('POST', '/api/auth/login', { slug, body })

afterAll(async () => {
  for (const s of slugs) await sql`delete from tenants where slug = ${s}`
  await sql.end()
})

describe('usuario único por tienda, sin distinguir mayúsculas', () => {
  const { a, b } = world()
  const admin = () => as(a)
  let roleId = ''
  const created: string[] = []

  async function roleOf() {
    if (!roleId) roleId = (await admin().get('/api/admin/roles')).body.find((r: any) => r.name === 'cajero').id
    return roleId
  }
  const create = async (email: string, username: unknown) =>
    admin().post('/api/admin/users', { email, username, password: PASSWORD, roleId: await roleOf() })

  afterAll(async () => { for (const id of created) await sql`delete from users where id = ${id}` })

  it('crea un usuario y rechaza el mismo con otras mayúsculas (409, en español)', async () => {
    const u = `Caja${tag}`
    const ok = await create(mail('u1'), u)
    expect(ok.status).toBe(201)
    created.push(ok.body.id)
    for (const dup of [u, u.toLowerCase(), u.toUpperCase(), `  ${u}  `]) {
      const r = await create(mail('dup'), dup)
      expect(r.status, dup).toBe(409)
      expect(r.body.error).toMatch(/Ya existe un usuario/)
    }
    expect((await sql`select count(*)::int as n from users where tenant_id = ${a.id} and lower(username) = ${u.toLowerCase()}`)[0].n).toBe(1)
  })

  it('el mismo usuario en OTRA tienda sí se permite', async () => {
    const u = `Caja${tag}`
    const r = await as(b).post('/api/admin/users', { email: mail('other'), username: u, password: PASSWORD, roleId: (await as(b).get('/api/admin/roles')).body.find((x: any) => x.name === 'cajero').id })
    expect(r.status).toBe(201)
    await sql`delete from users where id = ${r.body.id}`
  })

  it('al editar: no se puede tomar el de otro (cualquier mayúscula), sí conservar el propio y cambiar solo las mayúsculas', async () => {
    const u1 = `Edit${tag}`
    const x = await create(mail('x'), u1); created.push(x.body.id)
    const y = await create(mail('y'), `otro${tag}`); created.push(y.body.id)
    const clash = await admin().put(`/api/admin/users/${y.body.id}`, { username: u1.toUpperCase() })
    expect(clash.status).toBe(409)
    expect(clash.body.error).toMatch(/Ya existe un usuario/)
    // Sending the own username back (what the edit form does) is fine, also with other case.
    expect((await admin().put(`/api/admin/users/${x.body.id}`, { username: u1, email: mail('x') })).status).toBe(200)
    const recase = await admin().put(`/api/admin/users/${x.body.id}`, { username: u1.toLowerCase() })
    expect(recase.status).toBe(200)
    expect(recase.body.username).toBe(u1.toLowerCase())
    // Clearing it is allowed (null does not collide).
    const clear = await admin().put(`/api/admin/users/${y.body.id}`, { username: '' })
    expect(clear.status).toBe(200)
    expect(clear.body.username).toBeNull()
    // Editing something else does not touch the username.
    expect((await admin().put(`/api/admin/users/${x.body.id}`, { mustChangePassword: false })).status).toBe(200)
  })

  it('formato: "@", muy corto, muy largo, espacios dentro, acentos → 400 al crear y al editar', async () => {
    const target = await create(mail('fmt'), `fmt${tag}`); created.push(target.body.id)
    for (const bad of ['a@b.com', '@jose', 'ab', 'x'.repeat(33), 'jose perez', 'josé', '.jose', 12345, ['a'], { a: 1 }]) {
      const c = await create(mail('bad'), bad)
      expect(c.status, JSON.stringify(bad)).toBe(400)
      expect(c.body.error).toMatch(/usuario|Usuario/)
      const e = await admin().put(`/api/admin/users/${target.body.id}`, { username: bad })
      expect(e.status, `PUT ${JSON.stringify(bad)}`).toBe(400)
    }
    expect((await sql`select username from users where id = ${target.body.id}`)[0].username).toBe(`fmt${tag}`)
  })

  it('una cuenta existente que no cumple la regla sigue entrando y se puede editar sin cambiar su usuario', async () => {
    const r = await create(mail('legacy'), `legacy${tag}`); created.push(r.body.id)
    const legacy = `Old User@${tag}` // would be refused today (space and "@"): written straight in the DB like an old account
    await sql`update users set username = ${legacy}, must_change_password = false where id = ${r.body.id}`
    const l = await login(a.slug, { username: legacy.toUpperCase(), password: PASSWORD })
    expect(l.status).toBe(200)
    expect((await admin().put(`/api/admin/users/${r.body.id}`, { username: legacy, roleId: await roleOf() })).status).toBe(200)
    expect((await admin().put(`/api/admin/users/${r.body.id}`, { username: `${legacy}x` })).status).toBe(400)
  })

  it('la base lo impide aunque se salte la validación del API (índice único parcial)', async () => {
    const r = await create(mail('db'), `Db${tag}`); created.push(r.body.id)
    const row = (await sql`select role_id from users where id = ${r.body.id}`)[0]
    await expect(sql`insert into users (tenant_id, email, username, password_hash, role_id) values (${a.id}, ${mail('db2')}, ${`dB${tag}`}, 'x', ${row.role_id})`)
      .rejects.toMatchObject({ code: '23505', constraint_name: 'users_tenant_username_lower_unique' })
    // Several users without username are fine (NULL is not indexed).
    for (const n of ['n1', 'n2']) {
      const u = await create(mail(n), undefined); expect(u.status).toBe(201); created.push(u.body.id)
      expect(u.body.username).toBeNull()
    }
  })

  it('carrera: dos altas simultáneas del mismo usuario → una 201 y otra 409 (no 500)', async () => {
    const u = `Race${tag}`
    const rs = await Promise.all([create(mail('r1'), u), create(mail('r2'), u.toUpperCase()), create(mail('r3'), u.toLowerCase())])
    for (const r of rs) if (r.status === 201) created.push(r.body.id)
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409])
  })
})

describe('login por usuario o por correo', () => {
  const { a } = world()
  const username = `Login${tag}`
  const email = mail('login')
  let userId = ''

  it('prepara el usuario', async () => {
    const roles = (await as(a).get('/api/admin/roles')).body
    const r = await as(a).post('/api/admin/users', { email, username, password: PASSWORD, roleId: roles.find((x: any) => x.name === 'cajero').id })
    expect(r.status).toBe(201)
    userId = r.body.id
  })
  afterAll(async () => { if (userId) await sql`delete from users where id = ${userId}` })

  it('entra con el usuario escrito con otras mayúsculas', async () => {
    for (const u of [username.toUpperCase()]) {
      const r = await login(a.slug, { username: u, password: PASSWORD })
      expect(r.status, u).toBe(200)
      expect(r.body.accessToken).toBeTruthy()
    }
    // Login with the email: every store of global-setup.ts already does it.
  })

  it('el correo se compara EXACTO (como hasta hoy): con otras mayúsculas no entra', async () => {
    expect((await login(a.slug, { email: email.toUpperCase(), password: PASSWORD })).status).toBe(401)
  })

  it('fallo: mismo 401 y mismo mensaje en español para contraseña mala y usuario inexistente', async () => {
    const bodies = [
      await login(a.slug, { username, password: 'mala-contraseña' }),
      await login(a.slug, { username: `noexiste${tag}`, password: PASSWORD }),
    ]
    for (const r of bodies) {
      expect(r.status).toBe(401)
      expect(r.body).toEqual({ error: 'Usuario o contraseña incorrectos' })
    }
  })
})

describe('alta desde plataforma con usuario del administrador', () => {
  const mk = async (suffix: string, extra: Record<string, unknown>) => {
    const slug = `e2e-uname-${tag}-${suffix}`
    slugs.push(slug)
    const r = await platform('POST', '/api/platform/tenants', { name: `Usuarios ${suffix}`, slug, adminEmail: `own@${slug}.invalid`, adminPassword: PASSWORD, products: ['loyalty'], ...extra })
    return { slug, r }
  }

  it('sin adminUsername el usuario es "admin"', async () => {
    const { slug, r } = await mk('d', {})
    expect(r.status).toBe(201)
    expect(r.body.admin).toMatchObject({ email: `own@${slug}.invalid`, username: 'admin' })
    // Login with "ADMIN" on a store created from the panel: scripts/browser-loyalty-only.mjs (login budget, see top).
    expect((await sql`select username from users where tenant_id = ${r.body.tenant.id}`)[0].username).toBe('admin')
    // Logging in with the email is what every e2e store setup already does (global-setup.ts); not repeated: login budget.
  })

  it('con adminUsername propio lo guarda; en blanco usa "admin"', async () => {
    const x = await mk('c', { adminUsername: '  Dueno.Cafe  ' })
    expect(x.r.status).toBe(201)
    expect(x.r.body.admin.username).toBe('Dueno.Cafe')
    expect((await sql`select username from users where tenant_id = ${x.r.body.tenant.id}`)[0].username).toBe('Dueno.Cafe')
    const y = await mk('b', { adminUsername: '   ' })
    expect(y.r.body.admin.username).toBe('admin')
  })

  it('usuario inválido: 400 y no se crea la tienda', async () => {
    for (const [i, bad] of ['a@b.com', 'ab', 'con espacio', 7].entries()) {
      const { slug, r } = await mk(`bad${i}`, { adminUsername: bad })
      expect(r.status, String(bad)).toBe(400)
      expect((await sql`select id from tenants where slug = ${slug}`).length).toBe(0)
    }
  })
})
