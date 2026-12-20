// Browser pass for SE-3 (forced password change enforced by the API) against the local Docker Compose stack with the
// PRODUCTION images: an admin creates a user, that user logs in, is sent to the change screen, cannot reach the panel
// by URL, changes the password and lands on the panel without a "Cargando..." loop. Also: a user with a session already
// open who is flagged by an admin is sent to the change screen on the next request (the API answers 403 must_change_password).
//
//   WEB_URL=http://demo-cafe.localhost:44509 API_URL=http://localhost:44503 WEB_UPSTREAM_PORT=44504 PG_CONTAINER=storehub-l12-postgres-1 node scripts/browser-must-change-password.mjs
// Same local proxy and cleanup as scripts/browser-session-version.mjs (own store e2e-ui-mcp-*, users @*.invalid; localhost only).
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')
const WEB = process.env.WEB_URL ?? 'http://demo-cafe.localhost:44509'
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 44504)
const API = process.env.API_URL ?? 'http://localhost:44503'
const PG = process.env.PG_CONTAINER ?? 'storehub-l12-postgres-1'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
for (const u of [WEB, API]) if (!new URL(u).hostname.endsWith('localhost') && new URL(u).hostname !== '127.0.0.1') throw new Error('Only localhost')

const PASSWORD = 'E2e-Test-Pass1!'
const NEW_PASSWORD = 'E2e-New-Pass1!'
const slug = `e2e-ui-mcp-${Date.now().toString(36)}`
const adminEmail = `admin@${slug}.invalid`
const cashierEmail = `cashier@${slug}.invalid`
const newUserEmail = `nuevo@${slug}.invalid`
const TEMP_PASSWORD = 'E2e-Temp-Pass1!'
const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const assert = (c, m) => { if (!c) throw new Error(m) }
async function api(method, path, { token, body, platform } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-tenant-slug': slug, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(platform ? { 'x-platform-key': PLATFORM_KEY } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  try { return { status: res.status, body: text ? JSON.parse(text) : null } } catch { return { status: res.status, body: text } }
}
const psql = (q) => execFileSync('docker', ['exec', PG, 'psql', '-U', 'storehub', '-At', '-c', q]).toString().trim()
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name}`) }
  catch (e) { results.push({ name, ok: false }); console.log(`  ✗ ${name}\n      ${String(e?.message ?? e).split('\n')[0]}`) }
}
const bodyText = (p) => p.evaluate(() => document.body.innerText)
async function clickText(page, text, tag = 'button') {
  const h = await page.evaluateHandle((t, tag) => [...document.querySelectorAll(tag)].find((e) => !e.disabled && e.textContent.includes(t) && e.offsetParent !== null), text, tag)
  const el = h.asElement(); if (!el) throw new Error(`No hay <${tag}> con "${text}". Texto: ${(await bodyText(page)).replace(/\s+/g, ' ').slice(0, 200)}`)
  await el.click()
}
async function typeInto(page, sel, value) { await page.waitForSelector(sel, { timeout: 8000 }); await page.$eval(sel, (e) => { e.focus(); e.select() }); await page.keyboard.press('Backspace'); await page.type(sel, value) }
async function login(page, email, password = PASSWORD) {
  await page.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
  await typeInto(page, 'input[type="text"]', email)
  await typeInto(page, 'input[type="password"]', password)
  await clickText(page, 'Entrar')
  await page.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 15000 })
  await sleep(800)
}
async function notStuck(page, label) {
  await sleep(1800)
  const t = await bodyText(page)
  assert(!t.includes('Cargando...'), `${label}: se quedó en "Cargando..."`)
  assert(!/Application error|Internal Server Error/i.test(t), `${label}: página de error`)
}
async function expectLogin(page, label) {
  await page.waitForFunction(() => location.pathname.endsWith('/login'), { timeout: 15000 }).catch(() => { throw new Error(`${label}: no llegó al login (${page.url()})`) })
  await sleep(500)
  assert(!(await bodyText(page)).includes('Cargando...'), `${label}: Cargando... en el login`)
}
const refreshStatus = (page) => page.evaluate(async (api) => (await fetch(`${api}/api/auth/refresh`, { method: 'POST', credentials: 'include' })).status, API.replace('localhost', 'demo-cafe.localhost'))

const proxy = http.createServer((req, resp) => {
  const toApi = req.url.startsWith('/api/')
  const up = http.request({ host: '127.0.0.1', port: toApi ? Number(new URL(API).port) : WEB_UPSTREAM, method: req.method, path: req.url, headers: req.headers }, (r) => { resp.writeHead(r.statusCode, r.headers); r.pipe(resp) })
  up.on('error', () => { resp.statusCode = 502; resp.end() })
  req.pipe(up)
})
await new Promise((r) => proxy.listen(Number(new URL(WEB).port), '127.0.0.1', r))
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
const device = async () => { const ctx = await browser.createBrowserContext(); const page = await ctx.newPage(); await page.setViewport({ width: 1280, height: 800 }); return { ctx, page } }
const onChangeScreen = (page) => page.waitForFunction(() => location.pathname.endsWith('/change-password'), { timeout: 15000 })
  .catch(() => { throw new Error(`no llegó a la pantalla de cambio (${page.url()})`) })
let tenantId = ''
try {
  const t = await api('POST', '/api/platform/tenants', { platform: true, body: { name: 'E2E UI Cambio', slug, adminEmail, adminPassword: PASSWORD } })
  assert(t.status === 201 || t.status === 200, `crear tienda ${t.status}`)
  tenantId = t.body.tenant.id
  await api('PUT', `/api/platform/tenants/${tenantId}`, { platform: true, body: { loyaltyEnabled: true } })
  psql(`update users set must_change_password=false where tenant_id='${tenantId}'`)
  const adminToken = (await api('POST', '/api/auth/login', { body: { email: adminEmail, password: PASSWORD } })).body.accessToken
  const roles = (await api('GET', '/api/admin/roles', { token: adminToken })).body
  const created = await api('POST', '/api/admin/users', { token: adminToken, body: { email: newUserEmail, password: TEMP_PASSWORD, roleId: roles.find((r) => r.name === 'administrador').id } })
  assert(created.status === 201, `crear usuario ${created.status}`)
  assert(psql(`select must_change_password from users where email='${newUserEmail}'`) === 't', 'el usuario nuevo no quedó con cambio pendiente')

  const N = await device()
  console.log('Navegador:')
  await step('el usuario nuevo entra y llega a la pantalla de cambio de contraseña', async () => {
    await N.page.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
    await typeInto(N.page, 'input[type="text"]', newUserEmail)
    await typeInto(N.page, 'input[type="password"]', TEMP_PASSWORD)
    await clickText(N.page, 'Entrar')
    await onChangeScreen(N.page)
    assert((await bodyText(N.page)).includes('Cambiar contraseña'), 'no se ve la pantalla de cambio')
  })
  await step('por URL no puede abrir el panel, el punto de venta ni usuarios: vuelve a la pantalla de cambio', async () => {
    for (const p of ['', '/pos', '/users', '/settings', '/loyalty']) {
      await N.page.goto(`${WEB}/t/${slug}/admin${p}`, { waitUntil: 'networkidle2' })
      await onChangeScreen(N.page)
      const t = await bodyText(N.page)
      assert(t.includes('Cambiar contraseña') && !t.includes('Cerrar sesión'), `el panel se mostró en ${p || '/'}`)
    }
  })
  await step('con la contraseña nueva guarda y llega al panel sin quedarse en "Cargando..."', async () => {
    const news = await N.page.$$('input[autocomplete="new-password"]')
    await news[0].type(NEW_PASSWORD); await news[1].type(NEW_PASSWORD)
    await clickText(N.page, 'Guardar contraseña')
    await N.page.waitForFunction(() => !location.pathname.endsWith('/change-password'), { timeout: 15000 })
    await notStuck(N.page, 'panel tras el cambio')
    assert((await bodyText(N.page)).includes('Cerrar sesión'), 'no se ve el panel')
    assert(psql(`select must_change_password from users where email='${newUserEmail}'`) === 'f', 'la bandera sigue encendida')
  })
  await step('cada sección del menú abre y recarga sin "Cargando..."', async () => {
    const links = await N.page.evaluate((s) => [...new Set([...document.querySelectorAll('aside a, nav a')].map((a) => a.getAttribute('href')).filter((h) => h && h.startsWith(`/t/${s}/admin`)))], slug)
    assert(links.length > 2, `pocos enlaces: ${links.length}`)
    for (const href of links) { await N.page.goto(`${WEB}${href}`, { waitUntil: 'networkidle2' }); await notStuck(N.page, `abrir ${href}`) }
  })
  await step('con la sesión abierta, si un administrador marca el cambio, la siguiente petición lleva a la pantalla de cambio', async () => {
    await N.page.goto(`${WEB}/t/${slug}/admin/users`, { waitUntil: 'networkidle2' }); await notStuck(N.page, 'usuarios')
    psql(`update users set must_change_password=true where email='${newUserEmail}'`)
    await N.page.reload({ waitUntil: 'networkidle2' })
    await onChangeScreen(N.page)
    assert((await bodyText(N.page)).includes('Cambiar contraseña'), 'no se ve la pantalla de cambio')
    const news = await N.page.$$('input[autocomplete="new-password"]')
    await news[0].type(TEMP_PASSWORD); await news[1].type(TEMP_PASSWORD)
    await clickText(N.page, 'Guardar contraseña')
    await N.page.waitForFunction(() => !location.pathname.endsWith('/change-password'), { timeout: 15000 })
    await notStuck(N.page, 'panel tras el segundo cambio')
  })
  await N.ctx.close()
} finally {
  await browser.close(); proxy.close()
  if (tenantId) await api('DELETE', `/api/platform/tenants/${tenantId}`, { platform: true }).catch(() => {})
}
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} pasos correctos`)
process.exit(failed.length ? 1 : 0)
