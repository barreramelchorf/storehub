// Browser pass for the phone behavior of Configuración, Auditoría and Inventario › Categorías, against the local Docker
// Compose stack with the PRODUCTION web image:
//  - Configuración: the "Guardar cambios" bar fixed at the bottom on a phone (and the header button on a computer), module
//    switches, the "hay cambios sin guardar" marker and the warning before leaving the page with unsaved changes.
//  - Auditoría and Categorías: cards on a phone (the tables need 700 and 424 px), 44 px buttons, the delete dialog names the item.
//
//   npm i --prefix /tmp/pptr puppeteer-core                  # once, outside the repo
//   WEB_UPSTREAM_PORT=43114 API_URL=http://localhost:43112 PG_CONTAINER=storehub-kland-postgres-1 \
//     node scripts/browser-admin-mobile-forms.mjs
// Like the other browser scripts it starts a small proxy (/api/* -> API, the rest -> web) so the browser sees one origin.
// It creates its own store (slug e2e-ui-forms-*, admin @e2e-ui.invalid) and deletes it at the end. Localhost only.
// NOT covered: the browser's own "leave site?" prompt on reload or tab close (native, not scriptable here) and the back button.
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')

const WEB = process.env.WEB_URL ?? 'http://localhost:43420'
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 43114)
const API = process.env.API_URL ?? 'http://localhost:43112'
const PG = process.env.PG_CONTAINER ?? 'storehub-kland-postgres-1'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const SHOTS = process.env.SHOTS_DIR ?? '/tmp/admin-forms-shots'
for (const u of [WEB, API]) if (!['localhost', '127.0.0.1'].includes(new URL(u).hostname)) throw new Error('Only localhost')
mkdirSync(SHOTS, { recursive: true })

function startProxy() {
  const apiPort = Number(new URL(API).port)
  const port = Number(new URL(WEB).port)
  return new Promise((resolve) => {
    const srv = http.createServer((req, resp) => {
      const up = http.request({ host: '127.0.0.1', port: req.url.startsWith('/api/') ? apiPort : WEB_UPSTREAM, method: req.method, path: req.url, headers: req.headers }, (r) => { resp.writeHead(r.statusCode, r.headers); r.pipe(resp) })
      up.on('error', () => { resp.statusCode = 502; resp.end() })
      req.pipe(up)
    })
    srv.listen(port, '127.0.0.1', () => resolve(srv))
  })
}

const PASSWORD = 'E2e-Test-Pass1!'
const slug = `e2e-ui-forms-${Date.now().toString(36)}`
const adminEmail = `admin@${slug}.invalid`
const results = []
let page = null, browser, proxy, tenantId = ''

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
async function waitText(text, timeout = 10000) {
  try { await page.waitForFunction((t) => document.body.innerText.includes(t), { timeout }, text) }
  catch { throw new Error(`No apareció "${text}". Texto visible: ${(await bodyText()).replace(/\s+/g, ' ').slice(0, 250)}`) }
}
const visibleRect = (sel) => page.evaluate((s) => { const e = [...document.querySelectorAll(s)].find((x) => x.getBoundingClientRect().width > 0); if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, h: r.height, w: r.width, vh: innerHeight, vw: innerWidth } }, sel)
const clickText = async (text, { tag = 'button', exact = false } = {}) => {
  const ok = await page.evaluate((t, tag, exact) => {
    const e = [...document.querySelectorAll(tag)].find((x) => (exact ? x.textContent.trim() === t : x.textContent.trim().startsWith(t)) && x.getBoundingClientRect().width > 0 && !x.disabled)
    e?.click(); return !!e
  }, text, tag, exact)
  if (!ok) throw new Error(`No hay <${tag}> con "${text}". Texto visible: ${(await bodyText()).replace(/\s+/g, ' ').slice(0, 200)}`)
  await sleep(500)
}
const switchChecked = (label) => page.evaluate((l) => { const e = [...document.querySelectorAll('[role="switch"]')].find((x) => x.textContent.includes(l)); return e ? e.getAttribute('aria-checked') === 'true' : null }, label)

try {
  proxy = await startProxy()
  const t = await api('POST', '/api/platform/tenants', { platform: true, body: { name: 'E2E UI Formularios', slug, adminEmail, adminPassword: PASSWORD } })
  assert(t.status === 201 || t.status === 200, `crear tienda: ${t.status} ${JSON.stringify(t.body)}`)
  tenantId = t.body.tenant.id
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const token = (await api('POST', '/api/auth/login', { body: { email: adminEmail, password: PASSWORD } })).body.accessToken
  const cat = await api('POST', '/api/admin/categories', { token, body: { name: 'Bebidas calientes de la casa', description: 'Café, té y chocolate' } })
  assert(cat.status === 201 || cat.status === 200, `crear categoría: ${cat.status}`)

  // Two audit events with a payload, so the cards are tested with real rows (an empty list shows a card-like message too).
  psql(`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload)
        select '${tenantId}', u.id, 'price_override', 'sale', 'sale-1', '{"productName":"Latte","from":70,"to":60}'::jsonb from users u where u.tenant_id = '${tenantId}' limit 1`)
  psql(`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload)
        select '${tenantId}', u.id, 'product_deleted', 'product', 'product-1', '{}'::jsonb from users u where u.tenant_id = '${tenantId}' limit 1`)

  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
  page = await browser.newPage()
  const pageErrors = []; page.on('pageerror', (e) => pageErrors.push(String(e)))
  const dialogs = []; page.on('dialog', async (d) => { dialogs.push(`${d.type()}: ${d.message()}`); await d.dismiss() })
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  await page.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
  await page.type('input[type="text"]', adminEmail)
  await page.type('input[type="password"]', PASSWORD)
  await clickText('Entrar', { exact: true })
  await page.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 15000 })

  console.log('\nConfiguración en celular (390 px)')
  await page.goto(`${WEB}/t/${slug}/admin/settings`, { waitUntil: 'networkidle2' })
  await waitText('Multicomanda'); await sleep(800)
  await step('la barra "Guardar cambios" queda fija abajo, mide 44 px o más y el botón del encabezado se oculta', async () => {
    const bar = await visibleRect('[data-testid="sticky-save-bar"]')
    assert(bar, 'no hay barra de guardado')
    assert(Math.abs(bar.bottom - bar.vh) <= 1, `la barra no está pegada abajo (bottom ${bar.bottom}, alto ${bar.vh})`)
    const btn = await visibleRect('[data-testid="sticky-save-bar"] button')
    assert(btn.h >= 44, `el botón mide ${btn.h} px`)
    const header = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.textContent.trim() === 'Guardar cambios' && b.getBoundingClientRect().width > 0).length)
    assert(header === 1, `botones "Guardar cambios" visibles: ${header} (debe ser solo el de la barra)`)
    await page.screenshot({ path: `${SHOTS}/01-config-celular.png` })
  })
  await step('al abrir no hay cambios sin guardar; un interruptor mide 44 px o más', async () => {
    assert(!(await bodyText()).includes('Hay cambios sin guardar'), 'aparece "cambios sin guardar" sin haber tocado nada')
    const sw = await visibleRect('[role="switch"]')
    assert(sw && sw.h >= 44, `interruptor de ${sw?.h} px`)
    assert(sw.right <= sw.vw, 'el interruptor se sale de la pantalla')
  })
  await step('encender "Multicomanda" lo marca y avisa "Hay cambios sin guardar"', async () => {
    assert((await switchChecked('Multicomanda')) === false, 'Multicomanda empieza encendido')
    await clickText('Multicomanda')
    assert((await switchChecked('Multicomanda')) === true, 'el interruptor no cambió')
    await waitText('Hay cambios sin guardar')
    await page.screenshot({ path: `${SHOTS}/02-config-cambios.png` })
  })
  await step('tocar un enlace del menú con cambios pide confirmar; "Seguir editando" se queda y no pierde el cambio', async () => {
    await page.evaluate(() => document.querySelector('a[href$="/admin/sales"]')?.click())
    await waitText('Hay cambios sin guardar')
    await waitText('Seguir editando')
    assert(page.url().endsWith('/admin/settings'), `navegó a ${page.url()}`)
    await clickText('Seguir editando', { exact: true })
    assert(page.url().endsWith('/admin/settings'), 'salió de Configuración al elegir seguir editando')
    assert((await switchChecked('Multicomanda')) === true, 'se perdió el cambio')
  })
  await step('"Salir sin guardar" sí navega', async () => {
    await page.evaluate(() => document.querySelector('a[href$="/admin/sales"]')?.click())
    await waitText('Salir sin guardar')
    await clickText('Salir sin guardar', { exact: true })
    await page.waitForFunction(() => location.pathname.endsWith('/admin/sales'), { timeout: 10000 })
  })
  await step('al volver, el cambio no se guardó; guardar desde la barra confirma y ya no avisa al salir', async () => {
    await page.goto(`${WEB}/t/${slug}/admin/settings`, { waitUntil: 'networkidle2' })
    await waitText('Multicomanda'); await sleep(600)
    assert((await switchChecked('Multicomanda')) === false, 'el cambio se guardó sin pedirlo')
    await clickText('Multicomanda')
    await page.evaluate(() => [...document.querySelectorAll('[data-testid="sticky-save-bar"] button')][0]?.click())
    await waitText('Guardado')
    await sleep(800)
    assert(!(await bodyText()).includes('Hay cambios sin guardar'), 'sigue avisando de cambios tras guardar')
    assert(psql(`select config->'modules'->>'multicomanda' from tenants where id='${tenantId}'`) === 'true', 'no quedó guardado en la base de datos')
    await page.evaluate(() => document.querySelector('a[href$="/admin/sales"]')?.click())
    await page.waitForFunction(() => location.pathname.endsWith('/admin/sales'), { timeout: 10000 })
  })

  console.log('\nAuditoría en celular')
  await step('Auditoría muestra una tarjeta por evento (no la tabla); el detalle se abre y mide 44 px', async () => {
    await page.goto(`${WEB}/t/${slug}/admin/audit`, { waitUntil: 'networkidle2' }); await sleep(1000)
    const cards = await page.evaluate(() => [...document.querySelectorAll('[data-testid="audit-cards"] > .card')].filter((c) => c.getBoundingClientRect().width > 0).map((c) => c.innerText))
    assert(cards.length === 2, `tarjetas: ${cards.length} (se sembraron 2 eventos)`)
    assert(cards.some((t) => t.includes('price_override')) && cards.some((t) => t.includes('product_deleted')), `tarjetas sin los eventos: ${cards.map((t) => t.slice(0, 30))}`)
    assert(!cards.some((t) => t.includes('Sin eventos')), 'se muestra "Sin eventos" con eventos')
    const table = await page.evaluate(() => [...document.querySelectorAll('table')].some((t) => t.getBoundingClientRect().width > 0))
    assert(!table, 'la tabla se ve en celular')
    const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    assert(over <= 0, `la página se desplaza ${over} px de lado`)
    const sum = await visibleRect('[data-testid="audit-cards"] summary')
    assert(sum, 'falta "Ver detalle" en el evento con payload')
    assert(sum.h >= 44, `"Ver detalle" mide ${sum.h} px`)
    assert(cards.filter((t) => t.includes('Ver detalle')).length === 1, 'el evento sin payload no debe ofrecer "Ver detalle"')
    await page.evaluate(() => document.querySelector('[data-testid="audit-cards"] summary')?.click()); await sleep(400)
    assert((await bodyText()).includes('"productName": "Latte"'), 'el detalle no muestra el payload')
    await page.screenshot({ path: `${SHOTS}/03-auditoria-celular.png`, fullPage: true })
  })
  await step('Auditoría sin eventos muestra el mensaje de lista vacía', async () => {
    await page.select('select[aria-label="Tipo de evento"]', 'user_created'); await sleep(1000)
    await waitText('Sin eventos registrados')
  })

  console.log('\nInventario › Categorías en celular')
  await step('Categorías muestra tarjetas con botones de 44 px y el borrado nombra la categoría', async () => {
    await page.goto(`${WEB}/t/${slug}/admin/inventory`, { waitUntil: 'networkidle2' }); await sleep(800)
    await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent.trim() === 'Categorías')?.click()); await sleep(1000)
    const cards = await page.evaluate(() => [...document.querySelectorAll('[data-testid="category-cards"] > .card')].filter((c) => c.getBoundingClientRect().width > 0).length)
    assert(cards === 1, `tarjetas de categoría: ${cards}`)
    const hs = await page.$$eval('[data-testid="category-cards"] button', (bs) => bs.map((b) => Math.round(b.getBoundingClientRect().height)))
    assert(hs.length === 3 && hs.every((h) => h >= 44), `alturas de los botones: ${hs}`)
    const table = await page.evaluate(() => [...document.querySelectorAll('table')].some((t) => t.getBoundingClientRect().width > 0))
    assert(!table, 'la tabla se ve en celular')
    await page.screenshot({ path: `${SHOTS}/04-categorias-celular.png`, fullPage: true })
    await page.evaluate(() => [...document.querySelectorAll('[data-testid="category-cards"] button')].find((b) => b.textContent.trim() === 'Eliminar')?.click())
    await waitText('Eliminar categoría')
    assert((await bodyText()).includes('"Bebidas calientes de la casa"'), 'el diálogo de borrado no nombra la categoría')
    await clickText('Cancelar', { exact: true })
  })

  console.log('\nComputadora (1280 px)')
  await step('en computadora no hay barra fija y el botón "Guardar cambios" sigue en el encabezado', async () => {
    await page.setViewport({ width: 1280, height: 800 })
    await page.goto(`${WEB}/t/${slug}/admin/settings`, { waitUntil: 'networkidle2' }); await waitText('Multicomanda'); await sleep(600)
    assert(!(await visibleRect('[data-testid="sticky-save-bar"]')), 'la barra fija se ve en computadora')
    const header = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.textContent.trim() === 'Guardar cambios' && b.getBoundingClientRect().width > 0).length)
    assert(header === 1, `botones "Guardar cambios" visibles: ${header}`)
    await page.screenshot({ path: `${SHOTS}/05-config-computadora.png` })
  })
  await step('sin errores de página ni diálogos nativos', async () => {
    assert(pageErrors.length === 0, pageErrors.join(' | '))
    assert(dialogs.length === 0, dialogs.join(' | '))
  })
} catch (e) {
  results.push({ name: 'script', ok: false, error: String(e?.stack ?? e) })
  console.log('ERROR', e)
} finally {
  try { await browser?.close() } catch { /* */ }
  if (tenantId) {
    try {
      psql(`delete from tenants where id='${tenantId}'`)
      console.log(`\nLimpieza: tienda de prueba borrada (restan ${psql(`select count(*) from tenants where id='${tenantId}'`)}).`)
    } catch (e) { console.log('Limpieza falló', e.message) }
  }
  proxy?.close()
}
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} pasos ok. Capturas en ${SHOTS}`)
process.exit(failed.length ? 1 : 0)
