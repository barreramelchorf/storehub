// Browser pass for the card search and the cashier's Cards tab (.kiro/specs/loyalty-search.md, §8), against the local Docker
// Compose stack with the PRODUCTION images (API and web built from the production Dockerfile targets; web with
// NEXT_PUBLIC_API_URL = the proxy origin below).
//
//   npm i --prefix /tmp/pptr puppeteer-core            # once, outside the repo
//   COMPOSE_PROJECT_NAME=busqueda API_URL=http://localhost:53001 WEB_UPSTREAM_PORT=53000 PROXY_PORT=53314 \
//     node scripts/browser-loyalty-search.mjs          # from the repo root
//
// One origin through a small proxy (/api/* -> API, the rest -> web), like the ingress. It creates its own store
// (slug e2e-search-*, users and cards @loyalty-test.invalid) and deletes it at the end. Only runs against localhost.
// Includes the AGENTS.md minimum cases (log in, every section, reload each one, log out / log in as another user, cashier
// permissions) plus the ones of this change. The cashier uses a 390x844 phone viewport.
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')

const PROXY_PORT = Number(process.env.PROXY_PORT ?? 43314)
const WEB = `http://localhost:${PROXY_PORT}`
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 3000)
const API = process.env.API_URL ?? 'http://localhost:3001'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const SHOTS = process.env.SHOTS_DIR ?? '/tmp/search-browser'
const PASSWORD = 'E2e-Test-Pass1!'
const MARK = 'Zq' + Array.from({ length: 5 }, () => 'abcdefghjkmnpqrstuvwxyz'[Math.floor(Math.random() * 23)]).join('')
const slug = `e2e-search-${Date.now().toString(36)}`
for (const u of [WEB, API]) if (!['localhost', '127.0.0.1'].includes(new URL(u).hostname)) throw new Error('Solo localhost')
mkdirSync(SHOTS, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const psql = (q) => execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'storehub', '-At', '-c', q], { encoding: 'utf8' }).trim()

function startProxy() {
  const apiPort = Number(new URL(API).port)
  return new Promise((resolve) => {
    const srv = http.createServer((req, resp) => {
      const up = http.request({ host: '127.0.0.1', port: req.url.startsWith('/api/') ? apiPort : WEB_UPSTREAM, method: req.method, path: req.url, headers: req.headers }, (r) => { resp.writeHead(r.statusCode, r.headers); r.pipe(resp) })
      up.on('error', () => { resp.statusCode = 502; resp.end() })
      req.pipe(up)
    })
    srv.listen(PROXY_PORT, '127.0.0.1', () => resolve(srv))
  })
}

async function api(method, path, { token, body, platform } = {}) {
  const res = await fetch(API + path, { method, headers: { 'content-type': 'application/json', 'x-tenant-slug': slug, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(platform ? { 'x-platform-key': KEY } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const text = await res.text(); let json; try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, body: json }
}

const results = []
const pageErrors = []
let current = ''
async function test(name, fn) {
  current = name
  try { await fn(); results.push({ name, ok: true }); console.log(`  ok  ${name}`) }
  catch (e) { results.push({ name, ok: false, error: String(e?.message ?? e) }); console.log(`FAIL  ${name}\n      ${String(e?.message ?? e).split('\n').slice(0, 3).join('\n      ')}`) }
}
const check = (cond, msg) => { if (!cond) throw new Error(msg) }
const text = (p) => p.evaluate(() => document.body.innerText)
async function waitText(p, re, timeout = 12000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) { if (re.test(await text(p))) return; await sleep(200) }
  throw new Error(`No apareció ${re} (texto actual: ${(await text(p)).replace(/\s+/g, ' ').slice(-350)})`)
}
async function clickButton(p, label) {
  const ok = await p.evaluate((l) => { const b = [...document.querySelectorAll('button,a')].find((e) => e.textContent.trim() === l); if (!b || b.disabled) return false; b.click(); return true }, label)
  check(ok, `Botón "${label}" no encontrado o desactivado`)
}
const buttons = (p) => p.evaluate(() => [...document.querySelectorAll('button')].map((b) => b.textContent.trim()).filter(Boolean))
async function newPage(browser, { mobile = false } = {}) {
  const p = await (await browser.createBrowserContext()).newPage()
  await p.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { width: 1280, height: 900 })
  p.on('pageerror', (e) => pageErrors.push(`${current}: ${String(e).slice(0, 200)}`))
  p.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource: the server responded with a status of (400|401|403|404|409|429)/.test(m.text())) pageErrors.push(`${current}: console.error ${m.text().slice(0, 200)}`) })
  return p
}
async function login(p, email) {
  await p.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle0' })
  await p.waitForSelector('input'); await sleep(800)
  const ins = await p.$$('input'); await ins[0].type(email); await ins[1].type(PASSWORD)
  await (await p.$('button[type=submit]')).click()
  await p.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 15000 })
  await sleep(1500)
}
/** Count the requests to the search endpoint (the text typed is in the URL). */
function watchSearch(p) {
  const urls = []
  p.on('request', (r) => { if (r.url().includes('/api/admin/loyalty/cards/search')) urls.push(decodeURIComponent(new URL(r.url()).searchParams.get('q') ?? '')) })
  return urls
}
const clear = async (p, sel) => { await p.focus(sel); await p.$eval(sel, (el) => el.select()); await p.keyboard.press('Backspace') }
const type = async (p, sel, value) => { await clear(p, sel); if (value) await p.type(sel, value, { delay: 20 }) }
const clickTab = async (p, label) => { const ok = await p.evaluate((l) => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent.includes(l)); if (!b) return false; b.click(); return true }, label); check(ok, `Pestaña "${label}" no encontrada`) }
const SEARCH = '[data-testid="card-search-input"]'
const names = (p) => p.evaluate(() => [...document.querySelectorAll('[data-testid="card-search-result"] p.font-medium')].map((e) => e.textContent.trim()))
async function waitNames(p, expected, timeout = 8000) {
  const t0 = Date.now(); let last
  while (Date.now() - t0 < timeout) { last = await names(p); if (JSON.stringify(last) === JSON.stringify(expected)) return; await sleep(150) }
  throw new Error(`Resultados ${JSON.stringify(last)}, se esperaba ${JSON.stringify(expected)}`)
}

// ─── Setup ──────────────────────────────────────────────────────────────────
const srv = await startProxy()
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
let tenantId = ''
try {
  const created = await api('POST', '/api/platform/tenants', { platform: true, body: { name: 'E2E Search', slug, adminEmail: `admin@${slug}.invalid`, adminPassword: PASSWORD } })
  tenantId = created.body.tenant.id
  await api('PUT', `/api/platform/tenants/${tenantId}`, { platform: true, body: { loyaltyEnabled: true, multiProgramEnabled: true, cardTypesEnabled: true } })
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const adminToken = (await api('POST', '/api/auth/login', { body: { email: `admin@${slug}.invalid`, password: PASSWORD } })).body.accessToken
  const roles = await api('GET', '/api/admin/roles', { token: adminToken })
  await api('POST', '/api/admin/users', { token: adminToken, body: { email: `cajero@${slug}.invalid`, password: PASSWORD, roleId: roles.body.find((r) => r.name === 'cajero').id } })
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const cat = await api('POST', '/api/admin/categories', { token: adminToken, body: { name: 'Bebidas' } })
  await api('POST', '/api/admin/products', { token: adminToken, body: { categoryId: cat.body.id, name: 'Café Búsqueda', price: 40, stock: 50 } })
  const stamps = (await api('POST', '/api/admin/loyalty/programs', { token: adminToken, body: { name: 'Sellos', pointsPerVisit: 1, welcomePoints: 0, maxScansPerDay: 5, rewardThreshold: 5, rewardDescription: 'Café gratis' } })).body.id
  const gift = (await api('POST', '/api/admin/loyalty/programs', { token: adminToken, body: { name: 'Regalo', cardType: 'gift' } })).body.id
  const card = (program, name, phone, extra = '') => psql(`insert into loyalty_cards (tenant_id, program_id, customer_name, customer_email, customer_phone, serial_number, member_code, auth_token, ${extra ? extra.split('=')[0] : 'points'})
    values ('${tenantId}', '${program}', '${name}', '${Math.random().toString(36).slice(2)}@loyalty-test.invalid', ${phone ? `'${phone}'` : 'null'}, gen_random_uuid()::text, upper(substr(md5(random()::text), 1, 8)), md5(random()::text), ${extra ? extra.split('=')[1] : '0'}) returning id`).split('\n')[0]
  const maria = card(stamps, `María López ${MARK}`, '5512345678')
  card(stamps, `Mario Ruiz ${MARK}`, '5587654321')
  const jose = card(stamps, `José Pérez ${MARK}`, '55 1111 2222')
  card(gift, `Lucía Regalo ${MARK}`, '5533334444', 'balance_cents=5000')
  card(stamps, `Ana Bloqueada ${MARK}`, '5599990000')
  psql(`update loyalty_cards set status = 'blocked' where tenant_id = '${tenantId}' and customer_name like 'Ana Bloqueada%'`)
  console.log(`Tienda ${slug}, marca ${MARK}`)

  // ── Cajero en celular ─────────────────────────────────────────────────────
  const phone = await newPage(browser, { mobile: true })
  const searches = watchSearch(phone)
  await login(phone, `cajero@${slug}.invalid`)
  await test('cajero: el menú trae Lealtad; en Lealtad ve Escáner y Tarjetas, no Campañas ni Programa', async () => {
    await phone.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle0' })
    const tabs = await buttons(phone)
    check(tabs.some((b) => b.includes('Escáner')) && tabs.some((b) => b.includes('Tarjetas')), `pestañas: ${tabs}`)
    check(!tabs.some((b) => /Campañas|Programa/.test(b)), `el cajero ve ${tabs}`)
  })
  await test('escáner: busca por nombre en vivo sin Enter (con acentos y mayúsculas distintas)', async () => {
    await phone.waitForSelector(SEARCH)
    searches.length = 0
    await type(phone, SEARCH, `JOSE ${MARK}`)
    await waitNames(phone, [`José Pérez ${MARK}`])
    check(searches.length >= 1 && searches.length <= 3, `peticiones: ${searches.length} (el debounce debería juntar las teclas)`)
    const t = await text(phone)
    check(/····2222/.test(t), 'no muestra los últimos 4 dígitos')
    check(!/loyalty-test\.invalid/.test(t) && !/1111 2222|5511112222/.test(t), 'muestra correo o celular completo')
    await phone.screenshot({ path: `${SHOTS}/cajero-escaner-nombre.png` })
  })
  await test('escáner: menos de 3 letras o 4 dígitos no llama al servidor y explica', async () => {
    searches.length = 0
    await type(phone, SEARCH, 'ma')
    await waitText(phone, /Escribe al menos 3 letras del nombre o 4 dígitos del celular/)
    await type(phone, SEARCH, '123')
    await sleep(700)
    check(searches.length === 0, `se mandó ${JSON.stringify(searches)}`)
    check((await names(phone)).length === 0, 'quedaron resultados viejos')
  })
  await test('escáner: busca por celular (últimos 4, con espacios y +52)', async () => {
    await type(phone, SEARCH, '4321'); await waitNames(phone, [`Mario Ruiz ${MARK}`])
    await type(phone, SEARCH, '+52 55 1234 5678'); await waitNames(phone, [`María López ${MARK}`])
  })
  await test('escáner (cajero): regalo por nombre no muestra el saldo ("se ve al escanear el QR") ni ofrece "Ver saldo"', async () => {
    await type(phone, SEARCH, `regalo ${MARK}`)
    await waitNames(phone, [`Lucía Regalo ${MARK}`])
    await waitText(phone, /Saldo: se ve al escanear el QR/)
    const t = await text(phone)
    check(!/\$50\.00|50\.00/.test(t), 'se ve el saldo')
    check(!(await buttons(phone)).includes('Ver saldo'), 'se ofrece "Ver saldo"')
    await phone.screenshot({ path: `${SHOTS}/cajero-regalo-saldo.png` })
  })
  await test('escáner: una respuesta lenta de la búsqueda anterior no pisa a la nueva', async () => {
    await type(phone, SEARCH, '')
    await phone.setRequestInterception(true)
    const held = []
    const onReq = async (r) => {
      const q = r.url().includes('/cards/search') ? decodeURIComponent(new URL(r.url()).searchParams.get('q') ?? '') : null
      if (q && q.toLowerCase().startsWith(`mar `)) { held.push(q); await sleep(2500) }
      try { await r.continue() } catch { /* aborted by the page: that is the point */ }
    }
    phone.on('request', onReq)
    // "mar <MARK>" matches María and Mario (held 2.5 s); "maria <MARK>" matches only María.
    await phone.type(SEARCH, `mar ${MARK}`, { delay: 5 })
    await sleep(450)
    check(held.length === 1, `la petición lenta no salió (${held.length})`)
    await clear(phone, SEARCH)
    await phone.type(SEARCH, `maria ${MARK}`, { delay: 5 })
    await waitNames(phone, [`María López ${MARK}`])
    await sleep(3000) // the slow answer arrives now
    check(JSON.stringify(await names(phone)) === JSON.stringify([`María López ${MARK}`]), `la respuesta vieja pisó a la nueva: ${JSON.stringify(await names(phone))}`)
    phone.off('request', onReq)
    await phone.setRequestInterception(false)
  })
  await test('escáner: tocar "Registrar visita" en un resultado suma el sello (flujo igual que antes)', async () => {
    await type(phone, SEARCH, `maria ${MARK}`); await waitNames(phone, [`María López ${MARK}`])
    await clickButton(phone, 'Registrar visita')
    await waitText(phone, /\+1 punto\(s\)/)
    check(psql(`select points from loyalty_cards where id = '${maria}'`) === '1', 'no se registró el sello')
    check((await names(phone)).length === 0, 'el buscador no se limpió')
  })
  await test('Tarjetas (cajero): solo el buscador, sin lista de clientes ni botones de gestión', async () => {
    await clickTab(phone, 'Tarjetas')
    await phone.waitForSelector(SEARCH)
    const t = await text(phone)
    check(!new RegExp(`María López|Mario Ruiz|José Pérez`).test(t), 'se ve una lista de clientes antes de buscar')
    check((await phone.$$('[data-testid="card-search-result"]')).length === 0, 'hay resultados sin buscar')
    check(!(await phone.$('[data-testid="cards-list-search"]')), 'aparece la lista completa del admin')
    await type(phone, SEARCH, `lopez ${MARK}`)
    await waitNames(phone, [`María López ${MARK}`])
    const bs = await buttons(phone)
    check(bs.includes('Entregar tarjeta'), `no hay "Entregar tarjeta": ${bs}`)
    const forbidden = bs.filter((b) => /Bloquear|Desbloquear|Anular|Eliminar|Borrar|Ajustar|Recargar|Vender|Revertir|descuento/i.test(b))
    check(forbidden.length === 0, `botones de gestión visibles: ${forbidden}`)
    check(!/loyalty-test\.invalid|5678$/m.test(await text(phone).then((x) => x.replace(/····5678/, ''))), 'correo o celular completo a la vista')
    await phone.screenshot({ path: `${SHOTS}/cajero-tarjetas.png` })
  })
  await test('Tarjetas (cajero): entrega una tarjeta de sellos (aparece el QR) y queda en auditoría', async () => {
    await clickButton(phone, 'Entregar tarjeta')
    await phone.waitForFunction(() => document.querySelector('img[src^="data:image/png"]'), { timeout: 10000 })
    await phone.screenshot({ path: `${SHOTS}/cajero-entregar.png` })
    check(psql(`select count(*) from audit_log where tenant_id = '${tenantId}' and event_type = 'loyalty_card_handoff' and entity_id = '${maria}'`) === '1', 'sin fila de auditoría')
    await clickButton(phone, 'Cerrar').catch(async () => { await phone.keyboard.press('Escape') })
  })
  await test('Tarjetas (cajero): una tarjeta de regalo no se puede entregar ("Solo administrador o gerente")', async () => {
    await type(phone, SEARCH, `regalo ${MARK}`)
    await waitNames(phone, [`Lucía Regalo ${MARK}`])
    await waitText(phone, /Solo administrador o gerente/)
    check(!(await buttons(phone)).includes('Entregar tarjeta'), 'se ofrece entregar un regalo')
  })
  await test('Tarjetas (cajero): una tarjeta bloqueada aparece con etiqueta y sin botón', async () => {
    await type(phone, SEARCH, `bloqueada ${MARK}`)
    await waitNames(phone, [`Ana Bloqueada ${MARK}`])
    await waitText(phone, /Bloqueada/)
    check(!(await buttons(phone)).includes('Entregar tarjeta'), 'se ofrece entregar una bloqueada')
  })
  await test('escáner: la tarjeta bloqueada no aparece al cobrar/escanear (solo activas)', async () => {
    await clickTab(phone, 'Escáner')
    await phone.waitForSelector(SEARCH)
    await type(phone, SEARCH, `bloqueada ${MARK}`)
    await waitText(phone, /No hay ninguna tarjeta activa con ese nombre o celular/)
  })
  await test('el servidor rechaza (403) lo que la pantalla no muestra, con el token del cajero', async () => {
    const cashierToken = (await api('POST', '/api/auth/login', { body: { email: `cajero@${slug}.invalid`, password: PASSWORD } })).body.accessToken
    const giftId = psql(`select id from loyalty_cards where tenant_id = '${tenantId}' and customer_name like 'Lucía%'`)
    for (const [m, p] of [['POST', `/api/admin/loyalty/cards/${maria}/block`], ['POST', `/api/admin/loyalty/cards/${maria}/void`], ['DELETE', `/api/admin/loyalty/cards/${maria}`], ['POST', `/api/admin/loyalty/cards/${maria}/adjust`], ['POST', `/api/admin/loyalty/cards/${giftId}/topup`], ['GET', '/api/admin/loyalty/cards'], ['POST', `/api/admin/loyalty/cards/${giftId}/handoff`]]) {
      const r = await api(m, p, { token: cashierToken, body: m === 'GET' ? undefined : {} })
      check(r.status === 403, `${m} ${p} -> ${r.status}`)
    }
    check(psql(`select status from loyalty_cards where id = '${maria}'`) === 'active', 'la tarjeta cambió')
  })

  // ── POS: liga una tarjeta encontrada por nombre ───────────────────────────
  await test('POS: busca por nombre, agrega la tarjeta a la venta y al cobrar se suma el sello', async () => {
    await phone.goto(`${WEB}/t/${slug}/admin/pos`, { waitUntil: 'networkidle0' })
    await sleep(1500)
    // add the product to the cart
    const added = await phone.evaluate(() => { const el = [...document.querySelectorAll('button,div')].filter((e) => e.textContent.includes('Café Búsqueda') && e.children.length < 6).pop(); if (!el) return false; el.click(); return true })
    check(added, 'no se encontró el producto')
    await sleep(500)
    await phone.screenshot({ path: `${SHOTS}/pos-1.png` })
    const opened = await phone.evaluate(() => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent.trim().startsWith('🎟')); if (!b) return false; b.click(); return true })
    check(opened, 'no hay botón de tarjeta de lealtad en el POS')
    await waitText(phone, /Tarjeta de lealtad/)
    await clickButton(phone, '¿No trae su teléfono? Buscar por nombre o celular')
    await phone.waitForSelector(SEARCH)
    await type(phone, SEARCH, `jose ${MARK}`)
    await waitNames(phone, [`José Pérez ${MARK}`])
    await phone.screenshot({ path: `${SHOTS}/pos-2.png` })
    await clickButton(phone, 'Agregar')
    await waitText(phone, /José agregada a la venta|José/)
    await sleep(500)
    await phone.screenshot({ path: `${SHOTS}/pos-3.png` })
    // charge in cash
    const paid = await phone.evaluate(() => { const b = [...document.querySelectorAll('button')].find((e) => /^Cobrar|Efectivo|Pagar/i.test(e.textContent.trim())); if (!b) return false; b.click(); return true })
    check(paid, 'no se encontró el botón de cobrar')
    await sleep(800)
    await phone.screenshot({ path: `${SHOTS}/pos-4.png` })
    const t = await text(phone)
    check(/José/.test(t), 'la tarjeta no está ligada a la venta')
    await waitText(phone, /José: sello sumado/)
    check(psql(`select points from loyalty_cards where id = '${jose}'`) === '1', 'la venta no sumó el sello a la tarjeta encontrada por nombre')
    check(psql(`select count(*) from sale_loyalty_cards where card_id = '${jose}'`) === '1', 'la tarjeta no quedó ligada a la venta')
    check(psql(`select total from sales where tenant_id = '${tenantId}'`) === '40.00', 'la venta no quedó registrada por $40.00')
  })
  await phone.close()

  // ── Admin: lista con búsqueda en vivo y recarga de cada sección ───────────
  const admin = await newPage(browser)
  await test('admin: entra, abre cada sección y al recargar ninguna se queda en "Cargando..."', async () => {
    await login(admin, `admin@${slug}.invalid`)
    const hrefs = await admin.evaluate(() => [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')).filter((h) => h?.includes('/admin')))
    check(hrefs.length > 5, `pocas secciones: ${hrefs.length}`)
    for (const href of [...new Set(hrefs)]) {
      await admin.goto(`${WEB}${href}`, { waitUntil: 'networkidle0' }); await sleep(1000)
      await admin.reload({ waitUntil: 'networkidle0' }); await sleep(1200)
      const t = await text(admin)
      check(!/Cargando\.\.\./.test(t) && !/Iniciar sesión|Inicia sesión/.test(t), `la sección ${href} se queda cargando o pide iniciar sesión tras recargar`)
    }
  })
  await test('admin: la lista de Tarjetas busca en vivo por nombre sin acentos y no manda una petición por tecla', async () => {
    await admin.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle0' })
    await clickTab(admin, 'Tarjetas')
    await admin.waitForSelector('[data-testid="cards-list-search"]')
    await waitText(admin, new RegExp(`Mario Ruiz ${MARK}`))
    const reqs = []
    admin.on('request', (r) => { if (r.url().includes('/api/admin/loyalty/cards?')) reqs.push(r.url()) })
    await admin.type('[data-testid="cards-list-search"]', `jose ${MARK}`, { delay: 15 })
    await waitText(admin, new RegExp(`José Pérez ${MARK}`))
    await sleep(500)
    const t = await text(admin)
    check(!new RegExp(`Mario Ruiz ${MARK}`).test(t), 'la lista no filtró')
    check(reqs.length <= 2, `${reqs.length} peticiones para ${`jose ${MARK}`.length} teclas`)
    // the admin keeps the whole management UI
    check(/Entregar tarjeta/.test(t) || /Bloquear/.test(t) || /Anular/.test(t), 'el admin perdió los botones de gestión')
    // admin/manager keep the balance of gift cards in their list
    await admin.evaluate(() => { const i = document.querySelector('[data-testid="cards-list-search"]'); i.focus(); i.select() })
    await admin.keyboard.press('Backspace')
    await admin.type('[data-testid="cards-list-search"]', `regalo ${MARK}`, { delay: 15 })
    await waitText(admin, /\$50\.00/)
    await admin.screenshot({ path: `${SHOTS}/admin-tarjetas.png` })
  })
  await test('admin → cerrar sesión → cajero: sin datos del usuario anterior', async () => {
    await admin.evaluate(() => { [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Cerrar sesión'))?.click() })
    await sleep(2000)
    await login(admin, `cajero@${slug}.invalid`)
    await admin.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle0' })
    const t = await text(admin)
    check(!new RegExp(`admin@${slug}`).test(t) && !/Campañas/.test(t), 'quedan datos o pestañas del admin')
    const hrefs = await admin.evaluate(() => [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')).filter((h) => h?.includes('/admin')))
    for (const forbidden of ['/users', '/settings', '/audit', '/analytics', '/approvals']) check(!hrefs.some((h) => h.endsWith(forbidden)), `el cajero ve ${forbidden}`)
  })
  await admin.close()
} finally {
  if (tenantId) {
    try { psql(`delete from sales where tenant_id = '${tenantId}'`); psql(`delete from tenants where id = '${tenantId}'`) } catch (e) { console.log('limpieza falló', e.message) }
  }
  await browser.close()
  srv.close()
}
console.log(`\nErrores de página: ${pageErrors.length}`); for (const e of pageErrors.slice(0, 10)) console.log('  ' + e)
const failed = results.filter((r) => !r.ok)
console.log(`${results.length - failed.length}/${results.length} casos ok`)
process.exit(failed.length || pageErrors.length ? 1 : 0)
