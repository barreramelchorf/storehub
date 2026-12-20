// Browser pass for the Loyalty product gate (MO-1 / M-6), against the local Docker Compose stack with the PRODUCTION web image.
// Three stores made with the platform API: POS only (never contracted Loyalty), POS + Loyalty (the shape of a normal store) and the
// same POS + Loyalty store after the platform turns Loyalty off. For each one: the menu, a hand-typed /admin/loyalty URL, a reload of
// each section with the session open, and the cashier (only loyalty.scan).
//
//   npm i --prefix /tmp/pptr puppeteer-core                   # once, outside the repo
//   WEB_UPSTREAM_PORT=44414 API_URL=http://localhost:44413 PROXY_PORT=44415 PG_CONTAINER=storehub-l02-postgres-1 node scripts/browser-loyalty-gate.mjs
//
// Starts a small proxy (/api/* -> API, the rest -> web) so the browser talks to one origin, like the ingress. Creates stores
// e2e-gate-*.invalid and deletes them at the end. Refuses to run against anything but localhost. Exit code 1 on any failure.
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')

const PROXY_PORT = Number(process.env.PROXY_PORT ?? 44415)
const WEB = `http://localhost:${PROXY_PORT}`
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 44414)
const API = process.env.API_URL ?? 'http://localhost:44413'
const PG = process.env.PG_CONTAINER ?? 'storehub-l02-postgres-1'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
if (!['localhost', '127.0.0.1'].includes(new URL(API).hostname)) throw new Error('Only localhost')

const PASSWORD = 'E2e-Gate-Pass1!'
const stamp = Date.now().toString(36)
const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const psql = (q) => execFileSync('docker', ['exec', PG, 'psql', '-U', 'storehub', '-At', '-c', q]).toString().trim()
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }
async function api(method, path, { slug, token, body, platform } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(slug ? { 'x-tenant-slug': slug } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(platform ? { 'x-platform-key': PLATFORM_KEY } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  try { return { status: res.status, body: text ? JSON.parse(text) : null } } catch { return { status: res.status, body: text } }
}
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name}`) }
  catch (e) { results.push({ name, ok: false }); console.log(`  ✗ ${name}\n      ${String(e?.message ?? e).split('\n').slice(0, 3).join('\n      ')}`) }
}
const text = (p) => p.evaluate(() => document.body.innerText)
const pathOf = (p) => new URL(p.url()).pathname
async function typeInto(p, sel, value) {
  const el = (await p.$$(sel))[0]
  assert(el, `No existe ${sel}`)
  await el.click({ clickCount: 3 }); await el.type(value, { delay: 5 })
}
async function clickText(p, label) {
  const ok = await p.evaluate((l) => {
    const el = [...document.querySelectorAll('button,a')].find((e) => e.textContent.trim().includes(l) && !e.disabled)
    if (!el) return false
    el.click(); return true
  }, label)
  assert(ok, `No se encontró "${label}"`)
}
async function login(p, slug, email) {
  await p.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
  await typeInto(p, 'input[type="text"]', email)
  await typeInto(p, 'input[type="password"]', PASSWORD)
  await clickText(p, 'Entrar')
  await p.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 15000 })
  await sleep(1200)
}
async function menu(p) { return p.evaluate(() => [...document.querySelectorAll('aside nav a')].map((a) => a.textContent.replace(/^[^\p{L}]+/u, '').trim())) }
async function waitPathNot(p, re, timeout = 10000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) { if (!re.test(pathOf(p))) return; await sleep(200) }
  throw new Error(`Se quedó en ${pathOf(p)}`)
}

const tenants = []
async function makeStore(tag, products) {
  const slug = `e2e-gate-${tag}-${stamp}`
  const adminEmail = `admin@${slug}.invalid`, cashierEmail = `cajero@${slug}.invalid`
  const r = await api('POST', '/api/platform/tenants', { platform: true, body: { name: `Gate ${tag}`, slug, adminEmail, adminPassword: PASSWORD, products } })
  assert(r.status === 201, `crear ${tag}: ${r.status}`)
  tenants.push(r.body.tenant.id)
  // New store admins must change their password first (server-enforced since SE-3): clear it before using the admin.
  psql(`update users set must_change_password = false where tenant_id = '${r.body.tenant.id}'`)
  const l = await api('POST', '/api/auth/login', { slug, body: { email: adminEmail, password: PASSWORD } })
  const roles = await api('GET', '/api/admin/roles', { slug, token: l.body.accessToken })
  const cashierRole = roles.body.find((x) => x.name === 'cajero')
  assert((await api('POST', '/api/admin/users', { slug, token: l.body.accessToken, body: { email: cashierEmail, password: PASSWORD, roleId: cashierRole.id } })).status === 201, 'crear cajero')
  psql(`update users set must_change_password = false where tenant_id = '${r.body.tenant.id}'`)
  return { slug, adminEmail, cashierEmail, id: r.body.tenant.id }
}

const srv = await new Promise((resolve) => {
  const apiPort = Number(new URL(API).port)
  const s = http.createServer((req, resp) => {
    const up = http.request({ host: '127.0.0.1', port: req.url.startsWith('/api/') ? apiPort : WEB_UPSTREAM, method: req.method, path: req.url, headers: req.headers }, (r) => { resp.writeHead(r.statusCode, r.headers); r.pipe(resp) })
    up.on('error', () => { resp.statusCode = 502; resp.end() })
    req.pipe(up)
  })
  s.listen(PROXY_PORT, '127.0.0.1', () => resolve(s))
})
let browser
try {
  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
  const fresh = async () => { const p = await (await browser.createBrowserContext()).newPage(); await p.setViewport({ width: 1280, height: 900 }); return p }
  const loyaltyRefusals = (p) => { const hits = []; p.on('response', (r) => { if (r.url().includes('/api/admin/loyalty') && r.status() === 403) hits.push(r.url()) }); return hits }

  const posOnly = await makeStore('pos', ['pos'])
  const both = await makeStore('both', ['pos', 'loyalty'])

  console.log('\nTienda de solo POS (nunca contrató Lealtad)')
  const a = await fresh()
  await step('el menú no trae Lealtad', async () => {
    await login(a, posOnly.slug, posOnly.adminEmail)
    const m = await menu(a)
    assert(m.length > 3 && !m.includes('Lealtad'), `menú: ${m.join(', ')}`)
  })
  await step('abrir /admin/loyalty escrito a mano regresa al panel (no muestra Lealtad)', async () => {
    await a.goto(`${WEB}/t/${posOnly.slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await waitPathNot(a, /\/admin\/loyalty$/)
    await sleep(800)
    assert(!/\/admin\/loyalty/.test(pathOf(a)), pathOf(a))
    assert(!/Escáner|Programa de lealtad/i.test(await text(a)), 'se alcanzó a ver el panel de Lealtad')
  })
  await step('cada sección del menú recarga con la sesión abierta sin quedarse en "Cargando..."', async () => {
    for (const href of await a.evaluate(() => [...document.querySelectorAll('aside nav a')].map((x) => x.getAttribute('href')))) {
      await a.goto(`${WEB}${href}`, { waitUntil: 'networkidle2' }); await sleep(1500)
      assert(!/^Cargando\.\.\.$/m.test(await text(a)), `${href} sigue en Cargando`)
      assert(pathOf(a).startsWith(href.split('?')[0]), `${href} terminó en ${pathOf(a)}`)
    }
  })
  await step('el cajero tampoco entra a /admin/loyalty por URL', async () => {
    const c = await fresh()
    await login(c, posOnly.slug, posOnly.cashierEmail)
    await c.goto(`${WEB}/t/${posOnly.slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await waitPathNot(c, /\/admin\/loyalty$/)
    assert(!(await menu(c)).includes('Lealtad'), 'el cajero ve Lealtad')
  })

  console.log('\nTienda con POS y Lealtad (la forma de Xalli)')
  const b = await fresh()
  const refusedB = loyaltyRefusals(b)
  await step('el menú trae Lealtad y /admin/loyalty abre, también al recargar', async () => {
    await login(b, both.slug, both.adminEmail)
    assert((await menu(b)).includes('Lealtad'), `menú: ${(await menu(b)).join(', ')}`)
    await b.goto(`${WEB}/t/${both.slug}/admin/loyalty`, { waitUntil: 'networkidle2' }); await sleep(1500)
    assert(pathOf(b).endsWith('/admin/loyalty'), pathOf(b))
    await b.reload({ waitUntil: 'networkidle2' }); await sleep(1500)
    assert(pathOf(b).endsWith('/admin/loyalty'), `tras recargar: ${pathOf(b)}`)
    assert(!/^Cargando\.\.\.$/m.test(await text(b)), 'sigue en Cargando')
  })
  await step('el cajero (solo loyalty.scan) entra a Lealtad', async () => {
    const c = await fresh()
    await login(c, both.slug, both.cashierEmail)
    await c.goto(`${WEB}/t/${both.slug}/admin/loyalty`, { waitUntil: 'networkidle2' }); await sleep(1500)
    assert(pathOf(c).endsWith('/admin/loyalty'), pathOf(c))
  })
  await step('la pantalla de Lealtad no recibió ningún 403 del servidor', async () => { assert(refusedB.length === 0, refusedB.join(' ')) })

  console.log('\nLa misma tienda con Lealtad apagada desde la plataforma')
  await step('con la sesión abierta, al recargar Lealtad el panel sale de ahí y el menú ya no la trae', async () => {
    assert((await api('PUT', `/api/platform/tenants/${both.id}`, { platform: true, body: { loyaltyEnabled: false } })).status === 200, 'apagar Lealtad')
    await b.goto(`${WEB}/t/${both.slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await waitPathNot(b, /\/admin\/loyalty$/)
    await sleep(800)
    assert(!(await menu(b)).includes('Lealtad'), 'el menú sigue trayendo Lealtad')
  })
} finally {
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} pasaron`)
  try { await browser?.close() } catch {}
  for (const id of tenants) { try { psql(`delete from sales where tenant_id = '${id}'`); psql(`delete from tenants where id = '${id}'`) } catch (e) { console.log(`limpieza: ${e.message}`) } }
  srv.close()
  process.exitCode = failed.length ? 1 : 0
}
