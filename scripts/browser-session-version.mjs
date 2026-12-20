// Browser pass for SEC-015 (session version, token types, logout, "Cerrar todas mis sesiones") against the local Docker
// Compose stack with the PRODUCTION images. Not a replacement for the shared suite; AGENTS.md accepts a headless script.
//
//   npm i --prefix /tmp/pptr puppeteer-core            # once, outside the repo
//   WEB_URL=http://demo-cafe.localhost:44479 API_URL=http://localhost:44473 node scripts/browser-session-version.mjs
// In real deployments the ingress sends /api/* to the API and the rest to the web (the login page calls a relative
// /api/auth/login). Locally this script starts that small proxy on :44479 (-> web :44474, API :44473). The browser uses
// demo-cafe.localhost, the host Compose bakes into NEXT_PUBLIC_API_URL, so the refresh cookie also reaches the API port.
// Creates its own store (slug e2e-ui-sess-*, users @e2e-ui.invalid) and deletes it at the end. Only localhost.
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')
const WEB = process.env.WEB_URL ?? 'http://demo-cafe.localhost:44479'
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 44474)
const API = process.env.API_URL ?? 'http://localhost:44473'
const PG = process.env.PG_CONTAINER ?? 'storehub-l11-postgres-1'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
for (const u of [WEB, API]) if (!new URL(u).hostname.endsWith('localhost') && new URL(u).hostname !== '127.0.0.1') throw new Error('Only localhost')

const PASSWORD = 'E2e-Test-Pass1!'
const NEW_PASSWORD = 'E2e-New-Pass1!'
const slug = `e2e-ui-sess-${Date.now().toString(36)}`
const adminEmail = `admin@${slug}.invalid`
const cashierEmail = `cashier@${slug}.invalid`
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
let tenantId = ''
try {
  const t = await api('POST', '/api/platform/tenants', { platform: true, body: { name: 'E2E UI Sesiones', slug, adminEmail, adminPassword: PASSWORD } })
  assert(t.status === 201 || t.status === 200, `crear tienda ${t.status}`)
  tenantId = t.body.tenant.id
  await api('PUT', `/api/platform/tenants/${tenantId}`, { platform: true, body: { loyaltyEnabled: true } })
  // New users start with a pending password change, which the API enforces (SE-3): settle the store's admin first.
  psql(`update users set must_change_password=false where tenant_id='${tenantId}'`)
  const adminToken = (await api('POST', '/api/auth/login', { body: { email: adminEmail, password: PASSWORD } })).body.accessToken
  const roles = (await api('GET', '/api/admin/roles', { token: adminToken })).body
  await api('POST', '/api/admin/users', { token: adminToken, body: { email: cashierEmail, password: PASSWORD, roleId: roles.find((r) => r.name === 'cajero').id } })
  psql(`update users set must_change_password=false where tenant_id='${tenantId}'`)

  const A = await device(), B = await device()
  console.log('Navegador:')
  await step('dispositivo A y B inician sesión como el mismo usuario', async () => { await login(A.page, adminEmail); await login(B.page, adminEmail) })
  await step('cada sección del menú abre y recarga con la sesión abierta sin quedarse en "Cargando..."', async () => {
    const links = await A.page.evaluate((s) => [...new Set([...document.querySelectorAll('aside a, nav a')].map((a) => a.getAttribute('href')).filter((h) => h && h.startsWith(`/t/${s}/admin`)))], slug)
    assert(links.length > 2, `pocos enlaces: ${links.length}`)
    for (const href of links) { await A.page.goto(`${WEB}${href}`, { waitUntil: 'networkidle2' }); await notStuck(A.page, `abrir ${href}`); await A.page.reload({ waitUntil: 'networkidle2' }); await notStuck(A.page, `recargar ${href}`) }
  })
  await step('la renovación normal funciona (cookie de renovación)', async () => { assert((await refreshStatus(A.page)) === 200, 'refresh no dio 200') })
  await step('Cerrar sesión en B limpia la cookie y no cierra A', async () => {
    await clickText(B.page, 'Cerrar sesión'); await expectLogin(B.page, 'B tras cerrar sesión')
    assert((await refreshStatus(B.page)) === 401, 'la cookie de B sigue sirviendo')
    await A.page.reload({ waitUntil: 'networkidle2' }); await notStuck(A.page, 'A tras cerrar B')
    assert(!A.page.url().endsWith('/login'), 'A fue enviado al login')
  })
  await step('B vuelve a entrar; cambiar la contraseña en A deja a B en el login (sin "Cargando...") y A sigue', async () => {
    await login(B.page, adminEmail)
    await A.page.goto(`${WEB}/t/${slug}/admin/profile`, { waitUntil: 'networkidle2' })
    const inputs = await A.page.$$('input[type="password"], input[autocomplete="current-password"]')
    await A.page.type('input[autocomplete="current-password"]', PASSWORD)
    const news = await A.page.$$('input[autocomplete="new-password"]')
    await news[0].type(NEW_PASSWORD); await news[1].type(NEW_PASSWORD)
    await clickText(A.page, 'Cambiar contraseña')
    await A.page.waitForFunction(() => document.body.innerText.includes('Contraseña actualizada'), { timeout: 10000 })
    await A.page.reload({ waitUntil: 'networkidle2' }); await notStuck(A.page, 'A tras cambiar su contraseña')
    assert(!A.page.url().endsWith('/login'), 'A fue enviado al login')
    await B.page.reload({ waitUntil: 'networkidle2' }); await expectLogin(B.page, 'B tras el cambio')
  })
  await step('"Cerrar todas mis sesiones" cierra A y B', async () => {
    await login(B.page, adminEmail, NEW_PASSWORD)
    await A.page.goto(`${WEB}/t/${slug}/admin/profile`, { waitUntil: 'networkidle2' })
    await clickText(A.page, 'Cerrar todas mis sesiones')
    await A.page.waitForFunction(() => document.body.innerText.includes('¿Cerrar todas tus sesiones?'), { timeout: 5000 })
    await (await A.page.evaluateHandle(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Cerrar todas'))).asElement().click()
    await expectLogin(A.page, 'A tras cerrar todas')
    await B.page.reload({ waitUntil: 'networkidle2' }); await expectLogin(B.page, 'B tras cerrar todas')
  })
  await step('otro usuario (cajero) entra después y no ve nada del anterior', async () => {
    await login(A.page, cashierEmail)
    await notStuck(A.page, 'cajero')
    assert(!(await bodyText(A.page)).includes(adminEmail), 'datos del administrador visibles')
  })
  await A.ctx.close(); await B.ctx.close()
} finally {
  await browser.close(); proxy.close()
  if (tenantId) await api('DELETE', `/api/platform/tenants/${tenantId}`, { platform: true }).catch(() => {})
}
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} pasos correctos`)
process.exit(failed.length ? 1 : 0)
