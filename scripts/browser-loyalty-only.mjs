// Browser pass for a LOYALTY-ONLY store (modules.pos === false), against the local Docker Compose stack with the PRODUCTION web image.
// It follows the steps Fernando follows in staging: the store is created from the platform panel (UI), the owner logs in, sets a
// password, creates the program, a customer joins from the public page, the cashier finds the card by name and scans the QR,
// redeems the prize, and every menu entry is photographed at 390 px and on desktop.
//
//   npm i --prefix /tmp/pptr puppeteer-core qrcode            # once, outside the repo
//   COMPOSE_PROJECT_NAME=storehub-lsolo POSTGRES_PORT=44120 REDIS_PORT=44121 GARAGE_PORT=44122 API_PORT=44123 WEB_PORT=44124 \
//     docker compose -f docker-compose.yml -f docker-compose.prod-image.yml -f <web production override> up --build -d
//   WEB_UPSTREAM_PORT=44124 API_URL=http://localhost:44123 PG_CONTAINER=storehub-lsolo-postgres-1 node scripts/browser-loyalty-only.mjs
//
// The script starts a small proxy (/api/* -> API, the rest -> web) so the browser talks to one origin, like the ingress.
// It creates its own store (slug e2e-lonly-*, users @e2e-lonly.invalid, customer @loyalty-test.invalid) and deletes it at the end.
// Also checks: Documentos (PDF) is a POS feature (no menu entry, hand-typed route goes back to Lealtad), the panel's "Usuario del
// administrador" field (login with the user in any case and with the email), and that the Lealtad title and tabs keep ONE width
// and position on every tab at 1280 px.
// Refuses to run against anything but localhost. Output: one line per check, screenshots in SHOTS_DIR, exit code 1 on any failure.
import { createRequire } from 'node:module'
import { writeFileSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')
const QRCode = require('qrcode')

const PROXY_PORT = Number(process.env.PROXY_PORT ?? 44125)
const WEB = `http://localhost:${PROXY_PORT}`
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 44124)
const API = process.env.API_URL ?? 'http://localhost:44123'
const PG = process.env.PG_CONTAINER ?? 'storehub-lsolo-postgres-1'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const SHOTS = process.env.SHOTS_DIR ?? '/tmp/lsolo-shots'
if (!['localhost', '127.0.0.1'].includes(new URL(API).hostname)) throw new Error('Only localhost')
mkdirSync(SHOTS, { recursive: true })

const TEMP_PASSWORD = 'E2e-Temp-Pass1!'
const NEW_PASSWORD = 'Nueva-Clave-9xYz!'
const slug = `e2e-lonly-${Date.now().toString(36)}`
const slugB = `${slug}-b` // used only to try the plan change in the panel, so the main store keeps its three roles
const adminEmail = `admin@${slug}.invalid`
const cashierEmail = `cajero@${slug}.invalid`
const results = []
const apiErrors = [] // responses of the admin API with status >= 400 during normal navigation
let activePage = null
let phase = ''

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const psql = (q) => execFileSync('docker', ['exec', PG, 'psql', '-U', 'storehub', '-At', '-c', q]).toString().trim()
async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-tenant-slug': slug, ...(token ? { authorization: `Bearer ${token}` } : {}), 'x-platform-key': PLATFORM_KEY },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* text */ }
  return { status: res.status, body: json ?? text }
}
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name}`) }
  catch (e) {
    results.push({ name, ok: false, error: String(e?.message ?? e) })
    console.log(`  ✗ ${name}\n      ${String(e?.message ?? e).split('\n').slice(0, 3).join('\n      ')}`)
    await activePage?.screenshot({ path: `${SHOTS}/fail-${results.length}.png` }).catch(() => {})
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }
const text = (p) => p.evaluate(() => document.body.innerText)
async function waitText(p, needle, timeout = 15000) {
  const re = needle instanceof RegExp ? needle : new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) { if (re.test(await text(p))) return; await sleep(200) }
  throw new Error(`No apareció ${re} (texto: ${(await text(p)).replace(/\s+/g, ' ').slice(0, 300)})`)
}
async function clickText(p, label, sel = 'button,a,label') {
  const ok = await p.evaluate((l, s) => {
    const el = [...document.querySelectorAll(s)].find((e) => e.textContent.trim().replace(/\s+/g, ' ').includes(l) && !e.disabled)
    if (!el) return false
    el.click(); return true
  }, label, sel)
  assert(ok, `No se encontró "${label}" o está desactivado`)
}
async function typeInto(p, sel, value, idx = 0) {
  const els = await p.$$(sel)
  assert(els[idx], `No existe ${sel}[${idx}]`)
  await els[idx].click({ clickCount: 3 }); await els[idx].press('Backspace')
  // Triple click does not select the text of a password field: empty it key by key (real key events, so React sees them).
  const left = await els[idx].evaluate((el) => el.value.length)
  for (let i = 0; i < left; i++) await els[idx].press('Backspace')
  await els[idx].type(value, { delay: 5 })
}
const pathOf = (p) => new URL(p.url()).pathname
async function waitPath(p, re, timeout = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) { if (re.test(pathOf(p))) return; await sleep(200) }
  throw new Error(`La ruta no llegó a ${re}; está en ${pathOf(p)}`)
}
function track(p, label) {
  p.on('response', (r) => {
    const u = new URL(r.url())
    if (u.pathname.startsWith('/api/admin/') && r.status() >= 400) apiErrors.push(`${phase} ${label}: ${r.status()} ${r.request().method()} ${u.pathname}`)
  })
  p.on('pageerror', (e) => apiErrors.push(`${phase} ${label}: pageerror ${String(e).slice(0, 160)}`))
}
async function newPage(browser, { mobile = false, width } = {}) {
  const p = await browser.newPage()
  await p.setViewport(mobile ? { width: width ?? 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { width: 1280, height: 900 })
  track(p, mobile ? 'móvil' : 'escritorio')
  return p
}
async function shot(p, name) { await p.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }) }
/** The page must not be wider than the screen (anything wider has to sit inside a sideways scroll area). */
const overflowPx = (p) => p.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth))
async function login(p, email, password) {
  await p.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
  await typeInto(p, 'input[type="text"]', email)
  await typeInto(p, 'input[type="password"]', password)
  await clickText(p, 'Entrar')
  await p.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 15000 })
  await sleep(600)
}
async function menuLabels(p, mobile) {
  if (mobile) await p.click('button[aria-label="Abrir menú"]').catch(() => {})
  await sleep(300)
  return p.evaluate(() => [...document.querySelectorAll('aside nav a')].map((a) => a.textContent.replace(/^[^\p{L}]+/u, '').trim()))
}
function writeQrVideo(content, file) {
  const qr = QRCode.create(content, { errorCorrectionLevel: 'M' })
  const n = qr.modules.size, W = 640, H = 480
  const scale = Math.floor(Math.min(W, H) / (n + 8))
  const off = { x: Math.floor((W - n * scale) / 2), y: Math.floor((H - n * scale) / 2) }
  const Y = Buffer.alloc(W * H, 235)
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!qr.modules.data[r * n + c]) continue
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) Y[(off.y + r * scale + dy) * W + off.x + c * scale + dx] = 16
  }
  const chroma = Buffer.alloc((W / 2) * (H / 2), 128)
  const frames = []
  for (let i = 0; i < 30; i++) frames.push(Buffer.from('FRAME\n'), Y, chroma, chroma)
  writeFileSync(file, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`), ...frames]))
}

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
const launch = (extra = []) => puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', ...extra] })

const POS_MENU = ['Documentos', 'Dashboard', 'Punto de Venta', 'Ventas', 'Caja', 'Inventario', 'Campañas', 'Analytics', 'Aprobaciones']
const srv = await startProxy()
let browser = null, cameraBrowser = null
let tenantId = '', tenantIdB = ''
let programId = '', memberCode = ''
const cleanup = async () => {
  try { await browser?.close() } catch {}
  try { await cameraBrowser?.close() } catch {}
  if (tenantId) psql(`delete from tenants where id = '${tenantId}'`)
  if (tenantIdB) psql(`delete from tenants where id = '${tenantIdB}'`)
  srv.close()
}

try {
  browser = await launch()

  // ── 1. Platform panel: how Fernando creates the store ─────────────────────
  console.log('\nPanel de plataforma (escritorio)')
  phase = 'plataforma'
  const panel = await newPage(browser)
  activePage = panel
  await step('entrar al panel con la clave de plataforma', async () => {
    await panel.goto(`${WEB}/platform/login`, { waitUntil: 'networkidle2' })
    await typeInto(panel, 'input[type="password"]', PLATFORM_KEY)
    await clickText(panel, 'Acceder')
    await waitPath(panel, /^\/platform\/?$/)
    await waitText(panel, 'Nuevo tenant')
  })
  await step('"Nuevo tenant": sin elegir producto no deja crear', async () => {
    await clickText(panel, '+ Nuevo tenant')
    await waitText(panel, 'Productos contratados')
    await waitText(panel, 'Elige al menos un producto')
    const disabled = await panel.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Crear tenant')).disabled)
    assert(disabled, 'El botón Crear tenant debería estar desactivado sin productos')
  })
  await step('crear la tienda con solo "Lealtad (Wallet)"', async () => {
    const inputs = await panel.$$('form input:not([type="checkbox"])')
    await inputs[0].type('Cafe Solo Lealtad')
    await inputs[1].type(slug)
    await inputs[2].type(adminEmail)
    // "Usuario del administrador": comes filled with `admin`.
    assert(await panel.$eval('[data-testid="admin-username"]', (e) => e.value) === 'admin', 'El usuario del administrador no viene en "admin"')
    await inputs[4].type(TEMP_PASSWORD)
    await clickText(panel, 'Lealtad (Wallet)', 'label')
    await shot(panel, '01-panel-alta-solo-lealtad')
    await clickText(panel, 'Crear tenant')
    await panel.waitForSelector('[data-testid="tenant-created"]', { timeout: 15000 })
    await waitText(panel, 'Tienda creada (Solo Lealtad)')
    const banner = await panel.$eval('[data-testid="tenant-created"]', (e) => e.textContent)
    assert(banner.includes(adminEmail) && /usuario\s*admin/.test(banner), `El aviso verde debe decir el correo y el usuario: "${banner}"`)
    assert(psql(`select username from users where tenant_id = (select id from tenants where slug = '${slug}')`) === 'admin', 'El administrador no quedó con usuario admin')
    // The banner shows before the list refetch ends: wait for the new row instead of reading it right away.
    await panel.waitForSelector(`[data-testid="products-${slug}"]`, { timeout: 10000 })
    const cell = await panel.$eval(`[data-testid="products-${slug}"]`, (e) => e.textContent.trim())
    assert(cell === 'Solo Lealtad', `La tabla dice "${cell}"`)
    await shot(panel, '02-panel-tienda-creada')
    tenantId = psql(`select id from tenants where slug = '${slug}'`)
    assert(psql(`select config->'modules'->>'pos' from tenants where id = '${tenantId}'`) === 'false', 'pos no quedó en false')
  })
  const rowEdit = (target = slug) => panel.evaluate((s) => {
    const tr = [...document.querySelectorAll('tbody tr')].find((r) => r.textContent.includes(s))
    ;[...tr.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Editar').click()
  }, target)
  const modalCheckbox = (i) => panel.evaluate((i) => document.querySelectorAll('.fixed form input[type="checkbox"]')[i].click(), i)
  await step('preparar una segunda tienda de solo Lealtad para probar el cambio de plan', async () => {
    const r = await api('POST', '/api/platform/tenants', { body: { name: 'Cafe B', slug: slugB, adminEmail: `admin@${slugB}.invalid`, adminPassword: TEMP_PASSWORD, products: ['loyalty'] } })
    assert(r.status === 201, `Alta B: ${r.status}`)
    tenantIdB = r.body.tenant.id
    assert(psql(`select count(*) from roles where tenant_id = '${tenantIdB}'`) === '3', 'Solo Lealtad debe crear 3 roles')
    await panel.reload({ waitUntil: 'networkidle2' }); await waitText(panel, 'Nuevo tenant')
  })
  await step('subir de plan desde "Editar": agregar POS → "POS + Lealtad"', async () => {
    await rowEdit(slugB); await waitText(panel, 'Editar tenant')
    const state = await panel.evaluate(() => [...document.querySelectorAll('.fixed form input[type="checkbox"]')].map((c) => c.checked))
    assert(state[0] === false && state[1] === true, `Casillas ${JSON.stringify(state)}: se esperaba POS apagado y Lealtad encendida`)
    await modalCheckbox(0)
    await clickText(panel, 'Guardar')
    await panel.waitForFunction((s) => document.querySelector(`[data-testid="products-${s}"]`)?.textContent.trim() === 'POS + Lealtad', { timeout: 10000 }, slugB)
    assert(psql(`select count(*) from roles where tenant_id = '${tenantIdB}'`) === '5', 'Al subir de plan deben existir los 5 roles')
  })
  await step('bajar de plan: pide confirmación y deja "Solo Lealtad"; no borra roles', async () => {
    await rowEdit(slugB); await waitText(panel, 'Editar tenant')
    await modalCheckbox(0)
    await clickText(panel, 'Guardar')
    await waitText(panel, 'Quitar el punto de venta')
    await shot(panel, '03-panel-confirmar-quitar-pos')
    await clickText(panel, 'Quitar POS')
    await panel.waitForFunction((s) => document.querySelector(`[data-testid="products-${s}"]`)?.textContent.trim() === 'Solo Lealtad', { timeout: 10000 }, slugB)
    assert(psql(`select count(*) from roles where tenant_id = '${tenantIdB}'`) === '5', 'Bajar de plan no debe borrar roles')
  })
  await step('no se puede dejar la tienda sin ningún producto', async () => {
    await rowEdit(slugB); await waitText(panel, 'Editar tenant')
    await modalCheckbox(1) // Lealtad off, POS already off
    const disabled = await panel.evaluate(() => [...document.querySelectorAll('.fixed button')].find((b) => b.textContent.includes('Guardar')).disabled)
    assert(disabled, 'Guardar debería estar desactivado sin productos')
    await clickText(panel, 'Cancelar')
  })
  await panel.close()
  await api('PUT', `/api/platform/tenants/${tenantId}`, { body: { cardTypesEnabled: true, multiProgramEnabled: false } }) // so every card type can be photographed

  // ── 2. Owner on desktop ────────────────────────────────────────────────────
  console.log('\nAdministrador (escritorio)')
  phase = 'admin'
  const admin = await newPage(browser)
  activePage = admin
  await step('primer ingreso: pide cambiar la contraseña temporal y cae en Lealtad', async () => {
    await login(admin, adminEmail, TEMP_PASSWORD)
    await waitPath(admin, /\/change-password$/)
    const pw = await admin.$$('input[type="password"]')
    await pw[0].type(NEW_PASSWORD); await pw[1].type(NEW_PASSWORD)
    await clickText(admin, 'Guardar contraseña')
    await waitPath(admin, /\/admin\/loyalty$/)
    await waitText(admin, 'Lealtad')
  })
  await step('inicio de sesión posterior: va directo a Lealtad (sin pasar por el dashboard)', async () => {
    await admin.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Cerrar sesión')).click())
    await waitPath(admin, /\/login$/)
    await login(admin, adminEmail, NEW_PASSWORD)
    await waitPath(admin, /\/admin\/loyalty$/)
  })
  await step('el menú solo trae Lealtad, Usuarios, Auditoría y Configuración (sin Documentos: es de POS)', async () => {
    const labels = await menuLabels(admin, false)
    assert(JSON.stringify(labels) === JSON.stringify(['Lealtad', 'Usuarios', 'Auditoría', 'Configuración']), `Menú: ${JSON.stringify(labels)}`)
    for (const bad of POS_MENU) assert(!labels.includes(bad), `El menú muestra ${bad}`)
  })
  await step('las rutas de POS escritas a mano regresan a Lealtad', async () => {
    phase = 'ruta-a-mano' // a POS page typed by hand starts its own queries before the layout redirects: the API's 403 is expected here
    for (const r of ['', '/pos', '/sales', '/cash', '/inventory', '/campaigns', '/analytics', '/approvals', '/bulk', '/documents']) {
      await admin.goto(`${WEB}/t/${slug}/admin${r}`, { waitUntil: 'networkidle2' })
      await waitPath(admin, /\/admin\/loyalty$/, 10000).catch(() => { throw new Error(`/admin${r} no regresó a Lealtad (está en ${pathOf(admin)})`) })
    }
  })
  phase = 'admin'
  await step('crear el programa desde la pantalla (Programa → Nuevo programa)', async () => {
    await admin.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(admin, 'Programa')
    await waitText(admin, 'Tu plan incluye un programa de cada tipo de tarjeta')
    await clickText(admin, '+ Nuevo programa')
    await waitText(admin, 'Nombre del programa')
    // The type picker is offered because the cards-types add-on is on; stamps is the default.
    await typeInto(admin, 'input[placeholder="Ej. 10"]', '3')
    await typeInto(admin, 'input[placeholder="Ej. Café gratis"]', 'Café gratis')
    const nameInput = (await admin.$$('input[type="text"]'))[0]
    await nameInput.click({ clickCount: 3 }); await nameInput.type('Café frecuente')
    await shot(admin, '04-programa-nuevo')
    await clickText(admin, 'Guardar', 'button')
    await waitText(admin, 'Café frecuente')
    programId = psql(`select id from loyalty_programs where tenant_id = '${tenantId}' order by created_at limit 1`)
    assert(programId, 'No se creó el programa')
  })
  await step('"Cartel con QR": la página del cartel abre y trae el QR', async () => {
    await admin.goto(`${WEB}/t/${slug}/loyalty-qr?program=${programId}`, { waitUntil: 'networkidle2' })
    await waitText(admin, 'Imprimir')
    assert((await admin.$$('svg, canvas, img')).length > 0, 'El cartel no trae imagen de QR')
    await shot(admin, '05-cartel-qr')
  })

  // ── 3. Customer on the public page (phone) ────────────────────────────────
  console.log('\nCliente final (celular)')
  phase = 'cliente'
  const customer = await newPage(browser, { mobile: true })
  activePage = customer
  await step('la página pública de la tienda lleva directo al registro de lealtad (no a un catálogo vacío)', async () => {
    await customer.goto(`${WEB}/t/${slug}`, { waitUntil: 'networkidle2' })
    await waitPath(customer, /\/t\/[^/]+\/loyalty$/)
    await waitText(customer, 'Únete al programa')
  })
  await step('inscribirse: sin textos de venta, caja o POS en la página', async () => {
    const body = await text(customer)
    for (const bad of [/\bPOS\b/, /ticket/i, /punto de venta/i, /\bventa\b/i, /corte de caja/i]) assert(!bad.test(body), `La página pública dice ${bad}`)
    await shot(customer, '06-cliente-registro')
    await typeInto(customer, 'input[placeholder="Tu nombre"]', 'Cliente Solo Lealtad')
    await typeInto(customer, 'input[type="email"]', `cliente-${Date.now().toString(36)}@loyalty-test.invalid`)
    await typeInto(customer, 'input[type="tel"]', '55 1234 5678')
    await clickText(customer, 'Crear mi tarjeta')
    await waitText(customer, /Wallet|tarjeta está lista|Agregar/i, 20000)
    await shot(customer, '07-cliente-tarjeta-lista')
    memberCode = psql(`select member_code from loyalty_cards where tenant_id = '${tenantId}' order by created_at desc limit 1`)
    assert(/^[0-9A-Z]{8}$/.test(memberCode), `Código de miembro: ${memberCode}`)
  })
  await customer.close()

  // ── 4. Cashier on a phone with a fake camera ──────────────────────────────
  console.log('\nCajero (celular, cámara simulada)')
  phase = 'cajero'
  const roles = (await api('GET', '/api/admin/roles', { token: (await api('POST', '/api/auth/login', { body: { email: adminEmail, password: NEW_PASSWORD } })).body.accessToken })).body
  assert(roles.map((r) => r.name).sort().join() === 'administrador,cajero,gerente', `Roles: ${roles.map((r) => r.name)}`)
  const adminToken = (await api('POST', '/api/auth/login', { body: { email: adminEmail, password: NEW_PASSWORD } })).body.accessToken
  const made = await api('POST', '/api/admin/users', { token: adminToken, body: { email: cashierEmail, password: TEMP_PASSWORD, roleId: roles.find((r) => r.name === 'cajero').id } })
  assert(made.status === 201, `Alta de cajero: ${made.status}`)
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}' and email = '${cashierEmail}'`)
  writeQrVideo(memberCode, '/tmp/lsolo-qr.y4m')
  cameraBrowser = await launch(['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-video-capture=/tmp/lsolo-qr.y4m'])
  const cash = await newPage(cameraBrowser, { mobile: true })
  activePage = cash
  await step('entra y cae en Lealtad; el menú solo trae Lealtad', async () => {
    await login(cash, cashierEmail, TEMP_PASSWORD)
    await waitPath(cash, /\/admin\/loyalty$/)
    const labels = await menuLabels(cash, true)
    assert(JSON.stringify(labels) === JSON.stringify(['Lealtad']), `Menú del cajero: ${JSON.stringify(labels)}`)
  })
  await step('ve solo Escáner y Tarjetas', async () => {
    await cash.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    const tabs = await cash.evaluate(() => [...document.querySelectorAll('[role="tab"], nav button')].map((b) => b.textContent.replace(/[^\p{L}]/gu, '')).filter(Boolean))
    assert(tabs.includes('Escáner') && tabs.includes('Tarjetas'), `Pestañas: ${tabs}`)
    assert(!tabs.includes('Campañas') && !tabs.includes('Programa'), `El cajero no debe ver Campañas ni Programa: ${tabs}`)
  })
  await step('buscar por nombre y registrar la visita', async () => {
    await typeInto(cash, '[data-testid="card-search-input"]', 'Solo Leal')
    await cash.waitForSelector('[data-testid="card-search-result"]', { timeout: 10000 })
    await shot(cash, '08-cajero-busqueda')
    await clickText(cash, 'Registrar visita')
    await waitText(cash, /\+\d+ punto/)
    await shot(cash, '09-cajero-visita')
  })
  await step('escanear el QR con la cámara: avisa el premio y se canjea', async () => {
    psql(`update loyalty_cards set points = 3 where tenant_id = '${tenantId}' and member_code = '${memberCode}'`)
    await cash.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(cash, 'Iniciar escáner')
    await waitText(cash, /Tiene premio|Canjear/, 25000)
    await clickText(cash, 'Canjear:')
    await waitText(cash, 'Confirmar canje')
    await shot(cash, '10-cajero-canje')
    await clickText(cash, 'Confirmar canje')
    await waitText(cash, 'Premio entregado')
    assert(psql(`select points from loyalty_cards where tenant_id = '${tenantId}' and member_code = '${memberCode}'`) === '0', 'El canje no descontó los puntos')
  })
  await step('el cajero no puede entrar a Programa/Campañas/Configuración ni a rutas de POS', async () => {
    phase = 'ruta-a-mano' // pages typed by hand query before the layout redirects (same as in any store): 403 expected
    for (const r of ['/settings', '/users', '/pos', '/sales']) {
      await cash.goto(`${WEB}/t/${slug}/admin${r}`, { waitUntil: 'networkidle2' })
      await sleep(800)
      assert(/\/admin\/loyalty$/.test(pathOf(cash)), `${r} no regresó a Lealtad (está en ${pathOf(cash)})`)
    }
  })

  phase = 'admin2'
  // ── 5. Owner: campaigns, settings and one photo of every menu entry ───────
  console.log('\nAdministrador: campañas, configuración y capturas')
  phase = 'admin2'
  activePage = admin
  await step('Campañas de lealtad: enviar una oferta', async () => {
    await admin.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(admin, 'Campañas')
    await waitText(admin, 'Nueva oferta')
    await typeInto(admin, 'textarea', 'Esta semana, doble sello')
    await clickText(admin, 'Enviar oferta')
    await waitText(admin, 'Esta semana, doble sello', 10000)
    await shot(admin, '11-campanas')
  })
  await step('Configuración: sin módulos de POS, sin pagos en línea, sin "inicio de semana"; guardar conserva el plan', async () => {
    await admin.goto(`${WEB}/t/${slug}/admin/settings`, { waitUntil: 'networkidle2' })
    await waitText(admin, 'Logo de la tienda')
    const body = await text(admin)
    for (const bad of ['Módulos', 'Multicomanda', 'Propina', 'Pagos en línea', 'Mercado Pago', 'Point', 'Inicio de semana', 'Apertura y cierre de caja']) assert(!body.includes(bad), `Configuración muestra "${bad}"`)
    assert(!/tienda en línea/.test(body), 'El texto del logo todavía habla de "tienda en línea"')
    await typeInto(admin, 'input[placeholder="@usuario"]', '@cafesolo')
    await clickText(admin, 'Guardar cambios')
    await waitText(admin, 'Guardado')
    const m = JSON.parse(psql(`select config->'modules' from tenants where id = '${tenantId}'`))
    assert(m.pos === false && m.loyalty === true && m.loyaltyCardTypes === true, `Planes tras guardar: ${JSON.stringify(m)}`)
  })
  await step('Usuarios: solo los roles de Lealtad', async () => {
    await admin.goto(`${WEB}/t/${slug}/admin/users`, { waitUntil: 'networkidle2' })
    await waitText(admin, 'Usuarios')
    await sleep(500)
    const body = await text(admin)
    for (const bad of ['almacenista', 'cajero_almacenista']) assert(!body.includes(bad), `Usuarios ofrece el rol ${bad}`)
  })
  await step('Lealtad a 1280 px: el título y las pestañas no cambian de lugar ni de ancho al pasar por las 4 pestañas', async () => {
    await admin.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    const measure = () => admin.evaluate(() => {
      const r = (el) => { const b = el.getBoundingClientRect(); return { left: Math.round(b.left), width: Math.round(b.width) } }
      return {
        page: r(document.querySelector('[data-testid="loyalty-page"]')),
        title: r(document.querySelector('[data-testid="loyalty-page"] h1').parentElement.parentElement),
        tabs: r(document.querySelector('[role="tablist"]')),
        content: r(document.querySelector('[data-testid="loyalty-tab-content"]')),
      }
    })
    const seen = {}
    for (const tab of ['Escáner', 'Tarjetas', 'Campañas', 'Programa']) {
      await clickText(admin, tab, '[role="tab"]'); await sleep(900)
      seen[tab] = await measure()
    }
    console.log('      medidas (px):', JSON.stringify(seen))
    const ref = seen['Escáner']
    for (const [tab, m] of Object.entries(seen)) {
      for (const k of ['page', 'title', 'tabs']) assert(m[k].left === ref[k].left && m[k].width === ref[k].width, `${tab}: ${k} mide ${JSON.stringify(m[k])} y en Escáner ${JSON.stringify(ref[k])}`)
    }
    for (const tab of ['Escáner', 'Tarjetas', 'Campañas']) assert(seen[tab].content.width <= 768, `${tab}: el contenido pasa de 768 px (${seen[tab].content.width})`)
    assert(seen['Programa'].content.width > 768, `Programa debería usar el ancho completo (${seen['Programa'].content.width})`)
  })
  await step('inicio de sesión con el USUARIO (en mayúsculas) y con contraseña mala muestra el mensaje en español', async () => {
    const p = await newPage(browser)
    activePage = p
    await p.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
    await typeInto(p, 'input[type="text"]', 'ADMIN')
    await typeInto(p, 'input[type="password"]', 'clave-incorrecta-123')
    await clickText(p, 'Entrar')
    await waitText(p, 'Usuario o contraseña incorrectos')
    await typeInto(p, 'input[type="password"]', NEW_PASSWORD)
    await clickText(p, 'Entrar')
    await waitPath(p, /\/admin\/loyalty$/)
    await p.close()
    activePage = admin
  })
  await step('recargar cada sección con la sesión abierta no deja "Cargando..."', async () => {
    for (const r of ['/loyalty', '/users', '/audit', '/settings', '/profile']) {
      await admin.goto(`${WEB}/t/${slug}/admin${r}`, { waitUntil: 'networkidle2' })
      await sleep(1200)
      assert(!/Cargando\.\.\./.test(await text(admin)), `${r} se quedó en "Cargando..."`)
      assert(pathOf(admin).endsWith(r), `${r} redirigió a ${pathOf(admin)}`)
    }
  })

  // Photos: every menu entry (and every Lealtad tab) at 390 px and on desktop; no sideways overflow at 360 and 390.
  const pagesToShoot = [
    ['lealtad-escaner', '/loyalty', null], ['lealtad-tarjetas', '/loyalty', 'Tarjetas'], ['lealtad-campanas', '/loyalty', 'Campañas'], ['lealtad-programa', '/loyalty', 'Programa'],
    ['usuarios', '/users', null], ['auditoria', '/audit', null], ['configuracion', '/settings', null], ['perfil', '/profile', null],
  ]
  for (const [width, mobile, tag] of [[390, true, 'm390'], [360, true, 'm360'], [1280, false, 'desktop']]) {
    const ctx = await newPage(browser, { mobile, width })
    activePage = ctx
    await login(ctx, adminEmail, NEW_PASSWORD)
    for (const [name, route, tab] of pagesToShoot) {
      await step(`${tag}: ${name}${mobile ? ` sin desbordar a ${width} px` : ''}`, async () => {
        await ctx.goto(`${WEB}/t/${slug}/admin${route}`, { waitUntil: 'networkidle2' })
        if (tab) { await clickText(ctx, tab, 'button'); await sleep(900) } else await sleep(700)
        if (tag !== 'm360') await shot(ctx, `${tag}-${name}`)
        if (mobile) { const o = await overflowPx(ctx); assert(o === 0, `La página se sale ${o}px de la pantalla`) }
      })
    }
    await ctx.close()
  }

  // ── 6. The admin UI never called a POS route; POS routes answer 403 ───────
  console.log('\nLlamadas a la API')
  await step('la interfaz de Lealtad no llamó a ninguna ruta de POS (ningún 403/404 de /api/admin durante la navegación)', async () => {
    const bad = apiErrors.filter((e) => !e.startsWith('ruta-a-mano') && !/pageerror.*(Hydration|ResizeObserver)/.test(e))
    assert(bad.length === 0, `Errores de la API/página:\n        ${bad.slice(0, 8).join('\n        ')}`)
  })
  await step('las rutas de POS responden 403 "no tiene contratado el punto de venta"', async () => {
    for (const path of ['/api/admin/sales', '/api/admin/products', '/api/admin/analytics']) {
      const r = await api('GET', path, { token: adminToken })
      assert(r.status === 403 && r.body.code === 'pos_not_contracted', `${path}: ${r.status} ${JSON.stringify(r.body)}`)
    }
  })
} finally {
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} pasaron. Capturas en ${SHOTS}`)
  await cleanup()
  process.exitCode = failed.length ? 1 : 0
}
