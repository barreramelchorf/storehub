// Browser pass for the landing page and its demo (.kiro/specs/landing.md, section 11), against the local Docker Compose
// stack with the PRODUCTION images (docker compose -f docker-compose.yml -f docker-compose.prod-image.yml up --build -d,
// with the web service on its `production` target and NEXT_PUBLIC_API_URL = the proxy origin below).
//
//   npm i --prefix /tmp/pptr puppeteer-core            # once, outside the repo
//   node scripts/browser-landing.mjs
//
// The browser talks to ONE origin through a small proxy (/api/* -> API, the rest -> web), like the ingress. It creates its own
// store (slug e2e-landing-*, users @e2e-landing.invalid) to check the admin panel still works, and demo cards (names with a
// unique marker), and removes them at the end. Refuses to run against anything but localhost.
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
const SHOTS = process.env.SHOTS_DIR ?? '/tmp/landing-browser'
const MARK = `Nav${Date.now().toString(36)}`
const PASSWORD = 'E2e-Test-Pass1!'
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

async function api(method, path, { token, body, platform, slug } = {}) {
  const res = await fetch(API + path, { method, headers: { 'content-type': 'application/json', ...(slug ? { 'x-tenant-slug': slug } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(platform ? { 'x-platform-key': KEY } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const text = await res.text(); let json; try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, body: json }
}

// ─── Mini test harness ──────────────────────────────────────────────────────
const results = []
const pageErrors = []
const dialogs = []
let current = ''
async function test(name, fn) {
  current = name
  try { await fn(); results.push({ name, ok: true }); console.log(`  ok  ${name}`) }
  catch (e) { results.push({ name, ok: false, error: String(e?.message ?? e) }); console.log(`FAIL  ${name}\n      ${String(e?.message ?? e).split('\n')[0]}`) }
}
const check = (cond, msg) => { if (!cond) throw new Error(msg) }

async function newPage(browser, { mobile = false, ua, fresh = mobile } = {}) {
  // `fresh` = its own browser context (own localStorage), like a different phone.
  const p = fresh ? await (await browser.createBrowserContext()).newPage() : await browser.newPage()
  await p.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { width: 1280, height: 900 })
  if (ua) await p.setUserAgent(ua)
  p.on('pageerror', (e) => pageErrors.push(`${current}: ${String(e).slice(0, 200)}`))
  p.on('console', (m) => { if (tolerate50x && /status of 50[23]/.test(m.text())) return /* the API is stopped on purpose in that case */; if (m.type() === 'error' && !/favicon|Failed to load resource: the server responded with a status of (404|401|410|429|409)/.test(m.text())) pageErrors.push(`${current}: console.error ${m.text().slice(0, 200)}`) })
  p.on('dialog', async (d) => { dialogs.push(`${current}: ${d.type()} "${d.message()}"`); await d.dismiss() })
  return p
}
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36'

const text = (p) => p.evaluate(() => document.body.innerText)
async function waitText(p, re, timeout = 12000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) { if (re.test(await text(p))) return; await sleep(250) }
  throw new Error(`No apareció ${re} (texto actual: ${(await text(p)).replace(/\s+/g, ' ').slice(-300)})`)
}
async function clickButton(p, label) {
  const ok = await p.evaluate((l) => { const b = [...document.querySelectorAll('button,a')].find((e) => e.textContent.trim() === l); if (!b || b.disabled) return false; b.click(); return true }, label)
  check(ok, `Botón "${label}" no encontrado o desactivado`)
}
const isDisabled = (p, label) => p.evaluate((l) => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === l); return b ? b.disabled : null }, label)
async function createCard(p, name) {
  await p.type('#demo-name', name)
  await clickButton(p, 'Crear mi tarjeta de prueba')
  await waitText(p, /Tu tarjeta de prueba/)
}
const demoCards = () => psql(`select id from loyalty_cards where customer_name like '${MARK}%'`).split('\n').filter(Boolean)
const realCounts = () => psql(`select (select count(*) from loyalty_cards c where c.demo_expires_at is null), (select count(*) from loyalty_transactions t join loyalty_cards c on c.id = t.card_id where c.demo_expires_at is null), (select coalesce(sum(points),0) from loyalty_cards where demo_expires_at is null)`)

// ─── Run ────────────────────────────────────────────────────────────────────
const srv = await startProxy()
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
const slug = `e2e-landing-${Date.now().toString(36)}`
let tenantId = null
let apiStopped = false
let tolerate50x = false // 502/503 console lines are expected while the API is stopped on purpose (and a moment after)
try {
  const before = realCounts()

  // ── Desktop ───────────────────────────────────────────────────────────────
  const d = await newPage(browser)
  await test('escritorio: la raíz muestra la landing (título, descripción, Open Graph) y no el enlace "Platform Admin"', async () => {
    await d.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    const meta = await d.evaluate(() => ({ title: document.title, desc: document.querySelector('meta[name=description]')?.content, og: document.querySelector('meta[property="og:title"]')?.content, ogImg: document.querySelector('meta[property="og:image"]')?.content, locale: document.querySelector('meta[property="og:locale"]')?.content }))
    check(/StoreHub/.test(meta.title) && meta.desc?.length > 50 && meta.og && meta.ogImg?.endsWith('/landing/og.jpg') && meta.locale === 'es_MX', `metadatos: ${JSON.stringify(meta)}`)
    const body = await text(d)
    check(!/Platform Admin/i.test(body), 'sigue el texto "Platform Admin"')
    check(/Que tus clientes vuelvan a tu negocio/.test(body), 'falta el titular')
    const hrefs = await d.evaluate(() => [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')))
    check(!hrefs.some((h) => h?.includes('/platform')), 'hay un enlace al panel de plataforma')
    const primary = await d.evaluate(() => [...document.querySelectorAll('a,button')].filter((e) => e.textContent.trim() === 'Pruébala en tu celular').length)
    check(primary === 1, `debe haber un solo botón principal "Pruébala en tu celular" (hay ${primary})`)
    await d.screenshot({ path: `${SHOTS}/desktop-top.png` })
  })
  await test('el panel de plataforma sigue en /platform/login', async () => {
    const r = await d.goto(`${WEB}/platform/login`, { waitUntil: 'networkidle0' })
    check(r.status() === 200, `status ${r.status()}`)
  })
  await test('todas las imágenes de funciones cargan (WebP con tamaño) y "Próximamente" está marcado', async () => {
    await d.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await d.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 600) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 120)) } })
    await sleep(800)
    const imgs = await d.evaluate(() => [...document.querySelectorAll('img[src^="/landing/"]')].map((i) => ({ src: i.getAttribute('src'), ok: i.complete && i.naturalWidth > 0, w: i.getAttribute('width'), h: i.getAttribute('height') })))
    check(imgs.length >= 7, `pocas imágenes (${imgs.length})`) // hero + 2 wallet + scanner + campaigns + notices + cards
    check(imgs.every((i) => i.ok && i.w && i.h), `imágenes rotas o sin tamaño: ${JSON.stringify(imgs.filter((i) => !i.ok || !i.w))}`)
    check((await text(d)).match(/Próximamente/g).length >= 3, 'falta la etiqueta Próximamente')
  })
  await test('sin número de WhatsApp configurado no hay botón de WhatsApp', async () => {
    check(!(await text(d)).includes('WhatsApp') || process.env.EXPECT_WHATSAPP === '1', 'aparece WhatsApp sin configuración')
  })

  await test('escritorio: nombre vacío da un mensaje claro; con nombre se crea la tarjeta y se ve el QR', async () => {
    await d.goto(`${WEB}/#demo`, { waitUntil: 'networkidle0' })
    await waitText(d, /Crea tu tarjeta de prueba/)
    const form = await text(d)
    check(/nuestros sistemas/.test(form) && /vencida hasta que la quites/.test(form) && !/borra sola|se borra solo/.test(form), 'el aviso de privacidad del formulario no es el exacto')
    check(/vencida hasta que la quites/.test(form.slice(form.lastIndexOf('La tarjeta de prueba'))), 'el pie de página no dice lo de la tarjeta vencida')
    await clickButton(d, 'Crear mi tarjeta de prueba')
    await waitText(d, /Escribe tu nombre/)
    await createCard(d, `${MARK} Ana`)
    check(await d.evaluate(() => !!document.querySelector('img[alt*="QR"]')), 'no hay QR en escritorio')
    check(/de 5 sellos/.test(await text(d)) && /Caduca en (23|24) h/.test(await text(d)), 'faltan los sellos o la caducidad')
    const card = await text(d)
    check(/nuestros sistemas/.test(card) && /vencida hasta que la quites/.test(card) && !/borra sola/.test(card), 'el texto de privacidad de la tarjeta no es el exacto')
    await d.screenshot({ path: `${SHOTS}/desktop-card.png` })
  })
  await test('visitante que vuelve (recarga): ve su tarjeta actual', async () => {
    await d.reload({ waitUntil: 'networkidle0' })
    await waitText(d, /Tu tarjeta de prueba/)
  })

  await test('visita: suma un sello; una segunda muy rápida recibe el aviso de espera', async () => {
    await clickButton(d, 'Simular una visita')
    await waitText(d, /1 de 5 sellos/)
    await clickButton(d, 'Simular una visita')
    await waitText(d, /Espera unos segundos/)
  })
  await test('cinco visitas el mismo día llegan a la meta y habilitan "Canjear premio"', async () => {
    for (let n = 2; n <= 5; n++) { await sleep(3200); await clickButton(d, 'Simular una visita'); await waitText(d, new RegExp(`${n} de 5 sellos`)) }
    await waitText(d, /Completaste tus sellos/)
    check((await isDisabled(d, 'Canjear premio')) === false, '"Canjear premio" sigue desactivado')
    await d.screenshot({ path: `${SHOTS}/desktop-prize.png` })
  })
  await test('canjear: llega la confirmación y los sellos vuelven a 0; el botón se desactiva', async () => {
    await clickButton(d, 'Canjear premio')
    await waitText(d, /Premio canjeado/)
    await waitText(d, /0 de 5 sellos/)
    check((await isDisabled(d, 'Canjear premio')) === true, '"Canjear premio" debe quedar desactivado')
  })
  await test('límite por tarjeta: al llegar al tope de visitas el botón avisa y se detiene', async () => {
    const [id] = demoCards()
    const sys = psql(`select u.id from users u join tenants t on t.id = u.tenant_id where u.email like 'demo-system@%' limit 1`)
    const tn = psql(`select tenant_id from loyalty_cards where id = '${id}'`)
    for (let i = 0; i < 12; i++) psql(`insert into loyalty_transactions (tenant_id, card_id, type, points, balance_after, performed_by, created_at) values ('${tn}', '${id}', 'earn', 1, 0, '${sys}', now() - interval '2 hours')`)
    await d.reload({ waitUntil: 'networkidle0' })
    await waitText(d, /Ya probaste todas las visitas/)
    check((await isDisabled(d, 'Simular una visita')) === true, 'el botón debe estar desactivado')
  })
  await test('caducidad: con la tarjeta vencida la página lo dice y ofrece crear otra', async () => {
    const [id] = demoCards()
    psql(`update loyalty_cards set demo_expires_at = now() at time zone 'UTC' - interval '1 minute' where id = '${id}'`)
    await waitText(d, /caducó/, 15000)
    await waitText(d, /Crea tu tarjeta de prueba/)
    await d.screenshot({ path: `${SHOTS}/desktop-expired.png` })
    const stored = await d.evaluate(() => localStorage.getItem('storehub-landing-demo'))
    check(!stored, 'la tarjeta vencida debe borrarse del navegador')
  })
  await test('con la tarjeta vencida, al recargar se ofrece crear otra', async () => {
    await createCard(d, `${MARK} Beto`)
    const [, id2] = demoCards().length > 1 ? demoCards() : [null, demoCards()[0]]
    psql(`update loyalty_cards set demo_expires_at = now() at time zone 'UTC' - interval '1 minute' where customer_name = '${MARK} Beto'`)
    await d.reload({ waitUntil: 'networkidle0' })
    await waitText(d, /caducó/)
    await waitText(d, /Crea tu tarjeta de prueba/)
  })

  // ── Pasar de la computadora al celular (QR) ───────────────────────────────
  let handoffHash = null
  await test('el QR de escritorio lleva a la misma tarjeta en el celular', async () => {
    await createCard(d, `${MARK} Carla`)
    const s = JSON.parse(await d.evaluate(() => localStorage.getItem('storehub-landing-demo')))
    handoffHash = `#demo=${s.cardId}.${s.token}`
    const m = await newPage(browser, { mobile: true, ua: ANDROID })
    await m.goto(`${WEB}/${handoffHash}`, { waitUntil: 'networkidle0' })
    await waitText(m, /Tu tarjeta de prueba/)
    const url = await m.evaluate(() => location.href)
    check(!url.includes('token') && !/#demo=[0-9a-f-]{36}\./.test(url), 'el token debe salir de la dirección')
    await m.close()
  })

  // ── iPhone ────────────────────────────────────────────────────────────────
  await test('iPhone sin la tarjeta instalada: la página lo dice y no deja simular la visita', async () => {
    const p = await newPage(browser, { mobile: true, ua: IPHONE })
    await p.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await createCard(p, `${MARK} Ivan`)
    await waitText(p, /Aún no vemos la tarjeta en tu iPhone/)
    check((await isDisabled(p, 'Simular una visita')) === true, 'el botón debe estar desactivado')
    await p.screenshot({ path: `${SHOTS}/iphone-not-installed.png` })

    // The phone adds the pass: iOS registers the device with our web service. The page notices within a few seconds.
    const id = JSON.parse(await p.evaluate(() => localStorage.getItem('storehub-landing-demo'))).cardId
    psql(`insert into apple_pass_registrations (card_id, device_library_id, push_token) values ('${id}', 'nav-${MARK}', 'fake-token')`)
    await waitText(p, /Tarjeta agregada a tu celular/)
    check((await isDisabled(p, 'Simular una visita')) === false, 'con la tarjeta instalada el botón debe activarse')
    await clickButton(p, 'Simular una visita')
    await waitText(p, /1 de 5 sellos/)

    // The visitor deletes the card from Wallet: iOS unregisters the device.
    psql(`delete from apple_pass_registrations where card_id = '${id}'`)
    await waitText(p, /quitaste la tarjeta/, 40000)
    check((await isDisabled(p, 'Simular una visita')) === true, 'tras borrarla el botón debe desactivarse')
    await p.close()
  })

  // ── Android ───────────────────────────────────────────────────────────────
  await test('Android: no se bloquea por el estado de instalación y explica el límite de 3 avisos con sonido', async () => {
    const p = await newPage(browser, { mobile: true, ua: ANDROID })
    await p.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await createCard(p, `${MARK} Luis`)
    check((await isDisabled(p, 'Simular una visita')) === false, 'en Android el botón no debe bloquearse')
    for (let n = 1; n <= 3; n++) { if (n > 1) await sleep(3200); await clickButton(p, 'Simular una visita'); await waitText(p, new RegExp(`${n} de 5 sellos`)) }
    await waitText(p, /avisa con sonido hasta 3 veces al día/)
    await p.screenshot({ path: `${SHOTS}/android-sound-note.png` })
    await p.close()
  })

  await test('celular (390 px): sin desplazamiento horizontal y sin controles fuera de pantalla', async () => {
    const p = await newPage(browser, { mobile: true, ua: ANDROID })
    await p.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    const over = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    check(over <= 0, `desbordamiento horizontal de ${over}px`)
    await createCard(p, `${MARK} Mo`)
    const over2 = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    check(over2 <= 0, `desbordamiento con la tarjeta: ${over2}px`)
    await p.screenshot({ path: `${SHOTS}/mobile-card.png`, fullPage: true })
    await p.close()
  })

  // ── Nada cambia en las tiendas reales ─────────────────────────────────────
  await test('tiendas reales intactas: mismas tarjetas, movimientos y puntos que antes de la demo', async () => {
    check(realCounts() === before, `antes ${before} / después ${realCounts()}`)
  })
  await test('el nombre de los visitantes no está en los logs de la API', async () => {
    const logs = execFileSync('docker', ['compose', 'logs', 'api', '--no-log-prefix', '--since', '30m'], { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 })
    check(!logs.includes(MARK), 'el nombre de la demo aparece en los logs')
    check(!/x-demo-token/i.test(logs), 'el token aparece en los logs')
  })

  // ── Tienda de dominio propio y /t/<slug> ──────────────────────────────────
  await test('la rama de dominio propio y /t/<slug> siguen mostrando la tienda (no la landing)', async () => {
    const p = await newPage(browser)
    await p.goto(`http://demo-cafe.localhost:${PROXY_PORT}/`, { waitUntil: 'networkidle0' })
    const t = await text(p)
    check(/Café Demo/.test(t) && !/Que tus clientes vuelvan/.test(t), 'el dominio propio no muestra la tienda')
    await p.goto(`${WEB}/t/demo-cafe`, { waitUntil: 'networkidle0' })
    check(/Café Demo/.test(await text(p)), '/t/demo-cafe no muestra la tienda')
    await p.close()
  })

  // ── El panel de una tienda sigue igual (sesión, recarga, permisos) ────────
  const created = await api('POST', '/api/platform/tenants', { platform: true, body: { name: 'E2E Landing', slug, adminEmail: `admin@${slug}.invalid`, adminPassword: PASSWORD } })
  tenantId = created.body.tenant.id
  await api('PUT', `/api/platform/tenants/${tenantId}`, { platform: true, body: { loyaltyEnabled: true } })
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const adminToken = (await api('POST', '/api/auth/login', { slug, body: { email: `admin@${slug}.invalid`, password: PASSWORD } })).body.accessToken
  const roles = await api('GET', '/api/admin/roles', { slug, token: adminToken })
  await api('POST', '/api/admin/users', { slug, token: adminToken, body: { email: `cajero@${slug}.invalid`, password: PASSWORD, roleId: roles.body.find((r) => r.name === 'cajero').id } })
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)

  async function login(p, email) {
    await p.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle0' })
    await p.waitForSelector('input'); await sleep(800)
    const ins = await p.$$('input'); await ins[0].type(email); await ins[1].type(PASSWORD)
    await (await p.$('button[type=submit]')).click()
    await p.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 15000 })
    await sleep(1500)
  }
  const sections = ['', '/pos', '/sales', '/inventory', '/campaigns', '/loyalty', '/analytics', '/approvals', '/documents', '/users', '/audit', '/settings', '/profile']
  const admin = await newPage(browser)
  await test('panel: el administrador entra, abre cada sección y al recargar ninguna se queda en "Cargando..."', async () => {
    await login(admin, `admin@${slug}.invalid`)
    const hrefs = await admin.evaluate(() => [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')).filter((h) => h?.includes('/admin')))
    for (const s of sections) {
      const href = `/t/${slug}/admin${s}`
      if (!hrefs.includes(href) && s !== '/profile') continue
      await admin.evaluate((h) => { [...document.querySelectorAll('a')].find((a) => a.getAttribute('href') === h)?.click() }, href)
      await sleep(1200)
      await admin.reload({ waitUntil: 'networkidle0' })
      await sleep(1200)
      const t = await text(admin)
      check(!/Cargando\.\.\./.test(t) && !/Iniciar sesión|Inicia sesión/.test(t), `la sección ${s || '/'} se queda cargando o pide iniciar sesión tras recargar`)
    }
  })
  await test('panel: cerrar sesión y entrar como cajero; solo ve lo que sus permisos permiten', async () => {
    await admin.evaluate(() => { [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Cerrar sesión'))?.click() })
    await sleep(2000)
    await login(admin, `cajero@${slug}.invalid`)
    const hrefs = await admin.evaluate(() => [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')).filter((h) => h?.includes('/admin')))
    check(hrefs.some((h) => h.endsWith('/pos')), 'el cajero debe ver el punto de venta')
    for (const forbidden of ['/users', '/settings', '/audit', '/analytics', '/approvals']) check(!hrefs.some((h) => h.endsWith(forbidden)), `el cajero ve ${forbidden}`)
    check(!/admin@e2e-landing/.test(await text(admin)), 'quedan datos del usuario anterior')
  })
  await admin.close()

  // ── Dominio propio: nunca la landing de StoreHub, ni con la API caída ─────
  await test('dominio propio con una tienda que no existe: 404, no la landing', async () => {
    const p = await newPage(browser)
    const r = await p.goto(`http://nada-existe.localhost:${PROXY_PORT}/`, { waitUntil: 'networkidle0' })
    const t = await text(p)
    check(r.status() === 404, `status ${r.status()} (se esperaba 404)`)
    check(!/StoreHub|Pruébala|WhatsApp|tarjeta de prueba/i.test(t), `la página muestra marca o demo de StoreHub: ${t.slice(0, 120)}`)
    await p.close()
  })
  await test('dominio propio con la API apagada: mensaje neutro, sin marca StoreHub, sin demo y sin WhatsApp', async () => {
    execFileSync('docker', ['compose', 'stop', 'api'], { stdio: 'ignore' })
    apiStopped = true; tolerate50x = true
    try {
      const p = await newPage(browser)
      await p.goto(`http://demo-cafe.localhost:${PROXY_PORT}/`, { waitUntil: 'load' })
      const t = await text(p)
      check(/No pudimos cargar la tienda/.test(t), `falta el mensaje neutro: ${t.slice(0, 160)}`)
      check(!/StoreHub|Pruébala|WhatsApp|tarjeta de prueba|Que tus clientes/i.test(t), `muestra la landing o su marca: ${t.slice(0, 160)}`)
      const html = await p.content()
      check(!/\/landing\/|id="demo"/.test(html), 'el HTML trae partes de la landing')
      await p.close()
      // The platform host still shows its landing (it does not need the API to render).
      const q = await newPage(browser)
      await q.goto(`${WEB}/`, { waitUntil: 'load' })
      check(/Que tus clientes vuelvan/.test(await text(q)), 'el host de la plataforma debe seguir mostrando la landing')
      await waitText(q, /La demo no está disponible por ahora/, 8000)
      await q.close()
    } finally {
      execFileSync('docker', ['compose', 'start', 'api'], { stdio: 'ignore' })
      apiStopped = false; setTimeout(() => { tolerate50x = false }, 4000)
      for (let i = 0; i < 60; i++) { try { if ((await fetch(`${API}/health`)).ok) break } catch {} await sleep(500) }
    }
  })
  await d.close()
} finally {
  if (apiStopped) { try { execFileSync('docker', ['compose', 'start', 'api'], { stdio: 'ignore' }) } catch {} }
  try { for (const id of demoCards()) { psql(`delete from audit_log where entity_type = 'loyalty_card' and entity_id = '${id}'`); psql(`delete from loyalty_cards where id = '${id}'`) } } catch {}
  try { if (tenantId) psql(`delete from sales where tenant_id = '${tenantId}'; delete from tenants where id = '${tenantId}'`) } catch {}
  await browser.close()
  srv.close()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} casos pasaron`)
console.log(`Errores de JavaScript: ${pageErrors.length}${pageErrors.length ? '\n  ' + pageErrors.join('\n  ') : ''}`)
console.log(`alert()/confirm()/prompt() nativos: ${dialogs.length}${dialogs.length ? '\n  ' + dialogs.join('\n  ') : ''}`)
console.log(`Capturas: ${SHOTS}`)
process.exit(failed.length || pageErrors.length || dialogs.length ? 1 : 0)
