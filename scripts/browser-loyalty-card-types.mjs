// Browser pass for the loyalty card types (gift card), against the local Docker Compose stack with the PRODUCTION web image.
// Until the shared browser suite (apps/web/e2e-browser) exists, this is the headless script AGENTS.md accepts.
//
//   npm i --prefix /tmp/pptr puppeteer-core qrcode            # once, outside the repo
//   docker build -f docker/web.Dockerfile --target production -t storehub-tipos-web-prod .
//   docker run -d --name storehub-tipos-web-prod --network storehub-tipos_default -p 43215:3000 \
//     -e API_URL=http://api:3001 -e NEXT_PUBLIC_API_URL=http://demo-cafe.localhost:43212 storehub-tipos-web-prod
//   node scripts/browser-loyalty-card-types.mjs
// In real deployments the ingress sends /api/* to the API and the rest to the web. Locally the script starts that small
// proxy itself on :43214 (-> web :43215, API :43212), so the browser talks to one origin like in production.
//
// It creates its own store (slug e2e-ui-*, users @e2e-ui.invalid, cards @loyalty-test.invalid), drives the real UI, and deletes
// the store at the end. Refuses to run against anything but localhost. The QR is read from a fake camera (a .y4m video of the
// card's QR), so the real scanner code path is exercised.
import { createRequire } from 'node:module'
import { writeFileSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')
const QRCode = require('qrcode')

const WEB = process.env.WEB_URL ?? 'http://localhost:43214'
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 43215)
const API = process.env.API_URL ?? 'http://localhost:43212'
const PG = process.env.PG_CONTAINER ?? 'storehub-tipos-postgres-1'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const SHOTS = process.env.SHOTS_DIR ?? '/tmp/tipos-shots'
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
const slug = `e2e-ui-${Date.now().toString(36)}`
const adminEmail = `admin@${slug}.invalid`
const cashierEmail = `cashier@${slug}.invalid`
const results = []
let currentName = ''
let activePage = null

// ─── Small helpers ──────────────────────────────────────────────────────────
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
  currentName = name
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
async function typeInto(page, selector, value) {
  await page.waitForSelector(selector, { timeout: 8000 })
  await page.$eval(selector, (e) => { e.focus(); e.select() }) // select ALL of it (a triple click stops at the dot)
  await page.keyboard.press('Backspace')
  await page.type(selector, value)
}
const byLabel = (label) => `input[aria-label="${label}"]`
async function height(page, text, tag = 'button') {
  return page.evaluate((t, tag) => { const e = [...document.querySelectorAll(tag)].find((x) => x.textContent.includes(t) && x.offsetParent !== null); return e ? e.getBoundingClientRect().height : -1 }, text, tag)
}
async function shot(page, name) { await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false }) }
async function notStuck(page, label) {
  await sleep(1500)
  const t = await bodyText(page)
  assert(!t.includes('Cargando...'), `${label}: se quedó en "Cargando..."`)
  assert(!/Application error|Internal Server Error|This page could not be found/i.test(t), `${label}: página de error`)
}

function trackDialogs(page, sink) { page.on('dialog', async (d) => { sink.push(`${d.type()}: ${d.message()}`); await d.dismiss() }) }

// QR as a fake camera: a y4m video (grayscale frames of the QR with a quiet zone).
function writeQrVideo(text, file) {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' })
  const n = qr.modules.size
  const W = 640, H = 480
  const scale = Math.floor(Math.min(W, H) / (n + 8))
  const off = { x: Math.floor((W - n * scale) / 2), y: Math.floor((H - n * scale) / 2) }
  const Y = Buffer.alloc(W * H, 235)
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!qr.modules.data[r * n + c]) continue
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) Y[(off.y + r * scale + dy) * W + off.x + c * scale + dx] = 16
  }
  const chroma = Buffer.alloc((W / 2) * (H / 2), 128)
  const frame = Buffer.concat([Buffer.from('FRAME\n'), Y, chroma, chroma])
  const header = Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`)
  writeFileSync(file, Buffer.concat([header, ...Array.from({ length: 30 }, () => frame)]))
}

async function launch(extra = []) {
  return puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', ...extra],
  })
}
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

// ─── Run ────────────────────────────────────────────────────────────────────
let adminToken = ''
let tenantId = ''
const created = { giftProgram: '', stampsProgram: '', cbProgram: '', cpProgram: '', dsProgram: '', dsCard: '', dsCode: '', cardA: '', cardB: '', codeA: '', cbCard: '', cbCode: '', cpCard: '', cpCode: '' }
const dialogs = []
let browser, browser2, proxy

try {
  proxy = await startProxy()
  // Setup through the API: a store with loyalty and multi-program, one admin and one cashier.
  const t = await api('POST', '/api/platform/tenants', { platform: true, body: { name: 'E2E UI', slug, adminEmail, adminPassword: PASSWORD } })
  assert(t.status === 201 || t.status === 200, `crear tienda: ${t.status} ${JSON.stringify(t.body)}`)
  tenantId = t.body.tenant.id
  await api('PUT', `/api/platform/tenants/${tenantId}`, { platform: true, body: { loyaltyEnabled: true, multiProgramEnabled: true, cardTypesEnabled: true } })
  // New store admins must change their password first (server-enforced since SE-3): clear it before using the admin.
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  adminToken = (await api('POST', '/api/auth/login', { body: { email: adminEmail, password: PASSWORD } })).body.accessToken
  const roles = (await api('GET', '/api/admin/roles', { token: adminToken })).body
  const cashierRole = roles.find((r) => r.name === 'cajero')
  const cu = await api('POST', '/api/admin/users', { token: adminToken, body: { email: cashierEmail, password: PASSWORD, roleId: cashierRole.id } })
  assert(cu.status === 201 || cu.status === 200, `crear cajero: ${cu.status}`)
  // New users must change their password at first login (a separate flow, covered elsewhere): skip it for this pass.
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)

  browser = await launch()
  const page = await browser.newPage()
  await page.setViewport({ width: 1280, height: 900 })
  trackDialogs(page, dialogs)
  activePage = page

  console.log('\nAdministrador (escritorio, imagen de producción de la web)')
  await step('inicia sesión como administrador', async () => { await login(page, adminEmail); assert(page.url().includes('/admin'), 'no entró al panel') })
  await step('abre cada sección del menú y la recarga con la sesión abierta sin quedarse en "Cargando..."', async () => {
    const links = await navLinks(page)
    assert(links.length >= 5, `pocas secciones en el menú: ${links.length}`)
    for (const href of links) {
      await page.goto(`${WEB}${href}`, { waitUntil: 'networkidle2' })
      await notStuck(page, href)
      await page.reload({ waitUntil: 'networkidle2' })
      await notStuck(page, `${href} (recarga)`)
    }
  })

  await page.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
  await step('programa de sellos: se crea con el formulario de siempre (sin cambios)', async () => {
    await clickText(page, 'Programa', { exact: false })
    await waitText(page, 'Nuevo programa')
    await clickText(page, '+ Nuevo programa')
    await waitText(page, 'Tipo de tarjeta')
    await typeInto(page, 'input[placeholder="Ej. Puntos del Café"]', 'Sellos UI')
    await typeInto(page, 'input[placeholder="Ej. 10"]', '3')
    await typeInto(page, 'input[placeholder="Ej. Café gratis"]', 'Café')
    await clickText(page, 'Guardar')
    await waitText(page, 'pt/visita')
    const t = await bodyText(page)
    assert(t.includes('Sellos UI') && t.includes('Café a los 3'), 'el programa de sellos no se listó como siempre')
    created.stampsProgram = psql(`select id from loyalty_programs where tenant_id='${tenantId}' and card_type='stamps'`)
    assert(created.stampsProgram, 'no quedó guardado como sellos')
  })
  await step('tarjeta de regalo: el selector de tipo muestra solo lo que aplica y se guarda con sus reglas', async () => {
    await clickText(page, '+ Nuevo programa')
    await waitText(page, 'Tipo de tarjeta')
    await clickText(page, 'Tarjeta de regalo', { tag: 'button' })
    await waitText(page, 'Monto máximo por operación')
    let t = await bodyText(page)
    assert(!t.includes('Meta de premio') && !t.includes('Puntos de bienvenida'), 'el formulario de regalo muestra campos de sellos')
    assert(t.includes('Al cargar saldo') && t.includes('Al usar saldo') && !t.includes('Al alcanzar la recompensa'), 'avisos del tipo incorrectos')
    assert(t.includes('{saldo}') && t.includes('{monto}') && !t.includes('{faltan}'), 'variables del tipo incorrectas')
    assert(t.includes('no aparece en el corte de caja'), 'falta el aviso del corte de caja')
    assert(t.includes('$250.00'), 'la vista previa no muestra un saldo')
    // The same data-testid as the stamps card (scripts/browser-landing.mjs reads it) on the balance card too.
    assert((await page.$eval('[data-testid="pass-counter"]', (e) => e.textContent)) === '$250.00', 'pass-counter de la tarjeta de saldo')
    await shot(page, '01-programa-regalo')
    await typeInto(page, 'input[placeholder="Ej. Tarjeta de regalo"]', 'Regalo UI')
    await typeInto(page, byLabel('Monto máximo por operación'), '1000')
    await clickText(page, 'Guardar')
    await waitText(page, 'Máximo $1,000.00 por operación')
    t = await bodyText(page)
    assert(t.includes('Tarjeta de regalo') && t.includes('Estas tarjetas no se registran solas'), 'la lista no explica cómo se venden')
    created.giftProgram = psql(`select id from loyalty_programs where tenant_id='${tenantId}' and card_type='gift'`)
    assert(created.giftProgram, 'no quedó guardado como regalo')
  })
  await step('el programa de regalo no ofrece registro público y el de sellos sí; el tipo no se puede cambiar', async () => {
    const t = await bodyText(page)
    assert((t.match(/Página de registro/g) ?? []).length === 1, 'solo el programa de sellos debe tener página de registro')
    await clickText(page, 'Editar', { last: true })
    await waitText(page, 'no se puede cambiar')
    assert(!(await bodyText(page)).includes('Tipo de tarjeta\nSellos'), 'no debe haber selector de tipo al editar')
    await clickText(page, 'Volver')
    await waitText(page, 'Nuevo programa')
  })
  await step('la página pública: el programa de sellos se registra, el de regalo no está disponible', async () => {
    const ok = await fetch(`${WEB}/t/${slug}/loyalty?program=${created.stampsProgram}`)
    assert(ok.status === 200, `registro de sellos: ${ok.status}`)
    const p2 = await browser.newPage()
    await p2.goto(`${WEB}/t/${slug}/loyalty?program=${created.giftProgram}`, { waitUntil: 'networkidle2' })
    await sleep(1000)
    const t = await bodyText(p2)
    await p2.close()
    assert(/no disponible|no está disponible/i.test(t) && !/Correo/i.test(t), `la página de regalo no debe pedir datos: ${t.slice(0, 200)}`)
  })

  await step('cashback: el formulario pide porcentaje y mínimo, valida, y la vista previa muestra la regla', async () => {
    await page.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(page, 'Programa')
    await waitText(page, 'Nuevo programa')
    await clickText(page, '+ Nuevo programa')
    await clickText(page, 'Cashback', { tag: 'button' })
    await waitText(page, 'Cashback (% de la compra)')
    let t = await bodyText(page)
    assert(!t.includes('Meta de premio') && !t.includes('Permitir recargar'), 'el formulario de cashback muestra campos de otros tipos')
    assert(t.includes('Al ganar cashback') && t.includes('Al usar saldo') && !t.includes('Al alcanzar la recompensa'), 'avisos del tipo incorrectos')
    assert(t.includes('5 % de tus compras'), 'la vista previa no muestra el porcentaje')
    await typeInto(page, 'input[placeholder="Ej. Cashback"]', 'Cashback UI')
    await typeInto(page, byLabel('Porcentaje de cashback'), '0')
    await waitText(page, 'Escribe un porcentaje de 0.01 a 100.')
    assert(await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Guardar')?.disabled), 'Guardar debe estar deshabilitado con un porcentaje inválido')
    await typeInto(page, byLabel('Porcentaje de cashback'), '2.5')
    await waitText(page, '2.5 % de tus compras')
    await typeInto(page, byLabel('Compra mínima'), '50')
    await shot(page, '10-programa-cashback')
    await clickText(page, 'Guardar', { exact: true })
    await waitText(page, '2.5 % de cada compra')
    t = await bodyText(page)
    assert((t.match(/Página de registro/g) ?? []).length === 2, 'cashback debe tener página de registro (sellos y cashback)')
    created.cbProgram = psql(`select id from loyalty_programs where tenant_id='${tenantId}' and card_type='cashback'`)
    assert(psql(`select type_config->>'percentBp' || ':' || (type_config->>'minPurchaseCents') from loyalty_programs where id='${created.cbProgram}'`) === '250:5000', 'reglas guardadas incorrectas')
  })
  await step('cashback: la página pública dice cuánto gana y registra al cliente', async () => {
    const p2 = await browser.newPage()
    await p2.goto(`${WEB}/t/${slug}/loyalty?program=${created.cbProgram}`, { waitUntil: 'networkidle2' })
    await waitText(p2, 'Gana 2.5 % de cashback en cada compra')
    await waitText(p2, 'Gana cashback en cada compra.')
    const inputs = await p2.$$('form input')
    await inputs[0].type('Cliente Cashback')
    await inputs[1].type(`cb-ui-${Date.now()}@loyalty-test.invalid`)
    await inputs[2].type('5587654321')
    await clickText(p2, 'Registrarme', { tag: 'button' }).catch(async () => { await p2.$eval('form', (f) => f.requestSubmit()) })
    await waitText(p2, '¡Listo, Cliente!')
    await waitText(p2, 'Muéstrala en caja para ganar cashback y usar tu saldo.')
    await shot(p2, '11-registro-cashback')
    await p2.close()
    created.cbCard = psql(`select id from loyalty_cards where tenant_id='${tenantId}' and customer_name='Cliente Cashback'`)
    created.cbCode = psql(`select member_code from loyalty_cards where id='${created.cbCard}'`)
    assert(created.cbCode && psql(`select balance_cents || ':' || points from loyalty_cards where id='${created.cbCard}'`) === '0:0', 'la tarjeta de cashback debe empezar en $0 y sin puntos')
  })
  await step('cupón: el formulario pide oferta, usos, vigencia y tope; valida y la vista previa muestra la oferta', async () => {
    await page.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(page, 'Programa')
    await waitText(page, 'Nuevo programa')
    await clickText(page, '+ Nuevo programa')
    await clickText(page, 'Cupón', { tag: 'button' })
    await waitText(page, 'Qué da el cupón')
    let t = await bodyText(page)
    assert(!t.includes('Meta de premio') && !t.includes('Monto máximo'), 'el formulario de cupón muestra campos de otros tipos')
    assert(t.includes('Al usar el cupón') && !t.includes('Al comprar') && !t.includes('Al alcanzar la recompensa'), 'avisos del tipo incorrectos')
    assert(t.includes('{cupon}') && t.includes('{vence}') && !t.includes('{saldo}'), 'variables del tipo incorrectas')
    await typeInto(page, 'input[placeholder="Ej. Cupón de bienvenida"]', 'Cupón UI')
    await waitText(page, 'Escribe qué da el cupón.')
    await typeInto(page, byLabel('Qué da el cupón'), '2x1 en cafés')
    await clickText(page, 'Hasta una fecha', { tag: 'button' })
    await waitText(page, 'Elige la fecha en que termina la promoción.')
    await clickText(page, 'Días desde el registro', { tag: 'button' })
    await typeInto(page, byLabel('Días de vigencia'), '30')
    await typeInto(page, byLabel('Tope de cupones'), '0')
    await waitText(page, 'El tope de cupones debe ser')
    await typeInto(page, byLabel('Tope de cupones'), '50')
    assert((await bodyText(page)).includes('CUPÓN'), 'la vista previa no muestra el cupón')
    await shot(page, '14-programa-cupon')
    await clickText(page, 'Guardar', { exact: true })
    await waitText(page, '2x1 en cafés · 1 uso · vence 30 días después del registro · tope 50')
    created.cpProgram = psql(`select id from loyalty_programs where tenant_id='${tenantId}' and card_type='coupon'`)
    assert(psql(`select type_config::text from loyalty_programs where id='${created.cpProgram}'`).includes('"days": 30'), 'reglas guardadas incorrectas')
  })
  await step('cupón: la página pública muestra la oferta y entrega el cupón', async () => {
    const p2 = await browser.newPage()
    await p2.goto(`${WEB}/t/${slug}/loyalty?program=${created.cpProgram}`, { waitUntil: 'networkidle2' })
    await waitText(p2, '🎟 2x1 en cafés')
    await waitText(p2, 'Regístrate y recibe tu cupón.')
    const inputs = await p2.$$('form input')
    await inputs[0].type('Cliente Cupon')
    await inputs[1].type(`cp-ui-${Date.now()}@loyalty-test.invalid`)
    await inputs[2].type('5511223344')
    await p2.$eval('form', (f) => f.requestSubmit())
    await waitText(p2, 'Muéstrala en caja para usar tu cupón.')
    await p2.close()
    created.cpCard = psql(`select id from loyalty_cards where tenant_id='${tenantId}' and customer_name='Cliente Cupon'`)
    created.cpCode = psql(`select member_code from loyalty_cards where id='${created.cpCard}'`)
    assert(psql(`select uses_left || ':' || (expires_at is not null) from loyalty_cards where id='${created.cpCard}'`) === '1:true', 'el cupón debe nacer con 1 uso y fecha de vencimiento')
  })
  await step('cupón: con el tope alcanzado la página dice que se acabaron y no muestra el formulario', async () => {
    psql(`update loyalty_programs set type_config = jsonb_set(type_config, '{maxCards}', '1') where id='${created.cpProgram}'`)
    const p2 = await browser.newPage()
    await p2.goto(`${WEB}/t/${slug}/loyalty?program=${created.cpProgram}`, { waitUntil: 'networkidle2' })
    await waitText(p2, 'Ya se entregaron todos los cupones de esta promoción.')
    assert(!(await p2.$('form')), 'no debe mostrar el formulario')
    await shot(p2, '15-cupon-agotado')
    await p2.close()
    psql(`update loyalty_programs set type_config = jsonb_set(type_config, '{maxCards}', '50') where id='${created.cpProgram}'`)
  })
  await step('descuento: el formulario pide %, condición, quién lo recibe y vigencia; se guarda como "solo a quien se la entregues"', async () => {
    await page.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(page, 'Programa')
    await waitText(page, 'Nuevo programa')
    await clickText(page, '+ Nuevo programa')
    await clickText(page, 'Descuento', { tag: 'button' })
    await waitText(page, 'Quién recibe la tarjeta')
    let t = await bodyText(page)
    assert(!t.includes('Meta de premio') && !t.includes('Qué da el cupón') && !t.includes('Monto máximo'), 'el formulario de descuento muestra campos de otros tipos')
    assert(t.includes('Al registrar un uso') && !t.includes('Al alcanzar la recompensa'), 'avisos del tipo incorrectos')
    assert(t.includes('{descuento}') && !t.includes('{saldo}') && !t.includes('{cupon}'), 'variables del tipo incorrectas')
    await typeInto(page, 'input[placeholder="Ej. Descuento para socios"]', 'Socios UI')
    await typeInto(page, byLabel('Porcentaje de descuento'), '0')
    await waitText(page, 'Escribe un descuento de 0.01 a 100 %.')
    await typeInto(page, byLabel('Porcentaje de descuento'), '15')
    await typeInto(page, byLabel('Condición del descuento'), 'en bebidas')
    await clickText(page, 'Solo a quien se la entregues', { tag: 'button' })
    assert((await bodyText(page)).includes('15 %'), 'la vista previa no muestra el descuento')
    await shot(page, '19-programa-descuento')
    await clickText(page, 'Guardar', { exact: true })
    await waitText(page, '15 % de descuento en bebidas · las entrega tu negocio')
    await waitText(page, 'Entregar tarjeta de descuento')
    created.dsProgram = psql(`select id from loyalty_programs where tenant_id='${tenantId}' and card_type='discount'`)
    assert(psql(`select type_config->>'enrollment' from loyalty_programs where id='${created.dsProgram}'`) === 'staff', 'no quedó como entregado por el negocio')
    const pub = await fetch(`${API}/api/public/loyalty/enroll?program=${created.dsProgram}`, { headers: { 'x-tenant-slug': slug } })
    assert(pub.status === 404, `el programa de socios no debe aceptar registro público (${pub.status})`)
  })
  await step('descuento: entregar la tarjeta desde Tarjetas abre "Entregar tarjeta" con el QR', async () => {
    await clickText(page, 'Tarjetas')
    await waitText(page, 'Entregar tarjeta de descuento')
    await clickText(page, 'Entregar tarjeta de descuento')
    await waitText(page, 'Crear tarjeta')
    await clickText(page, 'Crear tarjeta', { exact: true })
    await waitText(page, 'Escribe el nombre del cliente')
    await typeInto(page, 'input[placeholder="Nombre del cliente"]', 'Socia Descuento')
    await clickText(page, 'Crear tarjeta', { exact: true })
    await waitText(page, 'Entregar tarjeta a Socia')
    await page.waitForSelector('img[alt="Código QR para agregar la tarjeta"]', { timeout: 10000 })
    await clickText(page, 'Cerrar', { exact: true })
    await waitText(page, 'Vigente')
    created.dsCard = psql(`select id from loyalty_cards where tenant_id='${tenantId}' and customer_name='Socia Descuento'`)
    created.dsCode = psql(`select member_code from loyalty_cards where id='${created.dsCard}'`)
    assert(created.dsCode, 'la tarjeta de descuento no se creó')
  })
  await step('vender una tarjeta de regalo: valida el monto, confirma con ConfirmDialog y abre "Entregar tarjeta"', async () => {
    await page.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(page, 'Tarjetas')
    await waitText(page, 'Vender tarjeta de regalo')
    await clickText(page, 'Vender tarjeta de regalo')
    await waitText(page, 'Monto de la tarjeta')
    assert((await bodyText(page)).includes('corte de caja'), 'falta el aviso del corte de caja al vender')
    await typeInto(page, byLabel('Monto de la tarjeta'), 'abc')
    await clickText(page, 'Crear tarjeta', { exact: true })
    await waitText(page, 'Escribe un monto válido')
    await typeInto(page, byLabel('Monto de la tarjeta'), '1000.50')
    await clickText(page, 'Crear tarjeta', { exact: true })
    await waitText(page, 'El monto máximo por operación es $1,000.00')
    await typeInto(page, byLabel('Monto de la tarjeta'), '250')
    await typeInto(page, 'input[placeholder="Quién la recibe"]', 'Cliente UI')
    await page.type('input[type="tel"]', '5512345678')
    await page.type('input[type="email"]', 'regalo-ui@loyalty-test.invalid')
    await clickText(page, 'Crear tarjeta', { exact: true })
    await waitText(page, 'Se creará una tarjeta con $250.00')
    await shot(page, '02-confirmar-venta')
    await clickText(page, 'Crear tarjeta', { last: true })
    await waitText(page, 'Entregar tarjeta a Cliente')
    await page.waitForSelector('img[alt="Código QR para agregar la tarjeta"]', { timeout: 10000 }).catch(() => { throw new Error('no se mostró el QR de entrega') })
    await shot(page, '03-entregar')
    await clickText(page, 'Cerrar', { exact: true })
    created.cardA = psql(`select id from loyalty_cards where tenant_id='${tenantId}' and customer_name='Cliente UI'`)
    created.codeA = psql(`select member_code from loyalty_cards where id='${created.cardA}'`)
    assert(created.cardA && created.codeA, 'la tarjeta no quedó creada')
    assert(psql(`select balance_cents from loyalty_cards where id='${created.cardA}'`) === '25000', 'saldo inicial incorrecto')
  })
  await step('el detalle muestra saldo e historial; recargar, ajustar y revertir actualizan el saldo y el libro', async () => {
    await waitText(page, '$250.00')
    await clickText(page, 'Cliente UI', { tag: 'p' })
    await waitText(page, 'Historial de movimientos')
    let t = await bodyText(page)
    assert(t.includes('Saldo') && t.includes('$250.00') && t.includes('Carga'), 'el detalle no muestra saldo y carga')
    await clickText(page, 'Recargar')
    await typeInto(page, byLabel('Monto a recargar'), '1000.01')
    await clickText(page, 'Continuar')
    await waitText(page, 'Se sumarán $1,000.01')
    await clickText(page, 'Confirmar', { last: true })
    await waitText(page, 'El monto máximo por operación')
    await typeInto(page, byLabel('Monto a recargar'), '50')
    await clickText(page, 'Continuar')
    await waitText(page, 'Quedará con $300.00')
    await clickText(page, 'Confirmar', { last: true })
    await page.waitForFunction(() => document.querySelector('[data-testid="card-balance"]')?.textContent === '$300.00', { timeout: 10000 })
    await clickText(page, 'Ajustar saldo')
    await typeInto(page, byLabel('Monto (usa - para quitar)'), '-25')
    await clickText(page, 'Continuar')
    await waitText(page, 'Escribe el motivo del ajuste')
    await typeInto(page, 'input[placeholder="Ej. Se cobró dos veces"]', 'Cobro duplicado')
    await clickText(page, 'Continuar')
    await waitText(page, 'Quedará con $275.00')
    await clickText(page, 'Confirmar', { last: true })
    await page.waitForFunction(() => document.querySelector('[data-testid="card-balance"]')?.textContent === '$275.00', { timeout: 10000 })
    // Undo the $50 reload.
    const idx = await page.evaluate(() => [...document.querySelectorAll('tbody tr')].findIndex((r) => r.innerText.includes('Carga') && r.innerText.includes('+$50.00')))
    assert(idx >= 0, 'no se encontró la carga de $50')
    await page.evaluate((i) => [...document.querySelectorAll('tbody tr')][i].querySelector('button').click(), idx)
    await waitText(page, 'Revertir movimiento')
    await typeInto(page, 'input[placeholder="Ej. Se cobró dos veces"]', 'Se cobró dos veces')
    await clickText(page, 'Continuar')
    await waitText(page, 'Se revertirá la carga de $50.00')
    await clickText(page, 'Confirmar', { last: true })
    await page.waitForFunction(() => document.querySelector('[data-testid="card-balance"]')?.textContent === '$225.00', { timeout: 10000 })
    t = await bodyText(page)
    assert(t.includes('Reversa'), 'el historial no muestra la reversa')
    const left = await page.evaluate(() => [...document.querySelectorAll('tbody tr')].filter((r) => r.innerText.includes('+$50.00') && r.querySelector('button')).length)
    assert(left === 0, 'la carga revertida aún ofrece "Revertir"')
    await shot(page, '04-detalle')
    assert(psql(`select balance_cents from loyalty_cards where id='${created.cardA}'`) === '22500', 'saldo final del libro incorrecto')
    const ledger = psql(`select coalesce(sum(amount_cents),0) from loyalty_transactions where card_id='${created.cardA}'`)
    assert(ledger === '22500', `el libro (${ledger}) no explica el saldo`)
    await clickText(page, 'Cerrar', { exact: true })
  })
  await step('anular una tarjeta con saldo pide decidir qué pasa con el dinero y lo deja en $0', async () => {
    await clickText(page, 'Vender tarjeta de regalo')
    await typeInto(page, byLabel('Monto de la tarjeta'), '80')
    await typeInto(page, 'input[placeholder="Quién la recibe"]', 'Cliente Anulable')
    await clickText(page, 'Crear tarjeta', { exact: true })
    await clickText(page, 'Crear tarjeta', { last: true })
    await waitText(page, 'Entregar tarjeta a Cliente')
    await clickText(page, 'Cerrar', { exact: true })
    await waitText(page, 'Cliente Anulable')
    await clickText(page, 'Cliente Anulable', { tag: 'p' })
    await waitText(page, 'Historial de movimientos')
    await clickText(page, 'Anular', { exact: true, last: true })
    await waitText(page, 'Anular tarjeta con saldo')
    const t = await bodyText(page)
    assert(t.includes('$80.00') && t.includes('Le devolví el dinero al cliente'), 'faltan las opciones del saldo')
    await shot(page, '05-anular-con-saldo')
    await clickText(page, 'Dar de baja el saldo', { tag: 'label' })
    await clickText(page, 'Anular tarjeta', { last: true })
    await waitText(page, 'Anulada')
    await page.waitForFunction(() => document.querySelector('[data-testid="card-balance"]')?.textContent === '$0.00', { timeout: 10000 })
    assert(psql(`select status || ':' || balance_cents from loyalty_cards where customer_name='Cliente Anulable'`) === 'voided:0', 'no quedó anulada con saldo 0')
    await clickText(page, 'Cerrar', { exact: true })
  })

  await step('vencimiento: activar la regla con clientes con saldo pide confirmar la advertencia legal (ConfirmDialog rojo)', async () => {
    await page.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(page, 'Programa')
    await waitText(page, 'Regalo UI')
    await page.evaluate(() => { const row = [...document.querySelectorAll('div')].find((d) => d.textContent.startsWith('Regalo UI') && d.querySelector('button')); [...(row?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Editar')?.click() })
    await waitText(page, 'Vencimiento del saldo')
    assert(!(await page.$('[data-testid="expiry-rule-warning"]')), 'la advertencia de la regla no debe salir mientras no vence')
    await page.select('select[aria-label="Vencimiento del saldo"]', '12')
    await waitText(page, 'podría infringir leyes de protección al consumidor')
    assert(await page.$('[data-testid="expiry-rule-warning"]'), 'falta la advertencia roja junto a la regla')
    await clickText(page, 'Guardar', { exact: true })
    await waitText(page, 'Guardar de todos modos')
    await waitText(page, 'Ana, tu saldo de $250.00 en E2E UI vence el 31 dic 2026.')
    await shot(page, '22-regla-advertencia')
    await clickText(page, 'Cancelar', { exact: true, last: true })
    assert(psql(`select coalesce(type_config->>'expiresMonths','null') from loyalty_programs where id='${created.giftProgram}'`) === 'null', 'cancelar no debe guardar la regla')
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Guardar' && !b.disabled), { timeout: 10000 })
    await clickText(page, 'Guardar', { exact: true })
    await waitText(page, 'Guardar de todos modos')
    await clickText(page, 'Guardar de todos modos', { last: true })
    await waitText(page, 'Nuevo programa')
    assert(psql(`select type_config->>'expiresMonths' from loyalty_programs where id='${created.giftProgram}'`) === '12', 'la regla no se guardó')
  })
  await step('vencimiento: aplicar a tarjetas ya entregadas con vista previa; bajo responsabilidad pide ENTIENDO; se puede cancelar', async () => {
    // The gift cards so far: "Cliente UI" with $225.00 and "Cliente Anulable" voided at $0 (not affected).
    await page.evaluate(() => { const row = [...document.querySelectorAll('div')].find((d) => d.textContent.startsWith('Regalo UI') && d.querySelector('button')); [...(row?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Editar')?.click() })
    await page.waitForSelector('[data-testid="expiry-apply"]', { timeout: 10000 })
    await page.waitForSelector('[data-testid="expiry-preview"]', { timeout: 10000 })
    let t = await page.$eval('[data-testid="expiry-preview"]', (e) => e.textContent)
    assert(/1 tarjeta con saldo \(\$225\.00\)/.test(t), `vista previa inesperada: ${t}`)
    const legal = await page.$eval('[data-testid="expiry-legal"]', (e) => getComputedStyle(e).color)
    assert(legal.startsWith('rgb(185') || legal.includes('185, 28, 28'), `la advertencia no está en rojo: ${legal}`)
    // Too early without the red path: the server says so.
    await page.$eval('input[aria-label="Último día del saldo"]', (e, v) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(e, v); e.dispatchEvent(new Event('input', { bubbles: true })) }, new Date(Date.now() + 10 * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' }))
    await waitText(page, 'Para avisar a tus clientes con al menos 30 días')
    await clickText(page, 'Aplicar antes de 30 días, bajo mi responsabilidad')
    await page.waitForSelector('[data-testid="expiry-override"]')
    assert(await page.$eval('[data-testid="expiry-override"] button', (b) => b.disabled), 'sin ENTIENDO el botón rojo debe estar deshabilitado')
    await typeInto(page, 'input[aria-label="Escribe ENTIENDO"]', 'entiendo')
    await page.waitForSelector('[data-testid="expiry-preview"]', { timeout: 10000 })
    await shot(page, '23-vencer-bajo-responsabilidad')
    await clickText(page, 'Aplicar bajo mi responsabilidad')
    await waitText(page, 'vencerá el')
    await clickText(page, 'Aplicar', { exact: true, last: true })
    await waitText(page, 'Listo: 1 tarjeta vence el')
    await waitText(page, 'con menos de 30 días de aviso')
    assert(psql(`select payload->>'underResponsibility' from audit_log where entity_id='${created.giftProgram}' and event_type='loyalty_expiry_applied'`) === 'true', 'la auditoría no registra la responsabilidad')
    assert(psql(`select count(*) from loyalty_notice_log where program_id='${created.giftProgram}' and kind='expiry_applied'`) === '1', 'no se registró el aviso al cliente')
    await clickText(page, 'Cancelar', { exact: true })
    await waitText(page, 'Cancelar vencimiento')
    await clickText(page, 'Cancelar vencimiento', { last: true })
    await waitText(page, 'Vencimiento cancelado: 1 tarjeta ya no vence')
    assert(psql(`select count(*) from loyalty_cards where program_id='${created.giftProgram}' and expires_at is not null and balance_cents > 0`) === '0', 'las tarjetas siguen con fecha')
    await shot(page, '24-vencimiento-cancelado')
    await clickText(page, 'Volver')
  })

  console.log('\nCerrar sesión y entrar como cajero (con la API lenta)')
  await step('cierra sesión; el cajero entra con respuestas lentas y no ve datos del administrador', async () => {
    await logout(page)
    await page.setRequestInterception(true)
    page.on('request', async (req) => {
      if (req.url().includes('/api/admin/loyalty/')) await sleep(1500)
      req.continue()
    })
    await login(page, cashierEmail)
    await page.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await sleep(2500)
    const t = await bodyText(page)
    assert(!t.includes('Cliente UI') && !t.includes('Regalo UI') && !t.includes('Sellos UI'), 'el cajero ve datos del administrador')
    assert(t.includes('Iniciar escáner') && !t.includes('Programa\n') && !t.includes('Vender tarjeta'), 'el cajero debe ver solo el escáner')
    const tabs = await page.evaluate(() => [...document.querySelectorAll('button')].map((b) => b.textContent.trim()).filter((x) => /Tarjetas|Campañas|Programa/.test(x)))
    assert(tabs.length === 0, `pestañas de administración visibles para el cajero: ${tabs}`)
    await page.setRequestInterception(false)
    page.removeAllListeners('request')
  })
  await step('el cajero ve solo sus secciones y cada una carga también al recargar', async () => {
    const links = await navLinks(page)
    assert(links.length >= 1 && links.every((h) => !/users|settings|audit|analytics|approvals|documents/.test(h)), `secciones inesperadas: ${links}`)
    for (const href of links) {
      await page.goto(`${WEB}${href}`, { waitUntil: 'networkidle2' })
      await notStuck(page, href)
      await page.reload({ waitUntil: 'networkidle2' })
      await notStuck(page, `${href} (recarga)`)
    }
    // A tab only an administrator has: the API refuses it too.
    const login2 = await api('POST', '/api/auth/login', { body: { email: cashierEmail, password: PASSWORD } })
    const r = await api('GET', '/api/admin/loyalty/cards', { token: login2.body.accessToken })
    assert(r.status === 403, `el cajero pudo listar tarjetas: ${r.status}`)
  })
  await logout(page)
  await page.close()
  await browser.close()

  // Second browser: mobile cashier with the fake camera reading card A's QR.
  console.log('\nCajero en celular con cámara simulada (QR de la tarjeta de regalo)')
  writeQrVideo(created.codeA, '/tmp/tipos-qr-a.y4m')
  browser2 = await launch(['--use-file-for-fake-video-capture=/tmp/tipos-qr-a.y4m'])
  const m = await browser2.newPage()
  await m.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  trackDialogs(m, dialogs)
  activePage = m
  await step('el escáner muestra cuándo vence el saldo', async () => {
    psql(`update loyalty_cards set expires_at = '2027-06-01T05:59:59.999' where id='${created.cardA}'`)
    await login(m, cashierEmail)
    await m.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await typeInto(m, 'input[type="tel"]', '55 1234 5678')
    await clickText(m, 'Buscar')
    await waitText(m, 'Ver saldo')
    await clickText(m, 'Ver saldo')
    await m.waitForSelector('[data-testid="balance-expiry"]', { timeout: 10000 })
    assert((await m.$eval('[data-testid="balance-expiry"]', (e) => e.textContent)) === 'Vence el 31 may 2027', 'fecha de vencimiento incorrecta')
    psql(`update loyalty_cards set expires_at = null where id='${created.cardA}'`)
  })
  await step('búsqueda por celular: se ve el saldo, pero no se puede gastar', async () => {
    await m.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await typeInto(m, 'input[type="tel"]', '55 1234 5678')
    await clickText(m, 'Buscar')
    await waitText(m, 'Saldo $225.00')
    await clickText(m, 'Ver saldo')
    await waitText(m, 'solo se puede consultar')
    const t = await bodyText(m)
    assert(!t.includes('Usar saldo') && !t.includes('Registrar visita'), 'por celular no debe ofrecer cobrar')
    await shot(m, '06-celular-consulta')
    assert(psql(`select balance_cents from loyalty_cards where id='${created.cardA}'`) === '22500', 'consultar cambió el saldo')
  })
  await step('QR con la cámara: muestra el saldo; valida montos; cobra con confirmación; usar todo deja $0', async () => {
    await m.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(m, 'Iniciar escáner')
    await m.waitForSelector('[data-testid="gift-balance"]', { timeout: 25000 })
    assert((await m.$eval('[data-testid="gift-balance"]', (e) => e.textContent)) === '$225.00', 'saldo leído incorrecto')
    await shot(m, '07-celular-escaneo')
    assert((await height(m, 'Usar saldo')) >= 40 && (await height(m, 'Usar todo')) >= 40, `botones táctiles menores de 40 px (${await height(m, 'Usar saldo')}, ${await height(m, 'Usar todo')})`)
    await typeInto(m, byLabel('Monto a descontar'), '400')
    await clickText(m, 'Usar saldo', { exact: true })
    await waitText(m, 'no alcanza para $400.00')
    await typeInto(m, byLabel('Monto a descontar'), '1,000')
    await clickText(m, 'Usar saldo', { exact: true })
    await waitText(m, 'no alcanza')
    await typeInto(m, byLabel('Monto a descontar'), '30.5')
    await clickText(m, 'Usar saldo', { exact: true })
    await waitText(m, 'Se descontarán $30.50')
    await shot(m, '08-celular-confirmar')
    await clickText(m, 'Descontar', { last: true })
    await waitText(m, 'Se descontaron $30.50. Saldo: $194.50')
    assert(psql(`select balance_cents from loyalty_cards where id='${created.cardA}'`) === '19450', 'el saldo de la base no coincide')
    await clickText(m, 'Usar todo')
    assert((await m.$eval(byLabel('Monto a descontar'), (e) => e.value)) === '194.50', 'usar todo no puso el saldo')
    await clickText(m, 'Usar saldo', { exact: true })
    await clickText(m, 'Descontar', { last: true })
    await waitText(m, 'Saldo: $0.00')
    await typeInto(m, byLabel('Monto a descontar'), '1')
    await clickText(m, 'Usar saldo', { exact: true })
    await waitText(m, 'no alcanza')
    assert(psql(`select balance_cents from loyalty_cards where id='${created.cardA}'`) === '0', 'el saldo debía quedar en 0')
    const rows = psql(`select count(*) from loyalty_transactions where card_id='${created.cardA}' and type='spend'`)
    assert(rows === '2', `se esperaban 2 cobros, hay ${rows}`)
    await shot(m, '09-celular-cero')
  })
  await step('el administrador ve los cobros del cajero en el historial y el libro cuadra', async () => {
    const ledgerSum = psql(`select coalesce(sum(amount_cents),0) from loyalty_transactions where card_id='${created.cardA}'`)
    assert(ledgerSum === '0', `el libro suma ${ledgerSum} y el saldo es 0`)
    const d = await api('GET', `/api/admin/loyalty/cards/${created.cardA}`, { token: (await api('POST', '/api/auth/login', { body: { email: adminEmail, password: PASSWORD } })).body.accessToken })
    const spends = d.body.transactions.items.filter((x) => x.type === 'spend').map((x) => x.amountCents).sort((a, b) => a - b)
    assert(JSON.stringify(spends) === JSON.stringify([-19450, -3050]), `cobros en el detalle: ${spends}`)
  })
  await step('ningún diálogo nativo del navegador (alert/confirm) apareció en toda la prueba', async () => {
    assert(dialogs.length === 0, `diálogos nativos: ${dialogs.join(' | ')}`)
  })
  await m.close()
  await browser2.close()

  console.log('\nCajero en celular: tarjeta de cashback')
  writeQrVideo(created.cbCode, '/tmp/tipos-qr-cb.y4m')
  browser2 = await launch(['--use-file-for-fake-video-capture=/tmp/tipos-qr-cb.y4m'])
  const c = await browser2.newPage()
  await c.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  trackDialogs(c, dialogs)
  activePage = c
  await step('QR de cashback: compra bajo el mínimo se rechaza; $200 gana $5.00 con vista previa y confirmación', async () => {
    await login(c, cashierEmail)
    await c.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(c, 'Iniciar escáner')
    await c.waitForSelector('[data-testid="cashback-balance"]', { timeout: 25000 })
    assert((await c.$eval('[data-testid="cashback-balance"]', (e) => e.textContent)) === '$0.00', 'saldo inicial incorrecto')
    assert((await bodyText(c)).includes('2.5 % de cada compra'), 'no muestra el porcentaje')
    assert((await height(c, 'Registrar compra')) >= 40, 'botón menor de 40 px')
    await typeInto(c, byLabel('Total de la compra'), '40')
    await clickText(c, 'Registrar compra', { exact: true })
    await waitText(c, 'La compra mínima para ganar cashback es $50.00.')
    await typeInto(c, byLabel('Total de la compra'), '200')
    await c.waitForFunction(() => document.querySelector('[data-testid="cashback-preview"]')?.textContent.includes('$5.00'), { timeout: 5000 })
    await clickText(c, 'Registrar compra', { exact: true })
    await waitText(c, 'Cobra $200.00 al cliente. Gana $5.00 de cashback.')
    await shot(c, '12-cashback-confirmar')
    await clickText(c, 'Registrar', { exact: true, last: true })
    await waitText(c, 'Compra registrada. Cobra $200.00 al cliente.')
    await waitText(c, 'Cashback ganado: $5.00')
    assert(psql(`select balance_cents from loyalty_cards where id='${created.cbCard}'`) === '500', 'saldo en la base incorrecto')
  })
  await step('cashback: al volver a escanear avisa la compra reciente; usar saldo cobra solo la diferencia', async () => {
    await c.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(c, 'Iniciar escáner')
    await c.waitForSelector('[data-testid="cashback-balance"]', { timeout: 25000 })
    await waitText(c, 'ya se registró una compra en esta tarjeta')
    await typeInto(c, byLabel('Total de la compra'), '100')
    await clickText(c, 'Usar saldo disponible')
    assert((await c.$eval(byLabel('Saldo que usa (opcional)'), (e) => e.value)) === '5.00', 'usar saldo no puso $5.00')
    await c.waitForFunction(() => document.querySelector('[data-testid="cashback-preview"]')?.textContent.includes('Cobrar $95.00'), { timeout: 5000 })
    await clickText(c, 'Registrar compra', { exact: true })
    await waitText(c, 'Atención: hace')
    await waitText(c, 'Cobra $95.00 al cliente.')
    await clickText(c, 'Registrar', { exact: true, last: true })
    await waitText(c, 'Compra registrada. Cobra $95.00 al cliente.')
    // 2.5 % of $95 = $2.375 -> $2.37
    await waitText(c, 'Saldo: $2.37')
    await shot(c, '13-cashback-con-saldo')
    assert(psql(`select balance_cents from loyalty_cards where id='${created.cbCard}'`) === '237', 'saldo en la base incorrecto')
    assert(psql(`select string_agg(type || ':' || amount_cents, ',' order by created_at) from loyalty_transactions where card_id='${created.cbCard}'`) === 'cashback:500,spend:-500,cashback:237', 'el libro no tiene los movimientos esperados')
    const sum = psql(`select sum(amount_cents) from loyalty_transactions where card_id='${created.cbCard}'`)
    assert(sum === '237', 'el libro no explica el saldo')
  })
  await step('ningún diálogo nativo del navegador apareció en la parte de cashback', async () => {
    assert(dialogs.length === 0, `diálogos nativos: ${dialogs.join(' | ')}`)
  })
  await c.close()
  await browser2.close()

  console.log('\nCajero en celular: cupón')
  writeQrVideo(created.cpCode, '/tmp/tipos-qr-cp.y4m')
  browser2 = await launch(['--use-file-for-fake-video-capture=/tmp/tipos-qr-cp.y4m'])
  const k = await browser2.newPage()
  await k.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  trackDialogs(k, dialogs)
  activePage = k
  await step('QR del cupón: muestra oferta, estado y vencimiento; se usa con confirmación; al reescanear dice que ya se usó', async () => {
    await login(k, cashierEmail)
    await k.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(k, 'Iniciar escáner')
    await k.waitForSelector('[data-testid="coupon-description"]', { timeout: 25000 })
    assert((await k.$eval('[data-testid="coupon-description"]', (e) => e.textContent)) === '2x1 en cafés', 'oferta incorrecta')
    assert((await k.$eval('[data-testid="coupon-state"]', (e) => e.textContent)) === 'Disponible', 'estado incorrecto')
    await waitText(k, 'Vence el')
    assert((await height(k, 'Usar cupón')) >= 40, 'botón menor de 40 px')
    await clickText(k, 'Usar cupón')
    await waitText(k, '¿Entregar «2x1 en cafés» a Cliente Cupon? Es de un solo uso.')
    await shot(k, '16-cupon-confirmar')
    await clickText(k, 'Usar cupón', { last: true })
    await waitText(k, 'Cupón usado: entrega «2x1 en cafés».')
    assert((await k.$eval('[data-testid="coupon-state"]', (e) => e.textContent)) === 'Usado', 'el estado no cambió a usado')
    assert(psql(`select uses_left from loyalty_cards where id='${created.cpCard}'`) === '0', 'la base no quedó en 0 usos')
    await k.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(k, 'Iniciar escáner')
    await k.waitForSelector('[data-testid="coupon-state"]', { timeout: 25000 })
    await waitText(k, 'Este cupón ya se usó.')
    assert(!(await bodyText(k)).includes('🎟️ Usar cupón'), 'no debe ofrecer usarlo otra vez')
    await shot(k, '17-cupon-usado')
  })
  await k.close()
  await step('el administrador ve que un cupón usado no se puede entregar y devuelve el uso marcado por error desde el detalle', async () => {
    const pg = await browser2.newPage()
    await pg.setViewport({ width: 1280, height: 900 })
    trackDialogs(pg, dialogs)
    activePage = pg
    await login(pg, adminEmail)
    await pg.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(pg, 'Tarjetas')
    await waitText(pg, 'Cliente Cupon')
    // A used coupon is not delivered again (cardDeliveryProblem): the list says why instead of "Entregar tarjeta".
    await waitText(pg, 'Cupón usado')
    await clickText(pg, 'Cliente Cupon', { tag: 'p' })
    await waitText(pg, 'Historial de movimientos')
    assert((await pg.$eval('[data-testid="card-coupon-state"]', (e) => e.textContent)) === 'Usado', 'el detalle no muestra Usado')
    await waitText(pg, 'Este cupón ya se usó; no se puede entregar.')
    // Only inside the card detail (the dialog): the other cards of the list behind it keep their own button.
    const handoffButtons = async () => pg.evaluate(() => [...(document.querySelector('[role="dialog"][aria-label="Detalle del cliente"]')?.querySelectorAll('button') ?? [])].filter((b) => b.textContent.trim() === 'Entregar tarjeta' && b.getClientRects().length).length)
    assert((await handoffButtons()) === 0, 'un cupón usado no debe ofrecer "Entregar tarjeta"')
    await clickText(pg, 'Devolver uso')
    await waitText(pg, 'Devolver uso del cupón')
    await typeInto(pg, 'input[placeholder="Ej. Se cobró dos veces"]', 'Se escaneó por error')
    await clickText(pg, 'Continuar')
    await waitText(pg, 'Se devolverá el uso del cupón al cliente.')
    await clickText(pg, 'Confirmar', { last: true })
    await pg.waitForFunction(() => document.querySelector('[data-testid="card-coupon-state"]')?.textContent === 'Disponible', { timeout: 10000 })
    // Available again: it can be delivered again.
    await pg.waitForFunction(() => [...(document.querySelector('[role="dialog"][aria-label="Detalle del cliente"]')?.querySelectorAll('button') ?? [])].some((b) => b.textContent.trim() === 'Entregar tarjeta' && b.getClientRects().length), { timeout: 10000 })
    await shot(pg, '18-cupon-devuelto')
    assert(psql(`select uses_left from loyalty_cards where id='${created.cpCard}'`) === '1', 'el uso no se devolvió')
    await pg.close()
  })
  await step('ningún diálogo nativo del navegador apareció en la parte de cupón', async () => {
    assert(dialogs.length === 0, `diálogos nativos: ${dialogs.join(' | ')}`)
  })
  await browser2.close()

  console.log('\nCajero en celular: descuento')
  writeQrVideo(created.dsCode, '/tmp/tipos-qr-ds.y4m')
  browser2 = await launch(['--use-file-for-fake-video-capture=/tmp/tipos-qr-ds.y4m'])
  const d = await browser2.newPage()
  await d.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  trackDialogs(d, dialogs)
  activePage = d
  await step('QR de descuento: muestra el % grande; registra un uso con monto (ahorro) y otro sin monto', async () => {
    await login(d, cashierEmail)
    await d.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(d, 'Iniciar escáner')
    await d.waitForSelector('[data-testid="discount-percent"]', { timeout: 25000 })
    assert((await d.$eval('[data-testid="discount-percent"]', (e) => e.textContent)) === '15 %', 'porcentaje incorrecto')
    await waitText(d, 'de descuento en bebidas')
    assert((await height(d, 'Registrar uso')) >= 40, 'botón menor de 40 px')
    await typeInto(d, byLabel('Total de la compra'), 'abc')
    await clickText(d, 'Registrar uso', { exact: true })
    await waitText(d, 'Escribe un monto válido')
    await typeInto(d, byLabel('Total de la compra'), '120')
    await d.waitForFunction(() => document.querySelector('[data-testid="discount-preview"]')?.textContent.includes('$18.00'), { timeout: 5000 })
    await clickText(d, 'Registrar uso', { exact: true })
    await waitText(d, 'Compra de $120.00: aplica $18.00 de descuento y cobra $102.00.')
    await shot(d, '20-descuento-confirmar')
    await clickText(d, 'Registrar', { exact: true, last: true })
    await waitText(d, 'Uso registrado. Ahorro del cliente: $18.00.')
    await d.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(d, 'Iniciar escáner')
    await d.waitForSelector('[data-testid="discount-percent"]', { timeout: 25000 })
    await waitText(d, 'ya se registró un uso de esta tarjeta')
    await clickText(d, 'Registrar uso', { exact: true })
    await waitText(d, 'Aplica 15 % de descuento en bebidas en la cuenta.')
    await clickText(d, 'Registrar', { exact: true, last: true })
    await waitText(d, 'Uso registrado.')
    assert(psql(`select string_agg(coalesce(purchase_cents::text,'-') || ':' || coalesce(amount_cents::text,'-'), ',' order by created_at) from loyalty_transactions where card_id='${created.dsCard}' and type='discount_use'`) === '12000:1800,-:-', 'usos registrados incorrectos')
    assert(psql(`select balance_cents || ':' || points from loyalty_cards where id='${created.dsCard}'`) === '0:0', 'el descuento no debe mover saldo ni puntos')
  })
  await step('descuento vencido: el escáner dice que no se aplique y no ofrece registrar', async () => {
    psql(`update loyalty_cards set expires_at = '2026-01-01T05:59:59.999Z' where id='${created.dsCard}'`)
    await d.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(d, 'Iniciar escáner')
    await d.waitForSelector('[data-testid="discount-expired"]', { timeout: 25000 })
    await waitText(d, 'Este descuento ya venció. No lo apliques.')
    await waitText(d, 'Venció el 31 dic 2025')
    assert(!(await bodyText(d)).includes('Registrar uso'), 'no debe ofrecer registrar un uso vencido')
    await shot(d, '21-descuento-vencido')
  })
  await step('ningún diálogo nativo del navegador apareció en la parte de descuento', async () => {
    assert(dialogs.length === 0, `diálogos nativos: ${dialogs.join(' | ')}`)
  })
  await d.close()

  // ─── D14: the card types add-on removed from /platform ───────────────────
  console.log('\nAdd-on de tipos de tarjeta retirado (D14)')
  const browser3 = await launch()
  const ctx = await browser3.createBrowserContext()
  const pl = await ctx.newPage()
  await pl.setViewport({ width: 1280, height: 900 })
  trackDialogs(pl, dialogs)
  activePage = pl
  await step('/platform: la casilla "Tipos de tarjeta" refleja el add-on y quitarla lo apaga en la tienda', async () => {
    await pl.goto(`${WEB}/platform/login`, { waitUntil: 'networkidle2' })
    await typeInto(pl, 'input[type="password"]', PLATFORM_KEY)
    await clickText(pl, 'Acceder')
    await waitText(pl, slug)
    await pl.evaluate((sl) => {
      const row = [...document.querySelectorAll('tr, li, div')].reverse().find((e) => e.textContent?.includes(sl) && [...e.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Editar'))
      ;[...row.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Editar').click()
    }, slug)
    await waitText(pl, 'Add-on: Tipos de tarjeta')
    const box = async () => pl.evaluate(() => [...document.querySelectorAll('label')].find((l) => l.textContent?.includes('Add-on: Tipos de tarjeta')).querySelector('input').checked)
    assert((await box()) === true, 'la casilla debía estar marcada (la tienda tiene el add-on)')
    await shot(pl, '22-platform-addon')
    await pl.evaluate(() => [...document.querySelectorAll('label')].find((l) => l.textContent?.includes('Add-on: Tipos de tarjeta')).querySelector('input').click())
    await clickText(pl, 'Guardar')
    await waitGone(pl, 'Add-on: Tipos de tarjeta')
    const modules = JSON.parse(psql(`select config->'modules' from tenants where id='${tenantId}'`))
    assert(modules.loyaltyCardTypes === false && modules.loyaltyMultiProgram === true && modules.loyalty === true, `módulos: ${JSON.stringify(modules)}`)
  })
  await step('administrador: aviso del add-on retirado; el formulario nuevo solo ofrece sellos; no se vende ni se entrega; sin Recargar', async () => {
    await login(pl, adminEmail)
    await pl.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(pl, 'Programa', { exact: false })
    await pl.waitForSelector('[data-testid="types-addon-removed"]', { timeout: 10000 })
    await waitText(pl, 'Sin el add-on de tipos de tarjeta: solo se usa el saldo y los cupones vigentes.')
    await shot(pl, '23-addon-retirado-programas')
    await clickText(pl, '+ Nuevo programa')
    await waitText(pl, 'Nombre del programa')
    const form = await bodyText(pl)
    assert(!form.includes('Tipo de tarjeta') && !form.includes('Tarjeta de regalo'), 'sin el add-on el formulario no debe ofrecer otros tipos')
    await clickText(pl, '← Volver')
    await clickText(pl, 'Tarjetas', { exact: false })
    await waitText(pl, 'Cliente')
    const cards = await bodyText(pl)
    assert(!cards.includes('Vender tarjeta de regalo') && !cards.includes('Entregar tarjeta de descuento'), 'sin el add-on no se vende ni se entrega')
    await clickText(pl, 'Cliente UI', { tag: 'p' })
    await waitText(pl, 'Historial de movimientos')
    const buttons = await pl.evaluate(() => [...document.querySelectorAll('button')].map((b) => b.textContent?.trim()))
    assert(!buttons.includes('Recargar'), 'sin el add-on el detalle no debe ofrecer Recargar')
    await shot(pl, '23b-addon-retirado-detalle')
  })
  await step('cajero: la tarjeta de regalo se consulta y avisa que solo se usa el saldo', async () => {
    await pl.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' }) // closes the card detail
    await logout(pl)
    await login(pl, cashierEmail)
    await pl.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await typeInto(pl, 'input[type="tel"]', '55 1234 5678')
    await clickText(pl, 'Buscar')
    await waitText(pl, 'Ver saldo')
    await clickText(pl, 'Ver saldo')
    await waitText(pl, 'Esta tarjeta ya no se puede recargar. El cliente sí puede usar su saldo.')
    await shot(pl, '24-addon-retirado-cajero')
  })
  await step('ningún diálogo nativo del navegador apareció en la parte del add-on', async () => {
    assert(dialogs.length === 0, `diálogos nativos: ${dialogs.join(' | ')}`)
  })
  await browser3.close()
} catch (e) {
  results.push({ name: `error general en "${currentName}"`, ok: false, error: String(e?.stack ?? e) })
  console.log(`  ✗ error general: ${String(e?.message ?? e)}`)
} finally {
  await browser?.close().catch(() => {})
  await browser2?.close().catch(() => {})
  proxy?.close()
  // Cleanup: the store and everything under it (cascade). Counts proof that nothing is left.
  if (tenantId) {
    try {
      psql(`delete from tenants where id='${tenantId}'`)
      console.log(`\nLimpieza: tiendas restantes con ese id = ${psql(`select count(*) from tenants where id='${tenantId}'`)}; tarjetas @loyalty-test.invalid de la prueba = ${psql(`select count(*) from loyalty_cards where tenant_id='${tenantId}'`)}`)
    } catch (e) { console.log('Limpieza falló:', e.message) }
  }
}
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} casos pasaron. Capturas en ${SHOTS}`)
if (failed.length) { for (const f of failed) console.log(`FALLÓ: ${f.name}\n  ${f.error}`); process.exit(1) }
