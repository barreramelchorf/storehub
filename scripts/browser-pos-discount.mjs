// Browser pass for the POS manual discount (SEC-024, permission sales.discount) and the cashier discount limit, against the
// local Docker Compose stack with the PRODUCTION web image.
//  - The admin saves "Descuento máximo que puede dar un cajero (%)" = 20 in Configuración (390 and 1280 px screenshots).
//  - The admin sees "Descuento" with no percentage limit: a $5,000 discount on a $70 sale is recorded as $70 (total $0).
//  - The cashier sees "Descuento" with the limit ("hasta 20 %": $14.00 on $70), cannot type more (the box turns a bigger
//    number into the maximum), and the sale is recorded with $14 off and an audit row with percent and limit.
//    A bigger discount saved in that browser is applied only up to the limit. Screenshots at 390 and 1280 px.
//  - A seller whose role has no sales.discount does not see the control and the sale is charged in full.
//
//   npm i --prefix /tmp/pptr puppeteer-core                  # once, outside the repo
//   COMPOSE_PROJECT_NAME=storehub-dlim POSTGRES_PORT=44530 REDIS_PORT=44531 GARAGE_PORT=44532 API_PORT=44533 WEB_PORT=44534 \
//     docker compose -f docker-compose.yml -f docker-compose.prod-image.yml up --build -d
//   WEB_UPSTREAM_PORT=44534 WEB_URL=http://localhost:44538 API_URL=http://localhost:44533 PG_CONTAINER=storehub-dlim-postgres-1 \
//     node scripts/browser-pos-discount.mjs
// Like the other browser scripts it starts a small proxy (/api/* -> API, the rest -> web) so the browser sees one origin.
//
// It creates its own store (slug e2e-ui-disc-*, admin @e2e-ui.invalid) with the cash module off, drives the real UI, checks
// the saved sales and audit rows in the database and deletes the store at the end. Localhost only.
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
const SHOTS = process.env.SHOTS_DIR ?? '/tmp/discount-limit-shots'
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

  const shot = (name) => page.screenshot({ path: `${SHOTS}/${name}.png` })
  const resize = async (width) => { await page.setViewport({ width, height: width < 600 ? 844 : 820, isMobile: width < 600, hasTouch: width < 600 }); await sleep(400) }
  const openDiscountDialog = async () => {
    await clickText('•••')
    await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.offsetParent !== null && b.textContent.includes('Resta un monto al total'))?.click())
    await sleep(500)
  }
  const typeDiscount = async (v) => { await page.$eval('[data-testid="discount-input"]', (e) => { e.focus(); e.select() }); await page.keyboard.press('Backspace'); await page.keyboard.type(v) }

  // Types like a person would, after clearing the box (select-all shortcuts differ between platforms: select by script).
  const setLimitBox = async (v) => {
    await page.$eval('[data-testid="cashier-discount-max"]', (e) => { e.focus(); e.select() })
    await page.keyboard.press('Backspace'); await page.keyboard.type(v)
    const got = await page.$eval('[data-testid="cashier-discount-max"]', (e) => e.value)
    assert(got === v, `no pude escribir en el campo (quedó "${got}")`)
  }
  await resize(1280)
  console.log('\nAdministrador: Configuración')
  await login(adminEmail)
  await step('Configuración muestra el campo con 100 y su ayuda; guarda 20 desde la pantalla', async () => {
    await page.goto(`${WEB}/t/${slug}/admin/settings`, { waitUntil: 'networkidle2' }); await sleep(1500)
    const txt = (await bodyText()).replace(/\s+/g, ' ').toLowerCase() // labels are shown in capitals by CSS
    assert(txt.includes('descuento máximo que puede dar un cajero (%)'), `no veo la etiqueta: ${txt.slice(0, 200)}`)
    assert(txt.includes('de 0 a 100. administradores y gerentes no tienen límite.'), 'falta la ayuda')
    assert(await page.$eval('[data-testid="cashier-discount-max"]', (e) => e.value) === '100', 'el valor inicial no es 100')
    await setLimitBox('20')
    await page.$eval('[data-testid="cashier-discount-max"]', (e) => e.scrollIntoView({ block: 'center' })); await sleep(300)
    await shot('config-1280')
    await clickText('Guardar cambios')
    await sleep(1500)
    assert(psql(`select config->>'cashierDiscountMaxPercent' from tenants where id='${tenantId}'`) === '20', 'no se guardó 20')
  })
  await step('un valor inválido (150) no se guarda y el servidor responde con el mensaje', async () => {
    await page.goto(`${WEB}/t/${slug}/admin/settings`, { waitUntil: 'networkidle2' }); await sleep(1500)
    assert(await page.$eval('[data-testid="cashier-discount-max"]', (e) => e.value) === '20', 'no recargó el 20 guardado')
    await setLimitBox('150')
    await clickText('Guardar cambios'); await sleep(1500)
    assert(psql(`select config->>'cashierDiscountMaxPercent' from tenants where id='${tenantId}'`) === '20', 'se guardó un valor inválido')
    assert((await bodyText()).includes('entero de 0 a 100'), 'la pantalla no muestra el mensaje del servidor')
    await setLimitBox('20') // back to the saved value: no unsaved-changes prompt when leaving
  })
  await step('en celular (390 px) el campo se ve y se puede editar', async () => {
    await resize(390)
    await page.goto(`${WEB}/t/${slug}/admin/settings`, { waitUntil: 'networkidle2' }); await sleep(1500)
    await page.$eval('[data-testid="cashier-discount-max"]', (e) => e.scrollIntoView({ block: 'center' })); await sleep(300)
    await shot('config-390')
    const box = await page.$eval('[data-testid="cashier-discount-max"]', (e) => { const r = e.getBoundingClientRect(); return { l: r.left, r: r.right } })
    assert(box.l >= 0 && box.r <= 390, `el campo se sale de la pantalla: ${JSON.stringify(box)}`)
    await resize(1280)
  })

  console.log('\nAdministrador: POS')
  await page.goto(`${WEB}/t/${slug}/admin/pos`, { waitUntil: 'networkidle2' }); await sleep(2000)
  await step('ve la acción "Descuento" sin límite: $5,000 sobre $70 deja el total en $0 (el POS ya lo muestra así) y se cobra', async () => {
    await addProduct('Latte UI')
    assert(await hasDiscountAction(), 'el admin no ve Descuento')
    await openDiscountDialog()
    assert(!(await page.$eval('[data-testid="discount-help"]', (e) => e.textContent)).includes('hasta'), 'el admin ve un límite')
    await page.type('[data-testid="discount-input"]', '5000')
    await clickText('Aplicar', { exact: true })
    await shot('pos-admin-sin-limite')
    const flat = (await bodyText()).replace(/\s+/g, ' ')
    assert(/Total \$0\.00/.test(flat) && !/Total -\$/.test(flat), `el total no queda en $0.00: ${flat.slice(-250)}`)
    await sell()
  })
  await step('en la base: venta de total 0 y descuento 70, con auditoría sin límite', async () => {
    const row = psql(`select total, discount from sales where tenant_id='${tenantId}' order by created_at`)
    assert(row === '0.00|70.00', `venta del admin: ${row}`)
    const a = psql(`select payload->>'percent', coalesce(payload->>'limitPercent','null') from audit_log where tenant_id='${tenantId}' and event_type='manual_discount'`)
    assert(a === '100|null', `auditoría: ${a}`)
  })

  console.log('\nCajero con tope de 20 %')
  await page.evaluate(() => localStorage.clear())
  await page.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear() })
  await login(cashierEmail)
  // The cart is in the browser's storage: start every check from an empty one.
  // A discount saved in the browser, whichever way the store saves it (one cart, or comandas).
  const saveDiscountInBrowser = (discount) => page.evaluate((d) => {
    localStorage.setItem('storehub-pos-extras', JSON.stringify({ discount: d, tip: 0, paymentMethod: 'cash' }))
    localStorage.setItem('storehub-comandas', JSON.stringify({ comandas: [{ id: 'c1', name: 'Comanda 1', cart: [], discount: d, tip: 0, paymentMethod: 'cash' }], activeId: 'c1' }))
  }, discount)
  const emptyCart = async () => { await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (/comanda|pos-extras|cart/i.test(k)) localStorage.removeItem(k) }) }
  for (const width of [1280, 390]) {
    await step(`(${width} px) ve "Descuento", la ayuda muestra el máximo y no deja escribir más`, async () => {
      await resize(width)
      await emptyCart()
      await page.goto(`${WEB}/t/${slug}/admin/pos`, { waitUntil: 'networkidle2' }); await sleep(2000)
      await addProduct('Latte UI')
      // The floating cart bar is position: fixed (no offsetParent), so it is found by its text.
      if (width < 600) { await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('producto(s)'))?.click()); await sleep(600) }
      await openDiscountDialog()
      const help = await page.$eval('[data-testid="discount-help"]', (e) => e.textContent)
      assert(help === 'Puedes dar hasta 20 % en esta venta: $14.00.', `ayuda: ${help}`)
      await typeDiscount('50')
      const typed = await page.$eval('[data-testid="discount-input"]', (e) => e.value)
      assert(typed === '14', `escribió 50 y quedó ${typed}`)
      await shot(`pos-cajero-limite-${width}`)
      await typeDiscount('9.5')
      assert(await page.$eval('[data-testid="discount-input"]', (e) => e.value) === '9.5', 'no dejó escribir un monto permitido')
      await page.evaluate(() => document.querySelector('[data-testid="discount-input"]').closest('.fixed').click()); await sleep(300)
    })
  }
  await resize(1280)
  await emptyCart()
  await page.goto(`${WEB}/t/${slug}/admin/pos`, { waitUntil: 'networkidle2' }); await sleep(2000)
  await step('si el carrito se achica después de escribir el descuento, lo aplicado baja al tope ($28 -> $14) y la venta se cobra sin error', async () => {
    await addProduct('Latte UI'); await addProduct('Latte UI')
    await openDiscountDialog()
    await typeDiscount('28')
    assert(await page.$eval('[data-testid="discount-input"]', (e) => e.value) === '28', 'no dejó escribir $28 (20 % de $140)')
    await clickText('Aplicar', { exact: true })
    let flat = (await bodyText()).replace(/\s+/g, ' ')
    assert(/Descuento \$28\.00/.test(flat) && /Total \$112\.00/.test(flat), `con 2 piezas: ${flat.slice(-200)}`)
    const minus = await page.evaluate(() => { const b = [...document.querySelectorAll('button')].filter((x) => x.offsetParent !== null && x.textContent.trim() === '−'); b[b.length - 1]?.click(); return b.length })
    assert(minus > 0, 'no encontré el botón −')
    await sleep(600)
    flat = (await bodyText()).replace(/\s+/g, ' ')
    assert(/Descuento \$14\.00/.test(flat) && /Total \$56\.00/.test(flat), `con 1 pieza se esperaba descuento $14.00 y total $56.00: ${flat.slice(-250)}`)
    await shot('pos-cajero-carrito-achicado')
    await sell()
  })
  await step('en la base: venta del cajero por $56 con $14 de descuento y auditoría con porcentaje y tope', async () => {
    const rows = psql(`select total, discount from sales where tenant_id='${tenantId}' order by created_at`).split('\n')
    assert(rows.length === 2 && rows[1] === '56.00|14.00', `ventas: ${JSON.stringify(rows)}`)
    const a = psql(`select payload->>'applied', payload->>'percent', payload->>'limitPercent', payload->>'clamped' from audit_log where tenant_id='${tenantId}' and event_type='manual_discount' order by created_at desc limit 1`)
    assert(a === '14|20|20|false', `auditoría: ${a}`)
  })

  console.log('\nVendedor sin sales.discount')
  await page.evaluate(() => { localStorage.removeItem('storehub-pos-extras') })
  psql(`update roles set permissions = permissions - 'sales.discount' where tenant_id = '${tenantId}' and name = 'cajero'`)
  await step('no ve la acción "Descuento" y un descuento guardado en el navegador se ignora: se cobra completo', async () => {
    await emptyCart()
    await saveDiscountInBrowser(50)
    await page.goto(`${WEB}/t/${slug}/admin/pos`, { waitUntil: 'networkidle2' }); await sleep(2500)
    await addProduct('Latte UI')
    assert(!(await hasDiscountAction()), 'el vendedor ve Descuento')
    const txt = await bodyText()
    assert(!/Descuento\s+\$/.test(txt) && !txt.includes('-$50'), 'el descuento guardado se ve en pantalla')
    await shot('pos-sin-permiso')
    await sell()
  })
  await step('en la base: venta por $70 sin descuento y sin auditoría de descuento nueva', async () => {
    const rows = psql(`select total, discount from sales where tenant_id='${tenantId}' order by created_at`).split('\n')
    assert(rows.length === 3 && rows[2] === '70.00|0.00', `ventas: ${JSON.stringify(rows)}`)
    assert(psql(`select count(*) from audit_log where tenant_id='${tenantId}' and event_type='manual_discount'`) === '2', 'hay auditoría de descuento nueva')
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
