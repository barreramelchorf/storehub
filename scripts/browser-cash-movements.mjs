// Browser pass for cash movements (entries/exits of cash in the open cash session), against the local Docker Compose stack
// with the PRODUCTION web image. Until the shared browser suite (apps/web/e2e-browser) exists, this is the headless script
// AGENTS.md accepts. Spec: .kiro/specs/cash-sessions.md (Fase 2A).
//
//   npm i --prefix /tmp/pptr puppeteer-core                  # once, outside the repo
//   docker build -f docker/web.Dockerfile --target production -t storehub-caja-web-prod .
//   docker run -d --name storehub-caja-web-prod --network storehub-caja_default -p 43415:3000 \
//     -e API_URL=http://api:3001 -e NEXT_PUBLIC_API_URL=http://localhost:43416 storehub-caja-web-prod
//   node scripts/browser-cash-movements.mjs
// In real deployments the ingress sends /api/* to the API and the rest to the web. Locally the script starts that small
// proxy itself on :43416 (-> web :43415, API :43412), so the browser talks to one origin like in production.
//
// It creates its own store (slug e2e-ui-cash-*, users @e2e-ui.invalid), drives the real UI as a cashier on a phone and as a
// manager on a desktop, and deletes the store at the end. Refuses to run against anything but localhost.
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')

const WEB = process.env.WEB_URL ?? 'http://localhost:43416'
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 43415)
const API = process.env.API_URL ?? 'http://localhost:43412'
const PG = process.env.PG_CONTAINER ?? 'storehub-caja-postgres-1'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const SHOTS = process.env.SHOTS_DIR ?? '/tmp/caja-shots'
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
const slug = `e2e-ui-cash-${Date.now().toString(36)}`
const adminEmail = `admin@${slug}.invalid`
const cashierEmail = `cashier@${slug}.invalid`
const managerEmail = `manager@${slug}.invalid`
const results = []
let activePage = null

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
    await activePage?.screenshot({ path: `${SHOTS}/fail-${results.length}.png` }).catch(() => {})
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }
const bodyText = (page) => page.evaluate(() => document.body.innerText)
async function waitText(page, text, timeout = 12000) {
  try { await page.waitForFunction((t) => document.body.innerText.includes(t), { timeout }, text) }
  catch { throw new Error(`No apareció "${text}". Texto visible: ${(await bodyText(page)).replace(/\s+/g, ' ').slice(0, 300)}`) }
}
async function waitGone(page, text, timeout = 12000) {
  try { await page.waitForFunction((t) => !document.body.innerText.includes(t), { timeout }, text) }
  catch { throw new Error(`Sigue visible "${text}"`) }
}
async function clickText(page, text, { tag = 'button', exact = false, last = false } = {}) {
  const h = await page.evaluateHandle((t, tag, exact, last) => {
    const els = [...document.querySelectorAll(tag)].filter((e) => !e.disabled && (exact ? e.textContent.trim() === t : e.textContent.includes(t)) && e.offsetParent !== null)
    return last ? els[els.length - 1] : els[0]
  }, text, tag, exact, last)
  const el = h.asElement()
  if (!el) throw new Error(`No hay <${tag}> con "${text}". Texto visible: ${(await bodyText(page)).replace(/\s+/g, ' ').slice(0, 200)}`)
  await el.click()
}
async function btnClick(page, testId) { await (await visible(page, testId)).asElement().click() }
async function typeInto(page, selector, value) {
  await page.waitForSelector(selector, { timeout: 8000 })
  await page.$eval(selector, (e) => { e.focus(); e.select() })
  await page.keyboard.press('Backspace')
  if (value) await page.type(selector, value)
}
const heightOf = (page, selector) => page.$eval(selector, (e) => e.getBoundingClientRect().height)
const confirmBtn = (page, label) => page.evaluateHandle((l) => [...document.querySelectorAll('button')].filter((b) => b.textContent.trim() === l && b.offsetParent !== null).pop(), label)
async function shot(page, name) { await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false }) }
async function notStuck(page, label) {
  await sleep(1500)
  const t = await bodyText(page)
  assert(!t.includes('Cargando...'), `${label}: se quedó en "Cargando..."`)
  assert(!/Application error|Internal Server Error|This page could not be found/i.test(t), `${label}: página de error`)
}
function trackDialogs(page, sink) { page.on('dialog', async (d) => { sink.push(`${d.type()}: ${d.message()}`); await d.dismiss() }) }
const launch = () => puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
async function login(page, email) {
  await page.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
  await typeInto(page, 'input[type="text"]', email)
  await typeInto(page, 'input[type="password"]', PASSWORD)
  await clickText(page, 'Entrar')
  await page.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 15000 })
  await sleep(800)
}
async function logout(page) { await clickText(page, 'Cerrar sesión'); await page.waitForFunction(() => location.pathname.endsWith('/login'), { timeout: 10000 }) }
async function navLinks(page) {
  return page.evaluate((slug) => [...new Set([...document.querySelectorAll('aside a, nav a')].map((a) => a.getAttribute('href')).filter((h) => h && h.startsWith(`/t/${slug}/admin`) && !h.endsWith('/profile')))], slug)
}
const rows = (reason) => Number(psql(`select count(*) from cash_movements where tenant_id='${tenantId}' and reason='${reason}'`))

let tenantId = ''
let adminToken = ''
const dialogs = []
let browserM, browserD, proxy

// The POS renders its header twice (desktop and phone layouts, one hidden by CSS): use the visible element.
async function visible(page, testId) {
  await page.waitForFunction((id) => [...document.querySelectorAll(`[data-testid="${id}"]`)].some((e) => e.offsetParent !== null), { timeout: 10000 }, testId)
  return page.evaluateHandle((id) => [...document.querySelectorAll(`[data-testid="${id}"]`)].find((e) => e.offsetParent !== null), testId)
}
const visibleCajaButton = (page) => visible(page, 'cash-sheet-open')
// "Caja" button → "Caja" panel → a row (Entrada / Salida / Cerrar caja).
async function openCajaRow(page, row) {
  await (await visibleCajaButton(page)).asElement().click()
  await (await visible(page, row)).asElement().click()
}
async function openMovementDialog(page, direction = 'out') {
  await openCajaRow(page, `cash-movement-${direction}`)
  await waitText(page, 'Registra el efectivo que entra o sale')
}
async function openCloseDialog(page) {
  await openCajaRow(page, 'cash-close-open')
  await waitText(page, 'Cerrar caja')
}
async function fill(page, { direction = 'out', category, amount, reason }) {
  await page.click(`[data-testid="cash-mv-dir-${direction}"]`)
  if (category) await page.select('#cash-mv-category', category)
  await typeInto(page, '#cash-mv-amount', amount)
  await typeInto(page, '#cash-mv-reason', reason)
}

try {
  proxy = await startProxy()
  const t = await api('POST', '/api/platform/tenants', { platform: true, body: { name: 'E2E UI Caja', slug, adminEmail, adminPassword: PASSWORD } })
  assert(t.status === 201 || t.status === 200, `crear tienda: ${t.status} ${JSON.stringify(t.body)}`)
  tenantId = t.body.tenant.id
  psql(`update tenants set config = jsonb_set(coalesce(config, '{}'), '{modules,cashSessions}', 'true'::jsonb, true) where id = '${tenantId}'`)
  // New store admins must change their password first (server-enforced since SE-3): clear it before using the admin.
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  adminToken = (await api('POST', '/api/auth/login', { body: { email: adminEmail, password: PASSWORD } })).body.accessToken
  const roles = (await api('GET', '/api/admin/roles', { token: adminToken })).body
  for (const [email, role] of [[cashierEmail, 'cajero'], [managerEmail, 'gerente']]) {
    const u = await api('POST', '/api/admin/users', { token: adminToken, body: { email, password: PASSWORD, roleId: roles.find((r) => r.name === role).id } })
    assert(u.status === 201 || u.status === 200, `crear ${role}: ${u.status}`)
  }
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const cat = (await api('POST', '/api/admin/categories', { token: adminToken, body: { name: 'Bebidas' } })).body
  const prod = (await api('POST', '/api/admin/products', { token: adminToken, body: { categoryId: cat.id, name: 'Galleta UI', price: 40, stock: 50 } })).body
  // The day starts with a 1,000 float and 200 in cash sales (made through the API as the cashier).
  const cashierToken = (await api('POST', '/api/auth/login', { body: { email: cashierEmail, password: PASSWORD } })).body.accessToken
  assert((await api('POST', '/api/admin/cash-session/open', { token: cashierToken, body: { openingFloat: 1000 } })).status === 201, 'abrir caja')
  assert((await api('POST', '/api/admin/sales', { token: cashierToken, body: { items: [{ productId: prod.id, quantity: 5, unitPrice: 40 }], paymentMethod: 'cash', clientRequestId: crypto.randomUUID() } })).status === 201, 'venta en efectivo')

  // ── Cashier on a phone ────────────────────────────────────────────────────
  browserM = await launch()
  const phone = await browserM.newPage()
  await phone.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  trackDialogs(phone, dialogs)
  activePage = phone
  console.log('\nCajero en celular (390 x 844, imagen de producción de la web)')
  await step('inicia sesión como cajero y ve el botón "Caja" en el POS', async () => {
    await login(phone, cashierEmail)
    await phone.goto(`${WEB}/t/${slug}/admin/pos`, { waitUntil: 'networkidle2' })
    const btn = (await visibleCajaButton(phone)).asElement()
    assert((await btn.evaluate((e) => e.textContent)).includes('Caja'), 'falta el texto del botón')
    const h = await btn.evaluate((e) => e.getBoundingClientRect().height)
    assert(h >= 44, `el botón mide ${h}px (mínimo 44)`)
    const w = await btn.evaluate((e) => e.getBoundingClientRect().right <= window.innerWidth)
    assert(w, 'el botón se sale de la pantalla del celular')
    await shot(phone, '01-pos-celular')
  })
  await step('el panel "Caja" ofrece entrada, salida y, al final, cerrar caja; cada acción abre lo suyo', async () => {
    await btnClick(phone, 'cash-sheet-open')
    const rows = await phone.$$eval('[role="dialog"][aria-label="Caja"] button[data-testid]', (bs) => bs.map((b) => [b.dataset.testid, Math.round(b.getBoundingClientRect().height)]))
    assert(JSON.stringify(rows.map((r) => r[0])) === JSON.stringify(['cash-movement-in', 'cash-movement-out', 'cash-close-open']), `filas: ${JSON.stringify(rows)}`)
    assert(rows.every((r) => r[1] >= 44), `filas de menos de 44 px: ${JSON.stringify(rows)}`)
    assert((await bodyText(phone)).includes('fondo $1,000.00'), 'el panel no muestra el fondo')
    await shot(phone, '01b-panel-caja')
    await (await visible(phone, 'cash-movement-in')).asElement().click()
    await waitText(phone, 'Registra el efectivo que entra o sale')
    assert(await phone.$eval('[data-testid="cash-mv-dir-in"]', (e) => e.getAttribute('aria-pressed') === 'true'), '"Entrada de efectivo" no abre con Entrada elegida')
    await clickText(phone, 'Cancelar')
    await openMovementDialog(phone, 'out')
    assert(await phone.$eval('[data-testid="cash-mv-dir-out"]', (e) => e.getAttribute('aria-pressed') === 'true'), '"Salida de efectivo" no abre con Salida elegida')
    await clickText(phone, 'Cancelar')
  })
  await step('el formulario cabe en el celular y todos sus controles miden 40 px o más', async () => {
    await openMovementDialog(phone)
    for (const sel of ['[data-testid="cash-mv-dir-out"]', '[data-testid="cash-mv-dir-in"]', '#cash-mv-category', '#cash-mv-amount', '#cash-mv-reason']) {
      const h = await heightOf(phone, sel)
      assert(h >= 40, `${sel} mide ${h}px`)
    }
    const hb = await phone.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.textContent.includes('Registrar salida') || b.textContent.trim() === 'Cancelar').map((b) => b.getBoundingClientRect().height))
    assert(hb.length === 2 && hb.every((h) => h >= 40), `botones del formulario: ${hb}`)
    const cats = await phone.$$eval('#cash-mv-category option', (o) => o.map((x) => x.textContent))
    assert(JSON.stringify(cats) === JSON.stringify(['Insumos', 'Pago a personal', 'Servicios', 'Retiro de efectivo', 'Otro']), `categorías de salida: ${cats}`)
    await phone.click('[data-testid="cash-mv-dir-in"]')
    const cin = await phone.$$eval('#cash-mv-category option', (o) => o.map((x) => x.textContent))
    assert(JSON.stringify(cin) === JSON.stringify(['Fondo adicional', 'Otro']), `categorías de entrada: ${cin}`)
    await phone.click('[data-testid="cash-mv-dir-out"]')
    await shot(phone, '02-formulario-celular')
  })
  await step('montos inválidos (0, 12.345, negativo, más de $100,000) y motivo vacío dejan el botón deshabilitado', async () => {
    const disabled = () => phone.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Registrar salida')).disabled)
    await typeInto(phone, '#cash-mv-reason', 'Hielo y vasos')
    for (const bad of ['0', '12.345', '-5', '100000.01', 'abc', '']) {
      await typeInto(phone, '#cash-mv-amount', bad)
      assert(await disabled(), `"${bad}" no debería poder enviarse`)
    }
    await typeInto(phone, '#cash-mv-amount', '12.345')
    await waitText(phone, 'máximo 2 decimales')
    await typeInto(phone, '#cash-mv-amount', '150')
    await typeInto(phone, '#cash-mv-reason', '  ')
    assert(await disabled(), 'el motivo en blanco no debería poder enviarse')
    await typeInto(phone, '#cash-mv-reason', 'ab')
    assert(await disabled(), 'un motivo de 2 letras no debería poder enviarse')
  })
  await step('registra una salida de Insumos por $150: toast, fila en la base, sin diálogos nativos', async () => {
    await typeInto(phone, '#cash-mv-reason', 'Hielo y vasos')
    await clickText(phone, 'Registrar salida')
    await waitText(phone, 'Salida de $150.00 registrada')
    assert(rows('Hielo y vasos') === 1, 'no quedó una fila')
    assert(psql(`select direction||':'||category||':'||amount_cents from cash_movements where tenant_id='${tenantId}' and reason='Hielo y vasos'`) === 'out:supplies:15000', 'datos guardados incorrectos')
    assert(dialogs.length === 0, `diálogos nativos: ${dialogs}`)
    await shot(phone, '03-salida-registrada')
  })
  await step('doble toque en "Registrar": una sola fila', async () => {
    await openMovementDialog(phone)
    await fill(phone, { category: 'services', amount: '20', reason: 'Agua doble toque' })
    await phone.evaluate(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes('Registrar salida')); b.click(); b.click(); b.click() })
    await waitText(phone, 'Salida de $20.00 registrada')
    await sleep(800)
    assert(rows('Agua doble toque') === 1, `filas: ${rows('Agua doble toque')}`)
  })
  await step('una entrada de Fondo adicional ($50)', async () => {
    await openMovementDialog(phone)
    await fill(phone, { direction: 'in', category: 'extra_float', amount: '50', reason: 'Cambio del gerente' })
    await clickText(phone, 'Registrar entrada')
    await waitText(phone, 'Entrada de $50.00 registrada')
    assert(rows('Cambio del gerente') === 1, 'no quedó la entrada')
  })
  await step('salida mayor al efectivo esperado: avisa sin cifras, Cancelar no registra, confirmar sí registra', async () => {
    await openMovementDialog(phone)
    await fill(phone, { category: 'cash_withdrawal', amount: '5000', reason: 'Retiro a caja fuerte' })
    await clickText(phone, 'Registrar salida')
    await waitText(phone, 'Salida mayor al efectivo esperado')
    const t = await bodyText(phone)
    assert(t.includes('mayor que el efectivo que debería haber'), 'falta el texto del aviso')
    assert(!/1,?030|1,?080/.test(t), 'el aviso revela el esperado')
    assert(rows('Retiro a caja fuerte') === 0, 'se registró antes de confirmar')
    await shot(phone, '04-aviso-salida-mayor')
    await clickText(phone, 'Cancelar', { last: true })
    await waitGone(phone, 'Salida mayor al efectivo esperado')
    assert(rows('Retiro a caja fuerte') === 0, 'Cancelar registró el movimiento')
    await clickText(phone, 'Registrar salida')
    await waitText(phone, 'Salida mayor al efectivo esperado')
    await clickText(phone, 'Sí, registrar')
    await waitText(phone, 'Salida de $5,000.00 registrada')
    assert(rows('Retiro a caja fuerte') === 1, 'no se registró al confirmar')
  })
  await step('el formulario lista lo registrado en esta caja (sin esperado ni totales)', async () => {
    await openMovementDialog(phone)
    await phone.waitForSelector('[data-testid="cash-mv-recent"] li', { timeout: 8000 })
    const items = await phone.$$eval('[data-testid="cash-mv-recent"] li', (l) => l.map((x) => x.textContent))
    assert(items.length === 4, `movimientos listados: ${items.length}`)
    const t = await bodyText(phone)
    assert(!/esperado:|Efectivo esperado/i.test(t.replace('Salida mayor al efectivo esperado', '')), 'se ve el esperado')
    await clickText(phone, 'Cancelar')
  })
  await step('el cajero no ve "Caja" en el menú y /cash/movements lo manda a otra sección', async () => {
    await phone.goto(`${WEB}/t/${slug}/admin/pos`, { waitUntil: 'networkidle2' })
    const links = await navLinks(phone)
    assert(!links.some((h) => h.includes('/cash')), `el menú del cajero tiene Caja: ${links}`)
    await phone.goto(`${WEB}/t/${slug}/admin/cash/movements`, { waitUntil: 'networkidle2' })
    await sleep(2500)
    const t = await bodyText(phone)
    assert(!phone.url().includes('/cash'), `se quedó en ${phone.url()}`)
    assert(!t.includes('Neto del periodo'), 'el cajero vio la pantalla de movimientos')
    const api403 = await api('GET', '/api/admin/cash-movements', { token: cashierToken })
    assert(api403.status === 403, `la API respondió ${api403.status}`)
  })

  // ── Manager on a desktop ─────────────────────────────────────────────────
  browserD = await launch()
  const desk = await browserD.newPage()
  await desk.setViewport({ width: 1280, height: 900 })
  trackDialogs(desk, dialogs)
  activePage = desk
  console.log('\nGerente (escritorio)')
  await step('inicia sesión, abre cada sección del menú y la recarga con la sesión abierta sin quedarse en "Cargando..."', async () => {
    await login(desk, managerEmail)
    const links = await navLinks(desk)
    assert(links.some((h) => h.endsWith('/cash')), `el gerente no ve Caja: ${links}`)
    for (const href of links) {
      await desk.goto(`${WEB}${href}`, { waitUntil: 'networkidle2' })
      await notStuck(desk, href)
      await desk.reload({ waitUntil: 'networkidle2' })
      await notStuck(desk, `${href} (recarga)`)
    }
  })
  await step('Caja → Movimientos: lista, totales por categoría y del periodo', async () => {
    await desk.goto(`${WEB}/t/${slug}/admin/cash`, { waitUntil: 'networkidle2' })
    await clickText(desk, 'Movimientos', { tag: 'a' })
    await waitText(desk, 'Neto del periodo')
    await desk.waitForSelector('tr[data-testid="movement-row"]', { timeout: 8000 })
    assert((await desk.$$('tr[data-testid="movement-row"]')).length === 4, 'deben verse 4 movimientos')
    const txt = (sel) => desk.$eval(sel, (e) => e.textContent)
    assert(await txt('[data-testid="total-in"]') === '$50.00', `entradas: ${await txt('[data-testid="total-in"]')}`)
    assert(await txt('[data-testid="total-out"]') === '$5,170.00', `salidas: ${await txt('[data-testid="total-out"]')}`)
    assert(await txt('[data-testid="total-net"]') === '-$5,120.00', `neto: ${await txt('[data-testid="total-net"]')}`)
    const cats = await desk.$$eval('[data-testid="category-total"]', (e) => e.map((x) => x.textContent))
    assert(cats.length === 4 && cats.some((c) => c.includes('Insumos') && c.includes('$150.00')), `por categoría: ${cats}`)
    await shot(desk, '05-movimientos-gerente')
  })
  await step('filtros: tipo, categoría y estado cambian la lista y los totales', async () => {
    await desk.select('select[aria-label="Tipo"]', 'in')
    await sleep(900)
    assert((await desk.$$('tr[data-testid="movement-row"]')).length === 1, 'solo la entrada')
    assert(await desk.$eval('[data-testid="total-out"]', (e) => e.textContent) === '$0.00', 'las salidas deben ser $0')
    await desk.select('select[aria-label="Tipo"]', '')
    await desk.select('select[aria-label="Categoría"]', 'supplies')
    await sleep(900)
    assert((await desk.$$('tr[data-testid="movement-row"]')).length === 1, 'solo Insumos')
    await clickText(desk, 'Limpiar filtros')
    await desk.select('select[aria-label="Estado"]', 'voided')
    await waitText(desk, 'No hay movimientos con estos filtros')
    await clickText(desk, 'Limpiar filtros')
    await desk.select('select[aria-label="Usuario"]', await desk.$eval('select[aria-label="Usuario"] option:last-child', (o) => o.value))
    await sleep(900)
    assert((await desk.$$('tr[data-testid="movement-row"]')).length === 4, 'el filtro de usuario (cajero) debe dejar los 4')
    await clickText(desk, 'Limpiar filtros')
  })
  await step('anular: exige motivo, no usa diálogos nativos, marca el movimiento y deja de sumar', async () => {
    const big = await desk.evaluateHandle(() => [...document.querySelectorAll('tr[data-testid="movement-row"]')].find((r) => r.textContent.includes('Retiro a caja fuerte')))
    await (await big.asElement().$('[data-testid="void-movement"]')).click()
    await waitText(desk, 'Anular movimiento')
    const dis = () => desk.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Anular movimiento').disabled)
    assert(await dis(), 'sin motivo no debe poder anular')
    await typeInto(desk, '#void-reason', 'ab')
    assert(await dis(), 'con 2 letras no debe poder anular')
    await typeInto(desk, '#void-reason', 'Era una prueba')
    assert(!(await dis()), 'con motivo debe poder anular')
    await clickText(desk, 'Anular movimiento', { last: true })
    await waitGone(desk, 'Ya no contará en el cierre')
    await desk.waitForFunction(() => document.querySelector('[data-testid="total-out"]').textContent === '$170.00', { timeout: 8000 })
    assert(await desk.$eval('[data-testid="total-voided"]', (e) => e.textContent) === '1', 'debe haber 1 anulado')
    const voided = await desk.$$eval('tr[data-voided="true"]', (r) => r.map((x) => x.textContent))
    assert(voided.length === 1 && voided[0].includes('Anulado') && voided[0].includes('Era una prueba'), `fila anulada: ${voided}`)
    assert(psql(`select (voided_at is not null)::text||':'||void_reason from cash_movements where tenant_id='${tenantId}' and reason='Retiro a caja fuerte'`) === 'true:Era una prueba', 'la fila no quedó anulada en la base')
    assert(Number(psql(`select count(*) from audit_log where tenant_id='${tenantId}' and event_type='cash_movement_voided'`)) === 1, 'falta el evento de auditoría')
    assert(dialogs.length === 0, `diálogos nativos: ${dialogs}`)
    await shot(desk, '06-anulado')
  })
  await step('Caja → Sesiones: entradas y salidas de la sesión y su lista de movimientos', async () => {
    await desk.goto(`${WEB}/t/${slug}/admin/cash`, { waitUntil: 'networkidle2' })
    await desk.waitForSelector('[data-testid="session-in"]', { timeout: 8000 })
    assert(await desk.$eval('[data-testid="session-in"]', (e) => e.textContent) === '$50.00', 'entradas de la sesión')
    assert(await desk.$eval('[data-testid="session-out"]', (e) => e.textContent) === '$170.00', 'salidas de la sesión (sin el anulado)')
    await desk.click('[data-testid="session-movements"]')
    await desk.waitForSelector('[data-testid="session-movements-list"] [data-testid="movement-row"]', { timeout: 8000 })
    assert((await desk.$$('[data-testid="session-movements-list"] [data-testid="movement-row"]')).length === 4, 'la sesión debe listar 4 (uno anulado)')
    assert((await bodyText(desk)).includes('Anulado'), 'falta la marca de anulado')
    await clickText(desk, 'Cerrar', { exact: true })
  })
  await step('Auditoría: los eventos propios se pueden filtrar', async () => {
    await desk.goto(`${WEB}/t/${slug}/admin/audit`, { waitUntil: 'networkidle2' })
    await desk.select('select', 'cash_movement_created')
    await waitText(desk, 'cash_movement_created')
    assert((await desk.$$eval('tbody tr', (r) => r.length)) === 4, 'deben ser 4 eventos de registro')
    await desk.select('select', 'cash_movement_voided')
    await desk.waitForFunction(() => document.body.innerText.includes('cash_movement_voided') && !document.body.innerText.includes('cash_movement_created'), { timeout: 8000 })
  })
  await step('Caja → Movimientos en celular (tarjetas) sin desbordar la pantalla', async () => {
    const p = await browserD.newPage()
    await p.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await p.goto(`${WEB}/t/${slug}/admin/cash/movements`, { waitUntil: 'networkidle2' })
    await p.waitForSelector('div[data-testid="movement-row"]', { timeout: 8000 })
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    assert(!overflow, 'la pantalla se desborda en horizontal')
    await shot(p, '07-movimientos-celular')
    await p.close()
  })
  await logoutDesk(desk)

  // ── Close from the POS: the count matches ────────────────────────────────
  activePage = phone
  console.log('\nCierre')
  await step('el cajero cierra la caja contando $1,080: cuadra y el resumen lista los movimientos (anulado marcado)', async () => {
    // 1000 float + 200 sales + 50 in - 150 - 20 = 1080 (the 5,000 withdrawal was voided)
    await phone.goto(`${WEB}/t/${slug}/admin/pos`, { waitUntil: 'networkidle2' })
    await openCloseDialog(phone)
    await sleep(300)
    await phone.keyboard.type('1080') // the count field has autoFocus
    await clickText(phone, 'Cerrar caja', { last: true })
    await waitText(phone, 'Resumen de cierre')
    const t = await bodyText(phone)
    assert(t.includes('Cuadra'), `no cuadra: ${t.replace(/\s+/g, ' ').slice(0, 400)}`)
    assert(t.includes('Entradas de efectivo') && t.includes('+$50.00') && t.includes('$170.00'), 'faltan totales de entradas/salidas')
    assert(await phone.$eval('[data-testid="close-report-movements"]', (e) => e.textContent.includes('(anulado)') && e.textContent.includes('Retiro a caja fuerte')), 'falta el anulado en el resumen')
    assert(psql(`select expected_cash||':'||difference from cash_sessions where tenant_id='${tenantId}'`) === '1080.00:0.00', 'esperado/diferencia guardados')
    await shot(phone, '08-resumen-cierre')
    await clickText(phone, 'Entendido')
  })
  await step('cierre hecho por una versión anterior: Caja → Sesiones muestra la diferencia corregida junto a la nota, no la guardada', async () => {
    // What an old API pod stores: expected = float + cash sales (movements ignored), so the stored difference is 1080 - 1200.
    psql(`update cash_sessions set expected_cash = opening_float + cash_sales, difference = closing_count - (opening_float + cash_sales) where tenant_id='${tenantId}'`)
    assert(psql(`select difference from cash_sessions where tenant_id='${tenantId}'`) === '-120.00', 'no se simuló el cierre viejo')
    await login(desk, managerEmail)
    await desk.goto(`${WEB}/t/${slug}/admin/cash`, { waitUntil: 'networkidle2' })
    await desk.waitForSelector('[data-testid="session-difference"]', { timeout: 8000 })
    const cell = await desk.$eval('[data-testid="session-difference"]', (e) => e.innerText.replace(/\s+/g, ' ').trim())
    assert(cell.startsWith('Cuadra'), `la columna Diferencia no muestra la corregida: "${cell}"`)
    assert(cell.includes('guardado: Faltante $120.00'), `falta la nota con el valor guardado: "${cell}"`)
    assert(!(await bodyText(desk)).match(/^Faltante \$120/m), 'se muestra el guardado como si fuera el bueno')
    await shot(desk, '09-cierre-version-anterior')
    psql(`update cash_sessions set expected_cash = 1080, difference = 0 where tenant_id='${tenantId}'`)
  })
  await step('cierre con todos los movimientos anulados: el resumen no muestra Entradas/Salidas en $0, solo la lista con los anulados', async () => {
    const reopen = await api('POST', `/api/admin/cash-session/${psql(`select id from cash_sessions where tenant_id='${tenantId}'`)}/reopen`, { token: adminToken, body: {} })
    assert(reopen.status === 200, `reabrir: ${reopen.status}`)
    const ids = psql(`select id from cash_movements where tenant_id='${tenantId}' and voided_at is null`).split('\n').filter(Boolean)
    assert(ids.length === 3, `movimientos vigentes: ${ids.length}`)
    for (const id of ids) assert((await api('POST', `/api/admin/cash-movements/${id}/void`, { token: adminToken, body: { reason: 'Todos anulados' } })).status === 200, 'anular')
    await phone.goto(`${WEB}/t/${slug}/admin/pos`, { waitUntil: 'networkidle2' })
    await openCloseDialog(phone)
    await sleep(300)
    await phone.keyboard.type('1200') // 1000 float + 200 sales
    await clickText(phone, 'Cerrar caja', { last: true })
    await waitText(phone, 'Resumen de cierre')
    const t = await bodyText(phone)
    assert(t.includes('Cuadra'), `no cuadra: ${t.replace(/\s+/g, ' ').slice(0, 300)}`)
    assert(!t.includes('Entradas de efectivo') && !t.includes('Salidas de efectivo'), 'se muestran renglones de Entradas/Salidas en $0')
    const list = await phone.$eval('[data-testid="close-report-movements"]', (e) => e.innerText)
    assert((list.match(/\(anulado\)/g) ?? []).length === 4, `anulados en la lista: ${list}`)
    await shot(phone, '10-cierre-todo-anulado')
    await clickText(phone, 'Entendido')
  })
  await step('con la caja cerrada el POS no ofrece registrar movimientos y la API responde 409', async () => {
    await phone.reload({ waitUntil: 'networkidle2' })
    await sleep(800)
    assert(!(await phone.evaluate(() => [...document.querySelectorAll('[data-testid="cash-sheet-open"], [data-testid="cash-movement-in"], [data-testid="cash-movement-out"]')].some((e) => e.offsetParent !== null))), 'el botón "Caja" sigue visible con la caja cerrada')
    assert((await bodyText(phone)).includes('Abrir caja'), 'falta "Abrir caja" con la caja cerrada')
    const r = await api('POST', '/api/admin/cash-movements', { token: cashierToken, body: { requestId: crypto.randomUUID(), direction: 'out', category: 'supplies', amountCents: 100, reason: 'Con caja cerrada' } })
    assert(r.status === 409 && r.body.code === 'CASH_SESSION_REQUIRED', `${r.status} ${JSON.stringify(r.body)}`)
  })
  await step('otro usuario en el mismo navegador: el cajero cierra sesión y el gerente no hereda datos', async () => {
    await phone.goto(`${WEB}/t/${slug}/admin/pos`, { waitUntil: 'networkidle2' })
    await logout(phone).catch(async () => { await phone.evaluate(() => { localStorage.clear() }) })
    await login(phone, managerEmail)
    await phone.goto(`${WEB}/t/${slug}/admin/cash/movements`, { waitUntil: 'networkidle2' })
    await waitText(phone, 'Neto del periodo')
    await notStuck(phone, 'movimientos como gerente tras el cajero')
  })
} catch (e) {
  results.push({ name: 'script', ok: false, error: String(e?.stack ?? e) })
  console.log('ERROR', e)
} finally {
  try { await browserM?.close(); await browserD?.close() } catch { /* */ }
  if (tenantId) {
    try {
      psql(`delete from sales where tenant_id='${tenantId}'`)
      psql(`delete from tenants where id='${tenantId}'`)
      const left = psql(`select count(*) from tenants where id='${tenantId}'`)
      console.log(`\nLimpieza: tienda de prueba borrada (restan ${left}).`)
    } catch (e) { console.log('Limpieza falló', e.message) }
  }
  proxy?.close()
}
async function logoutDesk(page) { await logout(page).catch(() => {}) }
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} pasos ok. Capturas en ${SHOTS}`)
process.exit(failed.length ? 1 : 0)
