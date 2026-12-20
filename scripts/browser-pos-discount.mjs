// Browser pass for the POS manual discount (SEC-024, permission sales.discount), against the local Docker Compose stack
// with the PRODUCTION web image. The admin sees "Descuento" and a $5,000 discount on a $70 sale is recorded as $70
// (total $0, never negative). A cashier does not see the control, and a discount saved in that browser (or in a comanda)
// is ignored: the sale is charged in full and the server records no discount.
//
//   npm i --prefix /tmp/pptr puppeteer-core                  # once, outside the repo
//   docker build -f docker/web.Dockerfile --target production -t storehub-web-local .
//   docker run -d --name storehub-web-local -p 43114:3000 -e API_URL=http://host.docker.internal:43112 \
//     -e NEXT_PUBLIC_API_URL= storehub-web-local
//   WEB_UPSTREAM_PORT=43114 API_URL=http://localhost:43112 PG_CONTAINER=storehub-kland-postgres-1 \
//     node scripts/browser-pos-discount.mjs
// Like the other browser scripts it starts a small proxy (/api/* -> API, the rest -> web) so the browser sees one origin.
//
// It creates its own store (slug e2e-ui-disc-*, admin @e2e-ui.invalid) with multicomanda on and the cash module off, drives
// the real UI on a desktop, checks the saved sale dates in the database and deletes the store at the end. Localhost only.
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')

const WEB = process.env.WEB_URL ?? 'http://localhost:43418'
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 43114)
const API = process.env.API_URL ?? 'http://localhost:43112'
const PG = process.env.PG_CONTAINER ?? 'storehub-kland-postgres-1'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const SHOTS = process.env.SHOTS_DIR ?? '/tmp/pos-discount-shots'
const TZ = 'America/Mexico_City'
for (const u of [WEB, API]) if (!['localhost', '127.0.0.1'].includes(new URL(u).hostname)) throw new Error('Only localhost')
mkdirSync(SHOTS, { recursive: true })

function startProxy() {
  const apiPort = Number(new URL(API).port)
  const port = Number(new URL(WEB).port)
  return new Promise((resolve) => {
    const srv = http.createServer((req, resp) => {
      const toApi = req.url.startsWith('/api/')
      const up = http.request({ host: '127.0.0.1', port: toApi ? apiPort : WEB_UPSTREAM, method: req.method, path: req.url, headers: req.headers }, (r) => { resp.writeHead(r.statusCode, r.headers); r.pipe(resp) })
      up.on('error', () => { resp.statusCode = 502; resp.end() })
      req.pipe(up)
    })
    srv.listen(port, '127.0.0.1', () => resolve(srv))
  })
}

const PASSWORD = 'E2e-Test-Pass1!'
const slug = `e2e-ui-disc-${Date.now().toString(36)}`
const adminEmail = `admin@${slug}.invalid`
const results = []
let page = null
let browser, proxy, tenantId = ''

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function api(method, path, { token, body, platform } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-tenant-slug': slug, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(platform ? { 'x-platform-key': PLATFORM_KEY } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* text */ }
  return { status: res.status, body: json ?? text }
}
const psql = (q) => execFileSync('docker', ['exec', PG, 'psql', '-U', 'storehub', '-At', '-c', q]).toString().trim()
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name}`) }
  catch (e) {
    results.push({ name, ok: false, error: String(e?.message ?? e) }); console.log(`  ✗ ${name}\n      ${String(e?.message ?? e).split('\n')[0]}`)
    await page?.screenshot({ path: `${SHOTS}/fail-${results.length}.png` }).catch(() => {})
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }
const bodyText = () => page.evaluate(() => document.body.innerText)
async function clickText(text, { exact = false, tag = 'button' } = {}) {
  const ok = await page.evaluate((t, exact, tag) => {
    const e = [...document.querySelectorAll(tag)].find((x) => (exact ? x.textContent.trim() === t : x.textContent.trim().startsWith(t)) && x.offsetParent !== null && !x.disabled)
    e?.click(); return !!e
  }, text, exact, tag)
  if (!ok) throw new Error(`No hay <${tag}> con "${text}". Texto visible: ${(await bodyText()).replace(/\s+/g, ' ').slice(0, 200)}`)
  await sleep(500)
}
// Product cards are in the left column (the cart is the right one on a desktop).
async function addProduct(name) {
  const ok = await page.evaluate((n) => {
    const t = [...document.querySelectorAll('*')].find((e) => e.children.length === 0 && e.textContent.trim() === n && e.offsetParent !== null && e.getBoundingClientRect().left < 900)
    let c = t; for (let k = 0; k < 5 && c && c.tagName !== 'BUTTON' && !c.onclick; k++) c = c.parentElement
    ;(c ?? t)?.click(); return !!t
  }, name)
  assert(ok, `no encontré el producto ${name}`)
  await sleep(600)
}

async function sell() {
  await clickText('Cobrar', { exact: true })
  await sleep(2500)
}
async function login(email) {
  await page.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
  await page.type('input[type="text"]', email)
  await page.type('input[type="password"]', PASSWORD)
  await clickText('Entrar', { exact: true })
  await page.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 15000 })
  await page.goto(`${WEB}/t/${slug}/admin/pos`, { waitUntil: 'networkidle2' })
  await sleep(2000)
}
const hasDiscountAction = async () => {
  await clickText('•••')
  const has = await page.evaluate(() => [...document.querySelectorAll('button')].some((b) => b.offsetParent !== null && b.textContent.includes('Resta un monto al total')))
  await page.keyboard.press('Escape'); await sleep(400)
  return has
}

try {
  proxy = await startProxy()
  const t = await api('POST', '/api/platform/tenants', { platform: true, body: { name: 'E2E UI Descuento', slug, adminEmail, adminPassword: PASSWORD } })
  assert(t.status === 201 || t.status === 200, `crear tienda: ${t.status} ${JSON.stringify(t.body)}`)
  tenantId = t.body.tenant.id
  psql(`update tenants set config = jsonb_set(coalesce(config, '{}'), '{modules,cashSessions}', 'false'::jsonb, true) where id = '${tenantId}'`)
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const token = (await api('POST', '/api/auth/login', { body: { email: adminEmail, password: PASSWORD } })).body.accessToken
  const cat = (await api('POST', '/api/admin/categories', { token, body: { name: 'Bebidas' } })).body
  const r = await api('POST', '/api/admin/products', { token, body: { categoryId: cat.id, name: 'Latte UI', price: 70, stock: 50 } })
  assert(r.status === 201 || r.status === 200, `crear producto: ${r.status}`)
  const roles = (await api('GET', '/api/admin/roles', { token })).body
  const cashierEmail = `cajero@${slug}.invalid`
  const cu = await api('POST', '/api/admin/users', { token, body: { email: cashierEmail, password: PASSWORD, roleId: roles.find((x) => x.name === 'cajero').id } })
  assert(cu.status === 201 || cu.status === 200, `crear cajero: ${cu.status}`)
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)

  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
  page = await browser.newPage()
  await page.setViewport({ width: 1366, height: 820 })
  page.on('dialog', async (d) => { results.push({ name: `diálogo nativo: ${d.message()}`, ok: false }); await d.dismiss() })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e)))

  console.log('\nAdministrador')
  await login(adminEmail)
  await step('ve la acción "Descuento"; $5,000 sobre $70 deja el total en $0 (el POS ya lo muestra así) y se cobra', async () => {
    await addProduct('Latte UI')
    assert(await hasDiscountAction(), 'el admin no ve Descuento')
    await clickText('•••')
    await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.offsetParent !== null && b.textContent.includes('Resta un monto al total'))?.click())
    await sleep(500)
    await page.type('[data-testid="discount-input"]', '5000')
    await clickText('Aplicar', { exact: true })
    await page.screenshot({ path: `${SHOTS}/01-admin-descuento.png` })
    const flat = (await bodyText()).replace(/\s+/g, ' ')
    assert(/Total \$0\.00/.test(flat) && !/Total -\$/.test(flat), `el total no queda en $0.00: ${flat.slice(-250)}`)
    await sell()
  })
  await step('en la base: venta de total 0 y descuento 70, con auditoría manual_discount', async () => {
    const row = psql(`select total, discount from sales where tenant_id='${tenantId}' order by created_at`)
    assert(row === '0.00|70.00', `venta del admin: ${row}`)
    const a = psql(`select count(*) from audit_log where tenant_id='${tenantId}' and event_type='manual_discount'`)
    assert(a === '1', `auditoría: ${a}`)
  })

  console.log('\nCajero')
  await page.evaluate(() => localStorage.clear())
  await page.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear() })
  await login(cashierEmail)
  await step('no ve la acción "Descuento"', async () => {
    await addProduct('Latte UI')
    assert(!(await hasDiscountAction()), 'el cajero ve Descuento')
    await page.screenshot({ path: `${SHOTS}/02-cajero-sin-descuento.png` })
  })
  await step('un descuento guardado en el navegador se ignora: no aparece la etiqueta y se cobra completo', async () => {
    await page.evaluate(() => localStorage.setItem('storehub-pos-extras', JSON.stringify({ discount: 50, tip: 0, paymentMethod: 'cash' })))
    await page.reload({ waitUntil: 'networkidle2' }); await sleep(2000)
    const txt = await bodyText()
    assert(!/Descuento\s+\$/.test(txt) && !txt.includes('-$50'), 'el descuento guardado se ve en pantalla')
    if (!(await bodyText()).includes('Latte UI')) await addProduct('Latte UI')
    await sell()
  })
  await step('en la base: venta del cajero por $70 sin descuento y sin auditoría de descuento nueva', async () => {
    const rows = psql(`select total, discount from sales where tenant_id='${tenantId}' order by created_at`).split('\n')
    assert(rows.length === 2 && rows[1] === '70.00|0.00', `ventas: ${JSON.stringify(rows)}`)
    assert(psql(`select count(*) from audit_log where tenant_id='${tenantId}' and event_type='manual_discount'`) === '1', 'hay auditoría de descuento del cajero')
  })
  await step('sin errores de página', async () => { assert(pageErrors.length === 0, pageErrors.join(' | ')) })
} catch (e) {
  results.push({ name: 'script', ok: false, error: String(e?.stack ?? e) })
  console.log('ERROR', e)
} finally {
  try { await browser?.close() } catch { /* */ }
  if (tenantId) {
    try {
      psql(`delete from sales where tenant_id='${tenantId}'`)
      psql(`delete from tenants where id='${tenantId}'`)
      console.log(`\nLimpieza: tienda de prueba borrada (restan ${psql(`select count(*) from tenants where id='${tenantId}'`)}).`)
    } catch (e) { console.log('Limpieza falló', e.message) }
  }
  proxy?.close()
}
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} pasos ok. Capturas en ${SHOTS}`)
process.exit(failed.length ? 1 : 0)
