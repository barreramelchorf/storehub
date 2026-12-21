// Browser pass for the Point charge decided by the server (batch L21, D-5), against the local Docker Compose stack with the
// PRODUCTION web image and the Point simulator (POINT_MOCK).
//  - Flag ON (internal flag, switched with scripts/feature-flag.mjs like the developers do), 1280 px: a full Point sale (cart -> Terminal -> "Cliente pagó" -> sale), the charge in the database is the
//    server's total; a tip added at the terminal becomes the sale's tip.
//  - 390 px: cancel a charge (nothing registered, the cart is still there) and charge again.
//  - Reload in the middle of a charge: the payment screen comes back and the sale is registered once.
//  - A price changed since the item was added: the POS asks before charging the server's new total.
//  - Flag OFF: the POS goes back to the old flow (no frozen orders) and still sells.
//
//   npm i --prefix /tmp/pptr puppeteer-core                  # once, outside the repo
//   COMPOSE_PROJECT_NAME=storehub-psrv POSTGRES_PORT=44550 REDIS_PORT=44551 GARAGE_PORT=44552 API_PORT=44553 WEB_PORT=44554 \
//     docker compose -f docker-compose.yml -f docker-compose.prod-image.yml up --build -d
//   WEB_UPSTREAM_PORT=44554 WEB_URL=http://localhost:44558 API_URL=http://localhost:44553 PG_CONTAINER=storehub-psrv-postgres-1 \
//     node scripts/browser-point-server-order.mjs
// Like the other browser scripts it starts a small proxy (/api/* -> API, the rest -> web) so the browser sees one origin.
//
// It creates its own store (slug e2e-ui-pso-*, admin @e2e-ui.invalid), drives the real UI, checks the database and deletes
// the store at the end. Localhost only.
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
const SHOTS = process.env.SHOTS_DIR ?? '/tmp/point-server-order-shots'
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
const slug = `e2e-ui-pso-${Date.now().toString(36)}`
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
// The flag is switched with the real script (feature_flags table); the API reads it with a 5 s cache, so wait that long.
const setFlag = async (on) => {
  execFileSync('node', ['scripts/feature-flag.mjs', '--target-container', PG, slug, 'point-server-order', on ? 'on' : 'off', '--note', 'browser pass'], { stdio: 'pipe' })
  await sleep(6000)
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
    const e = [...document.querySelectorAll(tag)].find((x) => (exact ? x.textContent.trim() === t : x.textContent.trim().startsWith(t)) && !x.disabled && (x.offsetParent !== null || getComputedStyle(x).position === 'fixed'))
    e?.click(); return !!e
  }, text, exact, tag)
  if (!ok) throw new Error(`No hay <${tag}> con "${text}". Texto visible: ${(await bodyText()).replace(/\s+/g, ' ').slice(0, 240)}`)
  await sleep(500)
}
async function waitText(text, ms = 12000) {
  await page.waitForFunction((t) => document.body.innerText.includes(t), { timeout: ms }, text).catch(async () => {
    throw new Error(`No apareció "${text}". Texto visible: ${(await bodyText()).replace(/\s+/g, ' ').slice(0, 240)}`)
  })
}
async function addProduct(name) {
  const ok = await page.evaluate((n) => {
    const t = [...document.querySelectorAll('*')].find((e) => e.children.length === 0 && e.textContent.trim() === n && e.offsetParent !== null && (window.innerWidth < 600 || e.getBoundingClientRect().left < 900))
    let c = t; for (let k = 0; k < 5 && c && c.tagName !== 'BUTTON' && !c.onclick; k++) c = c.parentElement
    ;(c ?? t)?.click(); return !!t
  }, name)
  assert(ok, `no encontré el producto ${name}`)
  await sleep(600)
}
async function login(email) {
  await page.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
  await page.type('input[type="text"]', email)
  await page.type('input[type="password"]', PASSWORD)
  await clickText('Entrar', { exact: true })
  await page.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 15000 })
  await openPos()
}
async function openPos() {
  await page.goto(`${WEB}/t/${slug}/admin/pos`, { waitUntil: 'networkidle2' })
  await sleep(2000)
}
const orders = (extra = '') => psql(`select status, total, coalesce(registered_via,'-') from point_orders where tenant_id='${tenantId}' ${extra} order by created_at`)
const lastOrder = () => psql(`select status||'|'||total||'|'||mp_order_id from point_orders where tenant_id='${tenantId}' order by created_at desc limit 1`)
const sales = () => psql(`select total||'|'||tip||'|'||discount from sales where tenant_id='${tenantId}' order by created_at`).split('\n').filter(Boolean)
const salesCount = () => Number(psql(`select count(*) from sales where tenant_id='${tenantId}'`))
const cartEmpty = () => page.evaluate(() => {
  const c = JSON.parse(localStorage.getItem('storehub-cart') ?? '[]')
  const m = JSON.parse(localStorage.getItem('storehub-comandas') ?? 'null')
  return c.length === 0 && (!m || m.comandas.every((x) => x.cart.length === 0))
})
const openMobileCart = async () => {
  if (page.viewport().width >= 600) return
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('producto(s)'))?.click()); await sleep(600)
}
const pressTerminal = async () => { await openMobileCart(); await clickText('💳 Terminal') }

try {
  proxy = await startProxy()
  const t = await api('POST', '/api/platform/tenants', { platform: true, body: { name: 'E2E UI Point', slug, adminEmail, adminPassword: PASSWORD } })
  assert(t.status === 201 || t.status === 200, `crear tienda: ${t.status} ${JSON.stringify(t.body)}`)
  tenantId = t.body.tenant.id
  psql(`update tenants set config = jsonb_set(coalesce(config, '{}'), '{modules,cashSessions}', 'false'::jsonb, true) where id = '${tenantId}'`)
  // A new admin must change the temporary password first: the script acts as a user who already did.
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const token = (await api('POST', '/api/auth/login', { body: { email: adminEmail, password: PASSWORD } })).body.accessToken
  const cat = (await api('POST', '/api/admin/categories', { token, body: { name: 'Bebidas' } })).body
  const r = await api('POST', '/api/admin/products', { token, body: { categoryId: cat.id, name: 'Latte UI', price: 70, stock: 50 } })
  assert(r.status === 201 || r.status === 200, `crear producto: ${r.status}`)
  await setFlag(true)
  assert(psql(`select enabled from feature_flags where tenant_id='${tenantId}' and flag='point_server_order'`) === 't', 'la fila de la bandera no quedó encendida')

  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
  page = await browser.newPage()
  await page.setViewport({ width: 1280, height: 820 })
  page.on('dialog', async (d) => { results.push({ name: `diálogo nativo: ${d.message()}`, ok: false }); await d.dismiss() })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e)))
  const shot = (name) => page.screenshot({ path: `${SHOTS}/${name}.png` })
  const resize = async (width) => { await page.setViewport({ width, height: width < 600 ? 844 : 820, isMobile: width < 600, hasTouch: width < 600 }); await sleep(400) }
  const payInSimulator = async (terminalTip) => {
    if (terminalTip) {
      await page.$eval('input[placeholder^="Propina en la terminal"]', (e) => { e.focus() })
      await page.type('input[placeholder^="Propina en la terminal"]', String(terminalTip))
    }
    await clickText('Cliente pagó', { exact: true })
    await waitText('Pago exitoso')
  }

  await login(adminEmail)
  console.log('\nBandera ENCENDIDA, 1280 px')
  await step('venta completa con la terminal simulada: el cobro es el total del servidor y la venta se registra sola', async () => {
    await addProduct('Latte UI'); await addProduct('Latte UI')
    await pressTerminal()
    await waitText('Esperando pago')
    assert(lastOrder().startsWith('sent|140.00|'), `orden congelada: ${lastOrder()}`)
    await shot('on-1280-esperando-pago')
    await payInSimulator()
    await shot('on-1280-pago-exitoso')
    assert(sales().includes('140.00|0.00|0.00'), `ventas: ${sales()}`)
    assert(orders().startsWith('registered|140.00|browser'), `orden: ${orders()}`)
    await clickText('Cerrar', { exact: true })
    assert(await cartEmpty(), 'el carrito no se vació')
  })
  await step('propina agregada en la terminal: queda como propina de la venta', async () => {
    await addProduct('Latte UI')
    await pressTerminal(); await waitText('Esperando pago')
    await payInSimulator(10)
    assert(sales().includes('80.00|10.00|0.00'), `ventas: ${sales()}`)
    await clickText('Cerrar', { exact: true })
  })

  console.log('\nBandera ENCENDIDA, 390 px')
  await resize(390)
  await openPos()
  await step('cancelar el cobro: no se registra nada, el carrito sigue y se puede cobrar de nuevo', async () => {
    const before = salesCount()
    await addProduct('Latte UI')
    await pressTerminal(); await waitText('Esperando pago')
    await shot('on-390-esperando-pago')
    await clickText('Cancelar', { exact: true })
    await waitText('Orden cancelada')
    await shot('on-390-cancelada')
    await clickText('Entendido', { exact: true })
    assert(lastOrder().startsWith('canceled|70.00|'), `orden: ${lastOrder()}`)
    assert(salesCount() === before, 'se registró una venta de un cobro cancelado')
    assert(!(await cartEmpty()), 'el carrito se vació al cancelar')
    await pressTerminal(); await waitText('Esperando pago')
    await payInSimulator()
    await shot('on-390-pago-exitoso')
    assert(salesCount() === before + 1, 'no se registró la venta después de cobrar de nuevo')
    await clickText('Cerrar', { exact: true })
  })

  console.log('\nRecargar la página en medio del cobro')
  await resize(1280)
  await openPos()
  await step('la pantalla de pago regresa y la venta se registra una sola vez', async () => {
    const before = salesCount()
    await addProduct('Latte UI')
    await pressTerminal(); await waitText('Esperando pago')
    await page.reload({ waitUntil: 'networkidle2' }); await sleep(2500)
    await waitText('Esperando pago')
    await shot('on-1280-pantalla-recuperada')
    await payInSimulator()
    assert(salesCount() === before + 1, 'la venta no se registró una sola vez')
    await clickText('Cerrar', { exact: true })
    await page.reload({ waitUntil: 'networkidle2' }); await sleep(2000)
    assert(!(await bodyText()).includes('Esperando pago'), 'la pantalla de pago volvió a abrirse después de cerrar')
  })

  console.log('\nUn precio cambió desde que se agregó al carrito')
  await step('el POS pregunta antes de cobrar el total nuevo del servidor', async () => {
    const before = salesCount()
    await addProduct('Latte UI')
    psql(`update products set price = 80 where tenant_id='${tenantId}'`)
    await pressTerminal()
    await waitText('El total cambió')
    await shot('on-1280-total-cambio')
    const txt = (await bodyText()).replace(/\s+/g, ' ')
    assert(txt.includes('$70.00') && txt.includes('$80.00'), `el aviso no muestra los dos totales: ${txt.slice(-300)}`)
    assert(orders("and status='sent'") === '', 'ya había cobrado antes de que la cajera aceptara')
    await clickText('Sí, cobrar $80.00')
    await waitText('Esperando pago')
    assert(lastOrder().startsWith('sent|80.00|'), `orden: ${lastOrder()}`)
    await payInSimulator()
    assert(salesCount() === before + 1 && sales().includes('80.00|0.00|0.00'), `ventas: ${sales()}`)
    await clickText('Cerrar', { exact: true })
    psql(`update products set price = 70 where tenant_id='${tenantId}'`)
  })

  console.log('\nBandera APAGADA (el camino de vuelta)')
  await step('el POS vuelve al flujo anterior: sin órdenes congeladas nuevas y la venta se registra igual', async () => {
    await setFlag(false)
    const frozen = Number(psql(`select count(*) from point_orders where tenant_id='${tenantId}'`))
    const before = salesCount()
    await openPos()
    await addProduct('Latte UI')
    await pressTerminal(); await waitText('Esperando pago')
    await shot('off-1280-esperando-pago')
    await payInSimulator()
    assert(salesCount() === before + 1 && sales().includes('70.00|0.00|0.00'), `ventas: ${sales()}`)
    assert(Number(psql(`select count(*) from point_orders where tenant_id='${tenantId}'`)) === frozen, 'con la bandera apagada se creó una orden congelada')
    await clickText('Cerrar', { exact: true })
  })

  await step('sin errores de JavaScript en la página', async () => { assert(pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300)) })
} finally {
  await browser?.close().catch(() => {})
  proxy?.close()
  if (tenantId) { try { psql(`delete from sales where tenant_id='${tenantId}'`); psql(`delete from tenants where id='${tenantId}'`) } catch (e) { console.log('limpieza:', e.message) } }
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} pasos correctos. Capturas en ${SHOTS}`)
  process.exit(failed.length ? 1 : 0)
}
