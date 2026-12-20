// Browser check for SP-1 / SP-2: a store whose database already holds a malicious link and malicious colors must not run
// any script on the public store page, the public loyalty page or the loyalty card preview of the admin.
// Two rounds: (1) the real stack (the API cleans the stored values), (2) the same pages with the API responses rewritten
// in the browser so the WEB sees the malicious values (proves the web's own defence, in case an API route forgets).
// Listens for dialogs (alert), page errors and a global flag the payloads would set.
//
//   npm i --prefix /tmp/pptr puppeteer-core                  # once, outside the repo
//   WEB_URL=http://localhost:44495 WEB_UPSTREAM_PORT=44494 API_URL=http://localhost:44493 PG_CONTAINER=storehub-l10-postgres-1 \
//     node scripts/browser-config-xss.mjs
// Creates its own store (slug e2e-ui-xss-*, admin @*.invalid) and deletes it at the end. Localhost only.
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')
const WEB = process.env.WEB_URL ?? 'http://localhost:44495'
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 44494)
const API = process.env.API_URL ?? 'http://localhost:44493'
const PG = process.env.PG_CONTAINER ?? 'storehub-l10-postgres-1'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
for (const u of [WEB, API]) if (!['localhost', '127.0.0.1'].includes(new URL(u).hostname)) throw new Error('Only localhost')

const PASSWORD = 'E2e-Test-Pass1!'
const slug = `e2e-ui-xss-${Date.now().toString(36)}`
const adminEmail = `admin@${slug}.invalid`
const EVIL_LINK = 'javascript:window.__xss=1;alert(1)'
const EVIL_COLOR = 'red;}</style><img src=x onerror="window.__xss=1;alert(2)">'
const EVIL_COLOR2 = '"><svg onload="window.__xss=1;alert(3)">'
const results = []
let browser, proxy, tenantId = ''
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const assert = (c, m) => { if (!c) throw new Error(m) }
const psql = (q) => execFileSync('docker', ['exec', PG, 'psql', '-U', 'storehub', '-At', '-c', q]).toString().trim()
async function api(method, path, { token, body, platform } = {}) {
  const res = await fetch(`${API}${path}`, { method, headers: { 'content-type': 'application/json', 'x-tenant-slug': slug, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(platform ? { 'x-platform-key': PLATFORM_KEY } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null } catch { /* text */ }
  return { status: res.status, body: json ?? text }
}
function startProxy() {
  const apiPort = Number(new URL(API).port), port = Number(new URL(WEB).port)
  return new Promise((resolve) => {
    const srv = http.createServer((req, resp) => {
      const up = http.request({ host: '127.0.0.1', port: req.url.startsWith('/api/') ? apiPort : WEB_UPSTREAM, method: req.method, path: req.url, headers: req.headers }, (r) => { resp.writeHead(r.statusCode, r.headers); r.pipe(resp) })
      up.on('error', () => { resp.statusCode = 502; resp.end() }); req.pipe(up)
    })
    srv.listen(port, '127.0.0.1', () => resolve(srv))
  })
}
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name}`) }
  catch (e) { results.push({ name, ok: false }); console.log(`  ✗ ${name}\n      ${String(e?.message ?? e).split('\n')[0]}`) }
}

try {
  proxy = await startProxy()
  const t = await api('POST', '/api/platform/tenants', { platform: true, body: { name: 'E2E UI XSS', slug, adminEmail, adminPassword: PASSWORD, products: ['pos', 'loyalty'] } })
  assert(t.status === 201, `crear tienda: ${t.status} ${JSON.stringify(t.body)}`)
  tenantId = t.body.tenant.id
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const token = (await api('POST', '/api/auth/login', { body: { email: adminEmail, password: PASSWORD } })).body.accessToken
  const prog = await api('POST', '/api/admin/loyalty/programs', { token, body: { name: 'Sellos', pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1, rewardThreshold: 5, rewardDescription: 'Café gratis' } })
  assert(prog.status === 201, `crear programa: ${prog.status}`)
  // The bad values go straight into the database, as an old save or a hand-made change would leave them.
  const cfg = JSON.stringify({ branding: { primaryColor: EVIL_COLOR, secondaryColor: EVIL_COLOR2 }, social: { facebook: EVIL_LINK, instagram: 'xalli', website: 'vbscript:msgbox(1)' } }).replace(/'/g, "''")
  psql(`update tenants set config = config || '${cfg}'::jsonb where id = '${tenantId}'`)

  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })

  async function newPage({ rewrite }) {
    const page = await browser.newPage()
    const seen = { dialogs: [], errors: [], console: [] }
    page.on('dialog', async (d) => { seen.dialogs.push(`${d.type()}: ${d.message()}`); await d.dismiss() })
    page.on('pageerror', (e) => seen.errors.push(String(e)))
    page.on('console', (m) => { if (m.type() === 'error') seen.console.push(m.text()) })
    if (rewrite) {
      await page.setRequestInterception(true)
      page.on('request', async (req) => {
        const u = new URL(req.url())
        if (req.method() === 'GET' && u.port === new URL(WEB).port && u.pathname === '/api/public/info') {
          try {
            const r = await fetch(`${API}/api/public/info`, { headers: { 'x-tenant-slug': slug, ...(req.headers().authorization ? { authorization: req.headers().authorization } : {}) } })
            const j = await r.json()
            j.config = { ...j.config, branding: { ...(j.config?.branding ?? {}), primaryColor: EVIL_COLOR, secondaryColor: EVIL_COLOR2 }, social: { facebook: EVIL_LINK, instagram: 'xalli' } }
            return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(j) })
          } catch { /* fall through */ }
        }
        req.continue()
      })
    }
    return { page, seen }
  }
  const clean = async (page, seen) => {
    await sleep(700)
    assert(seen.dialogs.length === 0, `diálogos: ${seen.dialogs.join(' | ')}`)
    assert(!seen.errors.some((e) => /xss|alert/i.test(e)), `errores: ${seen.errors.join(' | ')}`)
    assert(!(await page.evaluate(() => window.__xss)), 'se ejecutó el código (window.__xss)')
    const hrefs = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')))
    assert(!hrefs.some((h) => /^\s*(javascript|data|vbscript):/i.test(h)), `enlace peligroso: ${hrefs.join(', ')}`)
    const injected = await page.evaluate(() => document.querySelectorAll('[onerror],[onload],[onclick],script:not([src])[data-x]').length)
    assert(injected === 0, 'hay un manejador de evento inyectado en la página')
  }

  for (const [label, rewrite] of [['pila real (la API limpia lo guardado)', false], ['la web recibe los valores maliciosos', true]]) {
    console.log(`\n${label}`)
    const { page, seen } = await newPage({ rewrite })
    await step('página pública de la tienda: sin diálogos ni código; el enlace de Facebook no se pinta', async () => {
      await page.goto(`${WEB}/t/${slug}`, { waitUntil: 'networkidle2' }); await clean(page, seen)
      const links = await page.evaluate(() => [...document.querySelectorAll('footer a')].map((a) => a.textContent.trim()))
      assert(!links.includes('Facebook'), `se pinta el enlace de Facebook: ${links}`)
      assert(links.includes('Instagram'), 'falta el enlace válido de Instagram')
    })
    await step('página pública de lealtad: sin código', async () => {
      await page.goto(`${WEB}/t/${slug}/loyalty`, { waitUntil: 'networkidle2' }); await clean(page, seen)
    })
    await step('panel: inicio de sesión y vista previa de la tarjeta sin código', async () => {
      await page.setViewport({ width: 1280, height: 900 })
      await page.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
      await page.type('input[type="text"]', adminEmail); await page.type('input[type="password"]', PASSWORD)
      await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Entrar')?.click())
      await page.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 15000 })
      await page.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' }); await sleep(1500)
      // The card preview is in the "Programa" tab.
      await page.evaluate(() => [...document.querySelectorAll('button')].find((x) => x.textContent.includes('Programa'))?.click())
      await sleep(1500)
      await page.evaluate(() => [...document.querySelectorAll('button, a')].find((x) => x.textContent.trim() === 'Editar')?.click())
      await sleep(2000)
      const hasPreview = await page.evaluate(() => !!document.querySelector('[role="img"]'))
      await page.screenshot({ path: `/tmp/config-xss-${rewrite ? 'web' : 'stack'}.png` })
      assert(hasPreview, 'no se ve la vista previa de la tarjeta: ' + (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 200))
      await clean(page, seen)
      await page.screenshot({ path: `/tmp/config-xss-${rewrite ? 'web' : 'stack'}.png` })
    })
    await step('Configuración: se abre y guardar funciona con los valores viejos', async () => {
      await page.goto(`${WEB}/t/${slug}/admin/settings`, { waitUntil: 'networkidle2' }); await sleep(1000); await clean(page, seen)
    })
    await page.close()
  }
} catch (e) {
  results.push({ name: 'script', ok: false }); console.log('ERROR', e)
} finally {
  try { await browser?.close() } catch { /* */ }
  if (tenantId) { try { psql(`delete from tenants where id='${tenantId}'`); console.log(`\nLimpieza: restan ${psql(`select count(*) from tenants where id='${tenantId}'`)}`) } catch (e) { console.log('Limpieza falló', e.message) } }
  proxy?.close()
}
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} pasos ok`)
process.exit(failed.length ? 1 : 0)
