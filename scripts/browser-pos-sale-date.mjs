// Browser pass for the POS sale date per comanda (multicomanda), against the local Docker Compose stack with the
// PRODUCTION web image. A date picked by hand used to be shared by every comanda: charging another comanda first saved it
// on the wrong day and reset the one that needed it. Now each comanda keeps its own date.
//
//   npm i --prefix /tmp/pptr puppeteer-core                  # once, outside the repo
//   docker build -f docker/web.Dockerfile --target production -t storehub-web-local .
//   docker run -d --name storehub-web-local -p 43114:3000 -e API_URL=http://host.docker.internal:43112 \
//     -e NEXT_PUBLIC_API_URL= storehub-web-local
//   WEB_UPSTREAM_PORT=43114 API_URL=http://localhost:43112 PG_CONTAINER=storehub-kland-postgres-1 \
//     node scripts/browser-pos-sale-date.mjs
// Like the other browser scripts it starts a small proxy (/api/* -> API, the rest -> web) so the browser sees one origin.
//
// It creates its own store (slug e2e-ui-date-*, admin @e2e-ui.invalid) with multicomanda on and the cash module off, drives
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
const SHOTS = process.env.SHOTS_DIR ?? '/tmp/pos-date-shots'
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
const slug = `e2e-ui-date-${Date.now().toString(36)}`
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
const OTHER_DAY = '(no es hoy)'
const hasOtherDay = async () => (await bodyText()).includes(OTHER_DAY)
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
async function pickYesterday() {
  await clickText('•••')
  await clickText('🗓')
  await page.evaluate(() => [...document.querySelectorAll('input[placeholder="Seleccionar fecha"]')].find((x) => x.offsetParent !== null)?.click())
  await sleep(500)
  // Yesterday in the business time zone; on the 1st it is in the previous month (an "outside" day of this month's grid).
  const y = Number(new Date(Date.now() - 86_400_000).toLocaleDateString('en-CA', { timeZone: TZ }).slice(8))
  const picked = await page.evaluate((y, firstOfMonth) => {
    const days = [...document.querySelectorAll('td button, [role="gridcell"] button, button[name="day"]')].filter((b) => b.textContent.trim() === String(y))
    const b = firstOfMonth ? days[0] : days.find((d) => !d.closest('[class*="outside"]')) ?? days[0]
    b?.click(); return !!b
  }, y, y > 27 && new Date().getDate() === 1)
  assert(picked, 'no pude elegir el día de ayer')
  await sleep(500)
  await clickText('Listo', { exact: true })
}
// A sale on another day asks first ("La fecha no es hoy"); a sale on today must not.
async function charge({ otherDay }) {
  await clickText('Cobrar', { exact: true })
  await sleep(800)
  const asked = (await bodyText()).includes('La fecha no es hoy')
  assert(asked === otherDay, otherDay ? 'no pidió confirmar la otra fecha' : 'pidió confirmar otra fecha en una venta de hoy')
  if (asked) await clickText('Sí, registrar en ese día', { exact: true })
  await sleep(2500)
}

try {
  proxy = await startProxy()
  const t = await api('POST', '/api/platform/tenants', { platform: true, body: { name: 'E2E UI Fecha', slug, adminEmail, adminPassword: PASSWORD } })
  assert(t.status === 201 || t.status === 200, `crear tienda: ${t.status} ${JSON.stringify(t.body)}`)
  tenantId = t.body.tenant.id
  psql(`update tenants set config = jsonb_set(jsonb_set(coalesce(config, '{}'), '{modules,multicomanda}', 'true'::jsonb, true), '{modules,cashSessions}', 'false'::jsonb, true) where id = '${tenantId}'`)
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const token = (await api('POST', '/api/auth/login', { body: { email: adminEmail, password: PASSWORD } })).body.accessToken
  const cat = (await api('POST', '/api/admin/categories', { token, body: { name: 'Bebidas' } })).body
  for (const [name, price] of [['Latte UI', 70], ['Galleta UI', 40]]) {
    const r = await api('POST', '/api/admin/products', { token, body: { categoryId: cat.id, name, price, stock: 50 } })
    assert(r.status === 201 || r.status === 200, `crear ${name}: ${r.status}`)
  }

  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
  page = await browser.newPage()
  await page.setViewport({ width: 1366, height: 820 })
  page.on('dialog', async (d) => { results.push({ name: `diálogo nativo: ${d.message()}`, ok: false }); await d.dismiss() })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e)))
  await page.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
  await page.type('input[type="text"]', adminEmail)
  await page.type('input[type="password"]', PASSWORD)
  await clickText('Entrar', { exact: true })
  await page.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 15000 })
  await page.goto(`${WEB}/t/${slug}/admin/pos`, { waitUntil: 'networkidle2' })
  await sleep(2000)

  console.log('\nFecha de la venta por comanda (computadora)')
  await step('Comanda 1 con fecha de ayer muestra la etiqueta "no es hoy"', async () => {
    await addProduct('Latte UI')
    await pickYesterday()
    assert(await hasOtherDay(), 'falta la etiqueta de otra fecha')
    await page.screenshot({ path: `${SHOTS}/01-comanda1-ayer.png` })
  })
  await step('Comanda 2 nueva queda en hoy', async () => {
    await clickText('+ Nueva')
    await addProduct('Galleta UI')
    assert(!(await hasOtherDay()), 'Comanda 2 heredó la fecha de Comanda 1')
  })
  await step('al volver a Comanda 1 sigue su fecha; tras recargar, cada una conserva la suya', async () => {
    await clickText('Comanda 1', { tag: 'span' })
    assert(await hasOtherDay(), 'Comanda 1 perdió su fecha al cambiar de comanda')
    await page.reload({ waitUntil: 'networkidle2' }); await sleep(2000)
    assert(await hasOtherDay(), 'Comanda 1 perdió su fecha al recargar')
    await clickText('Comanda 2', { tag: 'span' })
    assert(!(await hasOtherDay()), 'Comanda 2 tomó otra fecha al recargar')
  })
  await step('cobrar primero Comanda 2 (sin pedir confirmar fecha) y Comanda 1 conserva la fecha de ayer', async () => {
    await charge({ otherDay: false })
    assert(await hasOtherDay(), 'Comanda 1 perdió su fecha al cobrar Comanda 2')
  })
  await step('cobrar Comanda 1 pide confirmar la otra fecha; la comanda que sigue empieza en hoy', async () => {
    await charge({ otherDay: true })
    assert(!(await hasOtherDay()), 'la comanda nueva quedó con la fecha de ayer')
    await page.screenshot({ path: `${SHOTS}/02-tras-cobrar.png` })
  })
  await step('en la base: $40 con fecha de hoy y $70 con fecha de ayer', async () => {
    const rows = psql(`select total, to_char(sale_date at time zone '${TZ}', 'YYYY-MM-DD'), to_char(now() at time zone '${TZ}', 'YYYY-MM-DD') from sales where tenant_id='${tenantId}' order by created_at`).split('\n').map((r) => r.split('|'))
    assert(rows.length === 2, `ventas: ${JSON.stringify(rows)}`)
    const [first, second] = rows
    assert(Number(first[0]) === 40 && first[1] === first[2], `la de $40 no quedó hoy: ${first}`)
    assert(Number(second[0]) === 70 && second[1] < second[2], `la de $70 no quedó ayer: ${second}`)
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
