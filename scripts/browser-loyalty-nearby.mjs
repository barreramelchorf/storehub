// Browser pass for "Cerca del local" (Lealtad > Programa), against the local Docker Compose stack with the PRODUCTION web image.
// Until the shared browser suite (apps/web/e2e-browser) exists, this is the headless script AGENTS.md accepts.
//
//   npm i --prefix /tmp/pptr puppeteer-core                   # once, outside the repo
//   docker build -f docker/web.Dockerfile --target production -t storehub-geo-web-prod .
//   docker run -d --name storehub-geo-web-prod --network storehub-geo_default -p 44145:3000 \
//     -e API_URL=http://api:3001 -e NEXT_PUBLIC_API_URL=http://demo-cafe.localhost:44143 storehub-geo-web-prod
//   WEB_URL=http://localhost:44146 WEB_UPSTREAM_PORT=44145 API_URL=http://localhost:44143 PG_CONTAINER=storehub-geo-postgres-1 \
//     node scripts/browser-loyalty-nearby.mjs
// The script starts the small proxy (/api/* -> API, the rest -> web) so the browser talks to one origin like the ingress.
// It creates its own store (slug e2e-ui-*, users @e2e-ui.invalid), drives the real UI at 1280 px and 390 px, and deletes the
// store at the end. Refuses to run against anything but localhost. The phone's GPS is simulated with Chrome's geolocation override.
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')

const WEB = process.env.WEB_URL ?? 'http://localhost:44146'
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 44145)
const API = process.env.API_URL ?? 'http://localhost:44143'
const PG = process.env.PG_CONTAINER ?? 'storehub-geo-postgres-1'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const SHOTS = process.env.SHOTS_DIR ?? '/tmp/geo-shots'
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

async function launch(extra = []) {
  return puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--no-sandbox', ...extra],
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
let programId = ''
const dialogs = []
let browser, proxy
const ORIGIN = new URL(WEB).origin

try {
  proxy = await startProxy()
  const t = await api('POST', '/api/platform/tenants', { platform: true, body: { name: 'E2E UI', slug, adminEmail, adminPassword: PASSWORD } })
  assert(t.status === 201 || t.status === 200, `crear tienda: ${t.status} ${JSON.stringify(t.body)}`)
  tenantId = t.body.tenant.id
  await api('PUT', `/api/platform/tenants/${tenantId}`, { platform: true, body: { loyaltyEnabled: true } })
  // New store admins must change their password first (server-enforced since SE-3): clear it before using the admin.
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  adminToken = (await api('POST', '/api/auth/login', { body: { email: adminEmail, password: PASSWORD } })).body.accessToken
  const roles = (await api('GET', '/api/admin/roles', { token: adminToken })).body
  const cashierRole = roles.find((r) => r.name === 'cajero')
  const cu = await api('POST', '/api/admin/users', { token: adminToken, body: { email: cashierEmail, password: PASSWORD, roleId: cashierRole.id } })
  assert(cu.status === 201 || cu.status === 200, `crear cajero: ${cu.status}`)
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const p = await api('POST', '/api/admin/loyalty/programs', { token: adminToken, body: { name: 'Sellos UI', rewardThreshold: 5, rewardDescription: 'Café gratis', welcomePoints: 1 } })
  assert(p.status === 201, `crear programa: ${p.status}`)
  programId = p.body.id

  browser = await launch()
  const ctx = browser.defaultBrowserContext()
  await ctx.overridePermissions(ORIGIN, ['geolocation'])
  const page = await browser.newPage()
  await page.setViewport({ width: 1280, height: 900 })
  await page.setGeolocation({ latitude: 19.4326, longitude: -99.1332, accuracy: 15 })
  trackDialogs(page, dialogs)
  activePage = page

  const openProgramForm = async () => {
    await page.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(page, 'Programa', { exact: false })
    await waitText(page, 'Editar')
    await clickText(page, 'Editar')
    await page.waitForSelector('[data-testid="nearby-section"]', { timeout: 12000 }) // the heading is uppercase by CSS, so innerText cannot be matched
  }
  const overflowX = (pg) => pg.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)

  console.log('\nAdministrador (escritorio, 1280 px)')
  await step('inicia sesión y abre cada sección del menú; recarga con la sesión abierta sin quedarse en "Cargando..."', async () => {
    await login(page, adminEmail)
    const links = await navLinks(page)
    assert(links.length >= 3, `pocas secciones en el menú: ${links.length}`)
    for (const href of links) {
      await page.goto(`${WEB}${href}`, { waitUntil: 'networkidle2' })
      await notStuck(page, href)
      await page.reload({ waitUntil: 'networkidle2' })
      await notStuck(page, `${href} (recarga)`)
    }
  })
  await step('sin ubicación: la sección explica que falta y el interruptor está bloqueado', async () => {
    await openProgramForm()
    const t = await bodyText(page)
    assert(t.includes('Todavía no marcas tu local'), 'no avisa que falta el punto')
    assert(await page.$eval('[data-testid="nearby-toggle"]', (e) => e.disabled), 'el interruptor debe estar bloqueado sin punto')
    assert((await page.$$('[data-testid="nearby-message"]')).length === 0, 'el texto no debe aparecer apagado')
    await shot(page, '01-sin-ubicacion')
  })
  await step('(0, 0) y otros puntos malos: mensaje en español y el botón de guardar bloqueado', async () => {
    await typeInto(page, byLabel('Latitud'), '0'); await typeInto(page, byLabel('Longitud'), '0')
    await waitText(page, '(0, 0) no es una ubicación real')
    assert(await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Guardar ubicación')).disabled), 'se puede guardar (0, 0)')
    await typeInto(page, byLabel('Longitud'), '99.1332'); await typeInto(page, byLabel('Latitud'), '19.4326')
    await waitText(page, 'no está en México')
    await typeInto(page, byLabel('Latitud'), 'abc'); await typeInto(page, byLabel('Longitud'), '-99.1')
    await waitText(page, 'como números')
    await typeInto(page, byLabel('Latitud'), ''); await typeInto(page, byLabel('Longitud'), '')
    assert(await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Guardar ubicación')).disabled), 'vacío no debe poder guardarse')
    assert((await page.$$('[data-testid="nearby-problem"]')).length === 0, 'vacío no es un error: nada que mostrar')
  })
  await step('"Estoy en mi local" rellena el punto con la ubicación del navegador', async () => {
    await clickText(page, 'Estoy en mi local')
    await page.waitForFunction(() => document.querySelector('input[aria-label="Latitud"]').value !== '', { timeout: 8000 })
    const [la, lo] = await page.evaluate(() => [document.querySelector('input[aria-label="Latitud"]').value, document.querySelector('input[aria-label="Longitud"]').value])
    assert(Math.abs(Number(la) - 19.4326) < 0.0001 && Math.abs(Number(lo) + 99.1332) < 0.0001, `punto inesperado: ${la}, ${lo}`)
    assert(await page.evaluate(() => !!([...document.querySelectorAll('a')].find((a) => a.textContent.includes('Ver este punto en el mapa')))), 'falta el enlace al mapa')
  })
  await step('guardar pide confirmación explícita (cancelar no guarda; aceptar sí) y no usa window.confirm', async () => {
    await clickText(page, 'Guardar ubicación')
    await waitText(page, '¿Este punto es tu local?')
    await clickText(page, 'Cancelar')
    await sleep(500)
    assert(psql(`select count(*) from loyalty_programs where id='${programId}' and notifications->'nearby'->'location' is not null`) === '0', 'guardó sin confirmar')
    await clickText(page, 'Guardar ubicación')
    await waitText(page, '¿Este punto es tu local?')
    await clickText(page, 'Sí, es mi local')
    await page.waitForSelector('[data-testid="nearby-saved"]', { timeout: 8000 })
    assert(psql(`select notifications->'nearby'->'location'->>'lat' from loyalty_programs where id='${programId}'`) === '19.4326', 'no quedó guardado el punto')
    assert(dialogs.length === 0, `se usó un diálogo del navegador: ${dialogs.join(' | ')}`)
    await shot(page, '02-ubicacion-guardada')
  })
  await step('sin permiso de ubicación del navegador: mensaje claro, sin romper la pantalla', async () => {
    await ctx.clearPermissionOverrides()
    await ctx.overridePermissions(ORIGIN, [])
    await clickText(page, 'Estoy en mi local')
    await page.waitForFunction(() => document.body.innerText.includes('no tiene permiso') || document.body.innerText.includes('No se pudo obtener'), { timeout: 10000 })
    await ctx.overridePermissions(ORIGIN, ['geolocation'])
  })
  await step('enciende el aviso con un texto propio: vista previa, límite de 60 y variables permitidas', async () => {
    await page.$eval('[data-testid="nearby-toggle"]', (e) => e.click())
    await page.waitForSelector('[data-testid="nearby-message"]', { timeout: 5000 })
    const placeholder = await page.$eval('[data-testid="nearby-message"]', (e) => e.placeholder)
    assert(/^Estás (cerca de .+|muy cerca)\. ¡Pasa por tu sello!$/.test(placeholder) && placeholder.length <= 60, `placeholder por omisión inesperado: ${placeholder}`)
    assert((await page.$$('[data-testid="nearby-preview"]')).length === 0, 'con el campo vacío no debe repetir el texto en una vista previa')
    assert((await page.$eval('[data-testid="nearby-message"]', (e) => e.maxLength)) === 60, 'el texto debe limitar a 60')
    await typeInto(page, '[data-testid="nearby-message"]', 'Hola {nombre}')
    await page.waitForSelector('[data-testid="nearby-message-problem"]', { timeout: 5000 })
    assert(await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Guardar').disabled), 'Guardar debe bloquearse con una variable no permitida')
    await typeInto(page, '[data-testid="nearby-message"]', 'Te faltan {faltan} para tu premio')
    const sectionText = await page.$eval('[data-testid="nearby-section"]', (e) => e.innerText)
    assert(!sectionText.includes('{nombre}'), 'no debe ofrecer el nombre del cliente')
    for (const gone of ['Puedes usar', 'No pongas el nombre', 'nosotros no recibimos', 'Tus clientes verán esto', 'Usa este botón']) assert(!sectionText.includes(gone), `sobra en el panel: «${gone}»`)
    assert(sectionText.includes('Aparece en la pantalla del celular de tu cliente'), 'falta la línea de ayuda')
    // {negocio} is allowed and filled in with the real store name(the overflow case with a long name is covered by the unit tests)
    await typeInto(page, '[data-testid="nearby-message"]', 'Te esperamos en {negocio}')
    await page.waitForFunction(() => /^Ejemplo: Te esperamos en .+/.test(document.querySelector('[data-testid="nearby-preview"]')?.parentElement?.textContent ?? ''), { timeout: 5000 })
    assert((await page.$$('[data-testid="nearby-message-problem"]')).length === 0, '{negocio} debe estar permitido')
    await typeInto(page, '[data-testid="nearby-message"]', 'Te faltan {faltan} para tu premio')
    await page.waitForFunction(() => document.querySelector('[data-testid="nearby-preview"]')?.textContent.startsWith('Te faltan'), { timeout: 5000 })
    await shot(page, '03-encendido')
    await clickText(page, 'Guardar', { exact: true })
    await waitText(page, 'pt/visita')
    assert(psql(`select notifications->'nearby'->>'enabled' || '|' || (notifications->'nearby'->>'message') from loyalty_programs where id='${programId}'`) === 'true|Te faltan {faltan} para tu premio', 'no quedó guardado')
    assert(psql(`select notifications->'nearby'->'location'->>'lat' from loyalty_programs where id='${programId}'`) === '19.4326', 'guardar el programa borró el punto')
  })
  await step('al reabrir y recargar, lo guardado sigue ahí y no se queda en "Cargando..."', async () => {
    await openProgramForm()
    await page.waitForSelector('[data-testid="nearby-message"]', { timeout: 8000 })
    assert((await page.$eval('[data-testid="nearby-message"]', (e) => e.value)) === 'Te faltan {faltan} para tu premio', 'el texto no se conservó')
    assert(await page.$eval('[data-testid="nearby-toggle"]', (e) => e.checked), 'el interruptor no se conservó')
    assert(await page.$eval('[data-testid="nearby-current"]', (e) => e.textContent.includes('Punto guardado')), 'no muestra el punto guardado')
    await page.reload({ waitUntil: 'networkidle2' })
    await notStuck(page, 'Lealtad (recarga)')
  })
  await step('la página de registro del cliente muestra la línea de transparencia solo con la función encendida', async () => {
    const pub = await browser.newPage()
    await pub.goto(`${WEB}/t/${slug}/loyalty`, { waitUntil: 'networkidle2' })
    await pub.waitForSelector('[data-testid="nearby-privacy-note"]', { timeout: 8000 })
    assert((await pub.$eval('[data-testid="nearby-privacy-note"]', (e) => e.textContent)).includes('nosotros no recibimos ni guardamos tu ubicación'), 'texto incorrecto')
    await api('PUT', `/api/admin/loyalty/programs/${programId}`, { token: adminToken, body: { name: 'Sellos UI', rewardThreshold: 5, rewardDescription: 'Café gratis', welcomePoints: 1, notifications: { nearby: { enabled: false, message: 'Te faltan {faltan} para tu premio' } } } })
    await pub.reload({ waitUntil: 'networkidle2' })
    assert((await pub.$$('[data-testid="nearby-privacy-note"]')).length === 0, 'la línea no debe aparecer con la función apagada')
    await pub.close()
    await api('PUT', `/api/admin/loyalty/programs/${programId}`, { token: adminToken, body: { name: 'Sellos UI', rewardThreshold: 5, rewardDescription: 'Café gratis', welcomePoints: 1, notifications: { nearby: { enabled: true, message: 'Te faltan {faltan} para tu premio' } } } })
  })
  await step('un cajero no ve Programa y la API le responde 403', async () => {
    await logout(page)
    await login(page, cashierEmail)
    await page.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await notStuck(page, 'Lealtad (cajero)')
    const tabs = await page.evaluate(() => [...document.querySelectorAll('[role="tab"], button')].map((b) => b.textContent.trim()))
    assert(!tabs.includes('⚙ Programa') && !tabs.some((x) => x.endsWith('Programa')), `el cajero ve la pestaña Programa: ${tabs.join(',')}`)
    const cashierToken = (await api('POST', '/api/auth/login', { body: { email: cashierEmail, password: PASSWORD } })).body.accessToken
    assert((await api('PUT', '/api/admin/loyalty/location', { token: cashierToken, body: { lat: 19.4, lng: -99.1, confirmed: true } })).status === 403, 'el cajero pudo cambiar la ubicación')
    await logout(page)
  })

  console.log('\nCelular (390 px)')
  await step('en 390 px: el formulario cabe sin desplazarse de lado y los botones miden al menos 44 px', async () => {
    const m = await browser.newPage()
    await m.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
    await m.setGeolocation({ latitude: 19.4326, longitude: -99.1332, accuracy: 15 })
    activePage = m
    await login(m, adminEmail)
    await m.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await clickText(m, 'Programa'); await waitText(m, 'Editar'); await clickText(m, 'Editar')
    await m.waitForSelector('[data-testid="nearby-section"]')
    await m.$eval('[data-testid="nearby-section"]', (e) => e.scrollIntoView())
    await sleep(500)
    const ox = await overflowX(m)
    assert(ox <= 0, `la página se desborda ${ox}px hacia la derecha`)
    for (const label of ['Estoy en mi local', 'Guardar ubicación']) {
      const h = await height(m, label)
      assert(h >= 44, `el botón "${label}" mide ${h}px`)
    }
    const inputs = await m.$$eval('[data-testid="nearby-location"] input', (els) => els.map((e) => Math.round(e.getBoundingClientRect().height)))
    assert(inputs.every((h) => h >= 44), `campos de menos de 44 px: ${inputs}`)
    const small = await m.$$eval('[data-testid="nearby-section"] input, [data-testid="nearby-section"] textarea', (els) => els.filter((e) => parseFloat(getComputedStyle(e).fontSize) < 16 && e.type !== 'checkbox').length)
    assert(small === 0, 'campos con letra menor a 16 px (iOS hace zoom al enfocarlos)')
    await m.$eval('[data-testid="nearby-message"]', (e) => e.scrollIntoView())
    await shot(m, '04-celular-aviso')
    await clickText(m, 'Estoy en mi local')
    await m.waitForFunction(() => document.querySelector('input[aria-label="Latitud"]').value !== '', { timeout: 8000 })
    await clickText(m, 'Guardar ubicación')
    await waitText(m, '¿Este punto es tu local?')
    await shot(m, '05-celular-confirmar')
    assert((await overflowX(m)) <= 0, 'el diálogo desborda la pantalla')
    await clickText(m, 'Cancelar')
    await m.close()
  })
} catch (e) {
  results.push({ name: 'preparación', ok: false, error: String(e?.message ?? e) }); console.log('  ✗ preparación', e)
} finally {
  await browser?.close().catch(() => {})
  if (tenantId) {
    try {
      psql(`delete from tenants where id='${tenantId}'`)
      console.log(`\nLimpieza: tiendas restantes con ese id = ${psql(`select count(*) from tenants where id='${tenantId}'`)}; programas = ${psql(`select count(*) from loyalty_programs where tenant_id='${tenantId}'`)}`)
    } catch (e) { console.log('Limpieza falló:', e.message) }
  }
  proxy?.close()
}
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} casos pasaron. Capturas en ${SHOTS}`)
if (failed.length) { for (const f of failed) console.log(`FALLÓ: ${f.name}\n  ${f.error}`); process.exit(1) }
