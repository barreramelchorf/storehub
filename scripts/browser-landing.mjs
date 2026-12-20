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
// The demo card is PassPreview (same component and stamp rule as the panel and the real pass): read what it SHOWS.
// Rule (rewardProgress): progress toward the next prize + prizes waiting, so 5 of 5 shows "0 de 5" with 1 prize.
const cardShows = (p) => p.evaluate(() => {
  const c = document.querySelector('[data-testid="demo-card"]')
  return { counter: c?.querySelector('[data-testid="pass-counter"]')?.textContent ?? null, prizes: c?.querySelector('[data-testid="pass-prizes"]')?.textContent ?? null }
})
async function waitCard(p, counter, prizes) {
  const until = Date.now() + 15000
  let seen
  for (;;) {
    seen = await cardShows(p)
    if (seen.counter === counter && (prizes === undefined || seen.prizes === String(prizes))) return
    if (Date.now() > until) throw new Error(`la tarjeta muestra ${JSON.stringify(seen)}, se esperaba ${counter} y premios ${prizes}`)
    await sleep(200)
  }
}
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
const cardIdOf = async (p) => JSON.parse(await p.evaluate(() => localStorage.getItem('storehub-landing-demo'))).cardId
/** A phone with the card: iOS registers the device with our web service when the pass is added (Compose has no Wallet). */
const installCard = (id) => psql(`insert into apple_pass_registrations (card_id, device_library_id, push_token) values ('${id}', 'nav-${MARK}-${Math.random().toString(36).slice(2)}', 'fake-token')`)
const SIX = ['Simular una visita', '🎁 Ganar mi premio', 'Canjear premio', 'Mandar una oferta', 'Mandar aviso de cumpleaños', 'Mandar aviso de "Te extrañamos"']
const dbOne = (q) => psql(q)
const waitDb = async (q, ok, ms = 6000) => { const t0 = Date.now(); for (;;) { const v = psql(q); if (ok(v) || Date.now() - t0 > ms) return v; await sleep(200) } }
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
  await test('todas las imágenes de funciones cargan (WebP con tamaño) y están los 5 tipos de tarjeta', async () => {
    await d.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await d.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 600) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 120)) } })
    await sleep(800)
    const imgs = await d.evaluate(() => [...document.querySelectorAll('img[src^="/landing/"]')].map((i) => ({ src: i.getAttribute('src'), ok: i.complete && i.naturalWidth > 0, w: i.getAttribute('width'), h: i.getAttribute('height') })))
    check(imgs.length >= 4, `pocas imágenes (${imgs.length})`) // scanner + campaigns + notices + cards (the wallet cards are drawn live)
    const live = await d.evaluate(() => document.querySelectorAll('[data-testid="pass-counter"]').length)
    check(live >= 8, `faltan las tarjetas dibujadas con PassPreview (${live}): encabezado + Apple + Android + 5 tipos`)
    check(await d.evaluate(() => !document.querySelector('img[src*="wallet-apple"], img[src*="wallet-google"]')), 'quedan capturas de tarjetas')
    check(imgs.every((i) => i.ok && i.w && i.h), `imágenes rotas o sin tamaño: ${JSON.stringify(imgs.filter((i) => !i.ok || !i.w))}`)
    // The card types are available (not "coming soon"): one card per type, drawn with PassPreview, with its use cases.
    check(!/Próximamente/.test(await text(d)), 'no debe haber "Próximamente": los tipos de tarjeta ya están disponibles')
    const types = await d.evaluate(() => [...document.querySelectorAll('[data-testid="card-types"] [role="tab"]')].map((h) => h.textContent))
    check(JSON.stringify(types) === JSON.stringify(['Sellos', 'Cupón', 'Cashback', 'Regalo', 'Descuento']), `tipos de tarjeta: ${JSON.stringify(types)}`)
    // Tabs: a click and the arrow keys change the panel and the phone in front.
    const panel = () => d.evaluate(() => document.querySelector('[data-testid="tipo-panel"] h3')?.textContent)
    const front = () => d.evaluate(() => document.querySelector('[data-testid="card-types"] [data-active="true"] [data-testid="pass-counter"]')?.textContent)
    check((await panel()) === 'Tarjeta de sellos' && (await front()) === '3 de 5', `inicio: ${await panel()} / ${await front()}`)
    await d.click('#tipo-tab-gift'); await sleep(700)
    check((await panel()) === 'Tarjeta de regalo' && (await front()) === '$500.00', `regalo: ${await panel()} / ${await front()}`)
    await d.keyboard.press('ArrowRight'); await sleep(700)
    check((await panel()) === 'Tarjeta de descuento' && await d.evaluate(() => document.activeElement?.id) === 'tipo-tab-discount', 'la flecha derecha debe pasar a Descuento con el foco')
    await d.keyboard.press('Home'); await sleep(700)
    check((await panel()) === 'Tarjeta de sellos', 'Inicio debe volver a Sellos')
    check(await d.evaluate(() => document.querySelectorAll('[data-testid="card-types"] [data-testid="pass-counter"]').length) === 5, 'cada tipo debe mostrar su tarjeta')
  })
  await test('"Cerca de tu local": pestaña, iPhone con pantalla bloqueada y texto del sistema; sin "notificación" ni rastreo; cabe en 360 px', async () => {
    await d.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    const tabs = await d.evaluate(() => [...document.querySelectorAll('[data-testid="features"] [role="tab"]')].map((h) => h.textContent))
    check(JSON.stringify(tabs) === JSON.stringify(['Tu tarjeta', 'Escáner', 'Ofertas', 'Avisos automáticos', 'Cerca de tu local', 'Alcance']), `pestañas: ${JSON.stringify(tabs)}`)
    await d.evaluate(() => document.querySelector('#funcion-tab-nearby').scrollIntoView({ block: 'center' }))
    await d.click('#funcion-tab-nearby'); await sleep(800)
    const info = await d.evaluate(() => ({
      heading: document.querySelector('[data-testid="funcion-panel"] h3')?.textContent,
      panel: document.querySelector('[data-testid="funcion-panel"]')?.textContent ?? '',
      sugg: document.querySelector('[data-active="true"] [data-testid="nearby-text"]')?.textContent ?? '',
      card: document.querySelector('[data-active="true"] [data-testid="nearby-suggestion"] [data-testid="pass-counter"]')?.textContent,
    }))
    check(info.heading === 'Te recuerda que pases cuando está cerca', `título: ${info.heading}`)
    // Sample card is 3 of 5, with the business name: the shared defaultNearbyText says this (the unit test pins it to the function itself).
    check(/^Estás cerca de .+\. ¡Pasa por tu sello!$/.test(info.sugg), `texto de la sugerencia: ${info.sugg}`)
    check(info.card === '3 de 5', `tarjeta de ejemplo: ${info.card}`)
    check(!/notificaci|rastre|ubicación del cliente|sabrás/i.test(info.panel + info.sugg), 'texto con palabras que no debe llevar')
    await d.screenshot({ path: `${SHOTS}/desktop-nearby.png` })
    const m = await newPage(browser, { mobile: true, ua: IPHONE })
    await m.setViewport({ width: 360, height: 780, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
    await m.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await m.evaluate(() => document.querySelector('#funcion-tab-nearby').click())
    await sleep(800)
    await m.evaluate(() => document.querySelector('[data-active="true"] [data-testid="nearby-suggestion"]').scrollIntoView({ block: 'center' }))
    const box = await m.evaluate(() => {
      const r = document.querySelector('[data-active="true"] [data-testid="nearby-suggestion"]').getBoundingClientRect()
      return { l: r.left, r: r.right, sw: document.documentElement.scrollWidth, iw: window.innerWidth }
    })
    check(box.l >= 0 && box.r <= box.iw && box.sw <= box.iw, `se sale de la pantalla a 360 px: ${JSON.stringify(box)}`)
    await m.screenshot({ path: `${SHOTS}/mobile360-nearby.png` })
    await m.close()
  })
  // ── Automatic advance of the tabs (ShowcaseTabs: "Lo que puedes hacer hoy" and "Tipos de tarjeta") ──
  const activeTab = (p, section = 'features') => p.evaluate((s) => document.querySelector(`[data-testid="${s}"] [role="tab"][aria-selected="true"]`)?.id ?? null, section)
  const waitTabChange = async (p, from, section = 'features', ms = 12000) => {
    const t0 = Date.now()
    for (;;) { const now = await activeTab(p, section); if (now !== from) return now; if (Date.now() - t0 > ms) throw new Error(`la pestaña no avanzó sola en ${ms} ms (sigue ${from})`); await sleep(200) }
  }
  const centerSection = (p, section = 'features') => p.evaluate((s) => document.querySelector(`[data-testid="${s}"]`).scrollIntoView({ block: 'center' }), section)
  const progressOf = (p) => p.evaluate(() => { const e = document.querySelector('[data-testid="features"] [data-testid="tab-progress"]'); return e ? { t: getComputedStyle(e).transform, state: getComputedStyle(e).animationPlayState } : null })
  await test('pestañas: avanzan solas cuando la sección está a la vista (con barra de avance, sin robar el foco ni mover la página) y vuelven al inicio', async () => {
    const p = await newPage(browser, { fresh: true })
    await p.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await centerSection(p); await sleep(400)
    const y0 = await p.evaluate(() => scrollY)
    const first = await activeTab(p)
    check(first === 'funcion-tab-wallet', `pestaña inicial: ${first}`)
    const bar = await progressOf(p)
    check(bar && bar.state === 'running', `la barra de avance no corre: ${JSON.stringify(bar)}`)
    await sleep(3000)
    await p.screenshot({ path: `${SHOTS}/desktop-autoplay-half.png` })
    const second = await waitTabChange(p, first)
    check(second === 'funcion-tab-scanner', `debe pasar a Escáner, pasó a ${second}`)
    const after = await p.evaluate(() => ({ y: scrollY, focus: document.activeElement?.tagName, live: document.querySelector('[data-testid="funcion-panel"]').getAttribute('aria-live'), heading: document.querySelector('[data-testid="funcion-panel"] h3')?.textContent, front: document.querySelector('[data-testid="features-gallery"] [data-active="true"] img')?.getAttribute('src') }))
    check(Math.abs(after.y - y0) < 2, `la página se movió ${after.y - y0} px`)
    check(after.focus === 'BODY', `el avance robó el foco: ${after.focus}`)
    check(after.live === 'off', `aria-live durante el avance automático: ${after.live}`)
    check(after.heading === 'Sellas con tu celular' && /scanner/.test(after.front ?? ''), `el contenido no sigue a la pestaña: ${JSON.stringify(after)}`)
    // Tipos de tarjeta also moves by itself, and after the last tab it goes back to the first.
    const q = await newPage(browser, { fresh: true })
    await q.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await centerSection(q, 'card-types'); await sleep(400)
    check(await activeTab(q, 'card-types') === 'tipo-tab-stamps', 'tipos: inicio')
    const next = await waitTabChange(q, 'tipo-tab-stamps', 'card-types')
    check(next === 'tipo-tab-coupon', `tipos: pasó a ${next}`)
    const front = await q.evaluate(() => document.querySelector('[data-testid="card-types"] [data-active="true"] [data-testid="pass-counter"]')?.textContent)
    check(front !== '3 de 5', `tipos: la tarjeta de enfrente no cambió (${front})`)
    await q.close(); await p.close()
  })
  await test('pestañas: no avanzan si la sección no está a la vista', async () => {
    const p = await newPage(browser, { fresh: true })
    await p.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await p.evaluate(() => scrollTo(0, 0))
    await sleep(7500)
    check(await activeTab(p) === 'funcion-tab-wallet' && await activeTab(p, 'card-types') === 'tipo-tab-stamps', 'avanzó con la sección fuera de la vista')
    // Leaving the view pauses it halfway: it does not run away while out of sight.
    await centerSection(p); await sleep(2500)
    await p.evaluate(() => scrollTo(0, 0)); await sleep(500)
    const frozen = await progressOf(p)
    check(frozen?.state === 'paused', `la barra debe quedar en pausa fuera de la vista: ${JSON.stringify(frozen)}`)
    await sleep(7000)
    check(await activeTab(p) === 'funcion-tab-wallet', 'avanzó estando fuera de la vista')
    await p.close()
  })
  await test('pestañas: se pausan con el cursor encima y con el foco del teclado dentro, y siguen después', async () => {
    const p = await newPage(browser, { fresh: true })
    await p.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await centerSection(p); await sleep(400)
    const box = await p.evaluate(() => { const r = document.querySelector('[data-testid="funcion-panel"]').getBoundingClientRect(); return { x: r.left + 40, y: r.top + 40 } })
    await p.mouse.move(box.x, box.y); await sleep(500)
    check((await progressOf(p))?.state === 'paused', 'la barra no se pausó con el cursor encima')
    await sleep(7500)
    check(await activeTab(p) === 'funcion-tab-wallet', 'avanzó con el cursor encima')
    await p.mouse.move(5, 5) // out of the section
    await waitTabChange(p, 'funcion-tab-wallet') // resumes by itself (the progress it had is kept)
    // Keyboard focus inside also pauses.
    const cur = await activeTab(p)
    await p.evaluate((id) => document.getElementById(id).focus(), cur)
    await sleep(500)
    check((await progressOf(p))?.state === 'paused', 'la barra no se pausó con el foco dentro')
    await sleep(7500)
    check(await activeTab(p) === cur, 'avanzó con el foco del teclado dentro')
    await p.evaluate(() => document.activeElement.blur())
    await waitTabChange(p, cur) // blur lets it go on
    await p.close()
  })
  await test('pestañas: al elegir una (clic o teclado) el avance automático se detiene y el cambio se anuncia', async () => {
    const p = await newPage(browser, { fresh: true })
    await p.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await centerSection(p); await sleep(400)
    await p.click('#funcion-tab-notices'); await sleep(300)
    await p.mouse.move(5, 5); await p.evaluate(() => document.activeElement.blur())
    check(await activeTab(p) === 'funcion-tab-notices', 'el clic no eligió la pestaña')
    check(await progressOf(p) === null, 'sigue la barra de avance después de elegir')
    check(await p.evaluate(() => document.querySelector('[data-testid="funcion-panel"]').getAttribute('aria-live')) === 'polite', 'el cambio elegido debe anunciarse (aria-live polite)')
    await sleep(9500)
    check(await activeTab(p) === 'funcion-tab-notices', 'avanzó solo después de elegir una pestaña')
    // The keyboard stops it too (arrow keys), and the other showcase is independent.
    const q = await newPage(browser, { fresh: true })
    await q.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await centerSection(q); await sleep(400)
    await q.focus('#funcion-tab-wallet'); await q.keyboard.press('ArrowRight'); await sleep(300)
    await q.mouse.move(5, 5); await q.evaluate(() => document.activeElement.blur())
    check(await activeTab(q) === 'funcion-tab-scanner', 'la flecha no cambió de pestaña')
    await sleep(9500)
    check(await activeTab(q) === 'funcion-tab-scanner', 'avanzó solo después de usar el teclado')
    await q.close(); await p.close()
  })
  await test('pestañas: con prefers-reduced-motion no avanzan solas ni dibujan la barra', async () => {
    const p = await newPage(browser, { fresh: true })
    await p.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
    await p.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await centerSection(p); await sleep(400)
    await sleep(8000)
    check(await activeTab(p) === 'funcion-tab-wallet', 'avanzó con movimiento reducido')
    check(await p.evaluate(() => document.querySelectorAll('[data-testid="tab-progress"]').length) === 0, 'hay barra de avance con movimiento reducido')
    await p.click('#funcion-tab-scanner'); await sleep(300)
    check(await activeTab(p) === 'funcion-tab-scanner', 'elegir pestaña debe seguir funcionando')
    await p.close()
  })
  await test('pestañas en celular: la tira sigue a la pestaña activa sin mover la página, un toque pausa, y nada se sale a 360 px', async () => {
    const m = await newPage(browser, { mobile: true, ua: IPHONE })
    await m.setViewport({ width: 360, height: 780, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
    await m.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await m.evaluate(() => document.querySelector('[data-testid="features"] [role="tablist"]').scrollIntoView({ block: 'start' }))
    await sleep(500)
    const y0 = await m.evaluate(() => scrollY)
    // A phone tab is only reachable after several advances: wait for the fourth one (index 3) or later.
    const t0 = Date.now()
    while (!['funcion-tab-notices', 'funcion-tab-nearby', 'funcion-tab-reach'].includes(await activeTab(m))) { if (Date.now() - t0 > 40000) throw new Error('no llegó a la cuarta pestaña'); await sleep(500) }
    await sleep(800) // the strip scrolls smoothly
    const geo = await m.evaluate(() => {
      const l = document.querySelector('[data-testid="features"] [role="tablist"]').getBoundingClientRect()
      const b = document.querySelector('[data-testid="features"] [role="tab"][aria-selected="true"]').getBoundingClientRect()
      return { l: l.left, r: l.right, bl: b.left, br: b.right, sw: document.documentElement.scrollWidth, iw: innerWidth, y: scrollY }
    })
    check(geo.bl >= geo.l - 1 && geo.br <= geo.r + 1, `la pestaña activa no está a la vista en la tira: ${JSON.stringify(geo)}`)
    check(geo.sw <= geo.iw, `se sale de la pantalla a 360 px: ${JSON.stringify(geo)}`)
    check(Math.abs(geo.y - y0) < 2, `el avance movió la página ${geo.y - y0} px`)
    // A touch on the section pauses it and does not resume by itself.
    const cur = await activeTab(m)
    const pt = await m.evaluate(() => { const r = document.querySelector('[data-testid="funcion-panel"] p').getBoundingClientRect(); return { x: r.left + 20, y: r.top + 10 } })
    await m.touchscreen.tap(pt.x, pt.y); await sleep(500)
    check((await progressOf(m))?.state === 'paused', 'la barra no se pausó con el toque')
    await sleep(7500)
    check(await activeTab(m) === cur, 'avanzó después de tocar la sección')
    await m.close()
    const m2 = await newPage(browser, { mobile: true, ua: IPHONE })
    await m2.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await m2.evaluate(() => { const r = document.querySelector('[data-testid="features"] [role="tablist"]').getBoundingClientRect(); scrollBy(0, r.top - 120) }) // below the sticky header
    await sleep(3500)
    await m2.screenshot({ path: `${SHOTS}/mobile390-autoplay-half.png` })
    await m2.close()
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
    check((await cardShows(d)).counter === '0 de 5' && /Caduca en (23|24) h/.test(await text(d)), 'faltan los sellos o la caducidad')
    const card = await text(d)
    check(/nuestros sistemas/.test(card) && /vencida hasta que la quites/.test(card) && !/borra sola/.test(card), 'el texto de privacidad de la tarjeta no es el exacto')
    await d.screenshot({ path: `${SHOTS}/desktop-card.png` })
  })
  await test('visitante que vuelve (recarga): ve su tarjeta actual', async () => {
    await d.reload({ waitUntil: 'networkidle0' })
    await waitText(d, /Tu tarjeta de prueba/)
  })

  let anaId = ''
  await test('sin instalar: los seis botones están a la vista, apagados y con "Agrega la tarjeta a tu celular primero."', async () => {
    anaId = await cardIdOf(d)
    const state = await d.evaluate((labels) => labels.map((l) => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === l); return b ? { l, disabled: b.disabled, h: Math.round(b.getBoundingClientRect().height) } : { l, missing: true } }), SIX)
    check(state.every((x) => !x.missing), `faltan botones: ${JSON.stringify(state.filter((x) => x.missing))}`)
    check(state.every((x) => x.disabled), `deben estar apagados: ${JSON.stringify(state.filter((x) => !x.disabled))}`)
    check(state.every((x) => x.h >= 40), `botones de menos de 40 px: ${JSON.stringify(state.filter((x) => x.h < 40))}`)
    const t = await text(d)
    check((t.match(/Agrega la tarjeta a tu celular primero\./g) ?? []).length === 6, 'cada botón debe decir por qué está apagado')
    const titles = ['Suma una visita', 'Gana tu premio', 'Canjéalo', 'Recibe una oferta', 'Tu cumpleaños', 'Te extrañamos']
    const idx = titles.map((x) => t.indexOf(x))
    check(idx.every((i, k) => i >= 0 && (k === 0 || i > idx[k - 1])), `el orden de los pasos no es el pedido: ${idx}`)
    check(/Tú escribes la oferta y la mandas a todos tus clientes desde tu panel/.test(t) && /En tu negocio llega solo, el día de su cumpleaños, a la hora que elijas/.test(t) && /Llega solo cuando un cliente lleva 30 días sin venir/.test(t), 'faltan las líneas de cómo funciona en un negocio real')
    const demoText = await d.evaluate(() => document.querySelector('#demo')?.innerText ?? '')
    check(!/punto de venta|\bPOS\b|\bcobr|\bcaja\b|\bventa/i.test(demoText), 'la demo menciona el punto de venta')
    check(!/con sonido/.test(t), 'en escritorio no debe verse la línea de sonido (es solo de Android)')
    await d.screenshot({ path: `${SHOTS}/desktop-not-installed.png` })
  })
  await test('al agregar la tarjeta (el celular se registra) los botones se encienden menos canjear (aún no hay premio)', async () => {
    installCard(anaId)
    await waitText(d, /Tarjeta agregada a tu celular/)
    for (const l of SIX) check((await isDisabled(d, l)) === (l === 'Canjear premio'), `estado inesperado de "${l}"`)
    await waitText(d, /Gana tu premio primero/)
  })

  await test('visita: suma un sello; una segunda muy rápida recibe el aviso de espera', async () => {
    await clickButton(d, 'Simular una visita')
    await waitCard(d, '1 de 5', 0)
    await clickButton(d, 'Simular una visita')
    await waitText(d, /Espera unos segundos/)
  })
  await test('cinco visitas el mismo día llegan a la meta y habilitan "Canjear premio"', async () => {
    for (let n = 2; n <= 5; n++) { await sleep(3200); await clickButton(d, 'Simular una visita'); await waitCard(d, n === 5 ? '0 de 5' : `${n} de 5`, n === 5 ? 1 : 0) }
    await waitText(d, /Completaste tus sellos/)
    check((await isDisabled(d, 'Canjear premio')) === false, '"Canjear premio" sigue desactivado')
    check((await isDisabled(d, 'Simular una visita')) === true, 'con un premio sin canjear la visita se apaga')
    await d.screenshot({ path: `${SHOTS}/desktop-prize.png` })
  })
  await test('canjear: llega la confirmación y los sellos vuelven a 0; el botón se desactiva', async () => {
    await clickButton(d, 'Canjear premio')
    await waitText(d, /Premio canjeado/)
    await waitCard(d, '0 de 5', 0)
    check((await isDisabled(d, 'Canjear premio')) === true, '"Canjear premio" debe quedar desactivado')
  })

  await test('"🎁 Ganar mi premio": llena hasta la meta, un solo aviso (el de premio), y otro toque llena otra ronda', async () => {
    const before = Number(dbOne(`select count(*) from audit_log where entity_id = '${anaId}' and event_type = 'demo_notice'`))
    await sleep(3200)
    await clickButton(d, '🎁 Ganar mi premio')
    await waitText(d, /Premio ganado/)
    await waitCard(d, '0 de 5', 1)
    check((await isDisabled(d, 'Canjear premio')) === false, '"Canjear premio" debe habilitarse')
    const kinds = dbOne(`select string_agg(payload->>'kind', ',' order by created_at) from (select * from audit_log where entity_id = '${anaId}' and event_type = 'demo_notice' order by created_at desc limit 1) x`)
    check(kinds === 'prize', `el último aviso debe ser el de premio (fue ${kinds})`)
    check(Number(dbOne(`select count(*) from audit_log where entity_id = '${anaId}' and event_type = 'demo_notice'`)) === before + 1, 'debe mandar UN solo aviso, no uno por sello')
    check(dbOne(`select last_notice from loyalty_cards where id = '${anaId}'`) === '¡Completaste tus sellos! Gana Café de cortesía: toca "Canjear premio" en la página.', 'la tarjeta debe mostrar el texto del aviso de premio del programa')
    await d.screenshot({ path: `${SHOTS}/desktop-win.png` })
    await sleep(3200)
    await clickButton(d, '🎁 Ganar mi premio')
    await waitCard(d, '0 de 5', 2)
    // 3 prizes in total is the limit (5 visits + 2 rounds = 15 stamps): "Ganar mi premio" turns off and says why.
    check((await isDisabled(d, '🎁 Ganar mi premio')) === true, 'con 15 sellos ganados debe apagarse')
    await waitText(d, /Ya ganaste los 3 premios/)
  })
  await test('canjear los dos premios: "Premios: 1", luego "Premios: 0" y "Canjear premio" se apaga con su razón', async () => {
    await clickButton(d, 'Canjear premio')
    await waitCard(d, '0 de 5', 1)
    await sleep(300)
    await clickButton(d, 'Canjear premio')
    await waitCard(d, '0 de 5', 0)
    await waitText(d, /Gana tu premio primero/)
    check((await isDisabled(d, 'Canjear premio')) === true, '"Canjear premio" debe apagarse sin premios')
  })
  await test('límite por tarjeta: al llegar al tope de sellos la visita se apaga y lo explica', async () => {
    await d.reload({ waitUntil: 'networkidle0' })
    await waitText(d, /Ya probaste todas las visitas/)
    check((await isDisabled(d, 'Simular una visita')) === true, 'el botón debe estar desactivado')
  })
  await test('caducidad: con la tarjeta vencida la página lo dice y ofrece crear otra', async () => {
    psql(`update loyalty_cards set demo_expires_at = now() at time zone 'UTC' - interval '1 minute' where id = '${anaId}'`)
    // An installed card is read every 30 s (slow polling); any tap shows it at once. Wait for the next read.
    await waitText(d, /caducó/, 45000)
    await waitText(d, /Crea tu tarjeta de prueba/)
    await d.screenshot({ path: `${SHOTS}/desktop-expired.png` })
    const stored = await d.evaluate(() => localStorage.getItem('storehub-landing-demo'))
    check(!stored, 'la tarjeta vencida debe borrarse del navegador')
  })

  // ── Avisos simulados (sin datos reales) ───────────────────────────────────
  let daniId = ''
  await test('avisos simulados: oferta, cumpleaños y "Te extrañamos" llegan a la tarjeta, una vez cada uno los dos últimos, sin datos reales', async () => {
    await createCard(d, `${MARK} Dani`)
    daniId = await cardIdOf(d)
    installCard(daniId)
    await waitText(d, /Tarjeta agregada a tu celular/)
    const before = dbOne(`select coalesce(last_scan_at::text,'-') || '|' || coalesce(birth_date::text,'-') || '|' || points from loyalty_cards where id = '${daniId}'`)
    await clickButton(d, 'Mandar una oferta')
    await waitText(d, /Oferta enviada/)
    const offer1 = await waitDb(`select coalesce(current_offer,'') from loyalty_cards where id = '${daniId}'`, (v) => v.length > 0)
    check(/2x1 en capuchinos/.test(offer1), `texto de la primera oferta inesperado: ${offer1}`)
    await sleep(3200)
    await clickButton(d, 'Mandar una oferta')
    const offer2 = await waitDb(`select coalesce(current_offer,'') from loyalty_cards where id = '${daniId}'`, (v) => v !== offer1)
    check(offer2 !== offer1 && !/[{}]/.test(offer2), 'la oferta debe rotar a otro texto, sin variables sueltas')
    await sleep(3200)
    await clickButton(d, 'Mandar aviso de cumpleaños')
    await waitText(d, /Aviso de cumpleaños enviado/)
    check((await isDisabled(d, 'Mandar aviso de cumpleaños')) === true, 'el aviso de cumpleaños debe quedar apagado')
    await waitText(d, /Ya lo probaste/)
    const bday = await waitDb(`select coalesce(last_notice,'') from loyalty_cards where id = '${daniId}'`, (v) => /cumplea/.test(v))
    check(/Feliz cumplea/.test(bday), `texto de cumpleaños inesperado: ${bday}`)
    await sleep(3200)
    await clickButton(d, 'Mandar aviso de "Te extrañamos"')
    await waitText(d, /Aviso de "Te extrañamos" enviado/)
    check((await isDisabled(d, 'Mandar aviso de "Te extrañamos"')) === true, '"Te extrañamos" debe quedar apagado')
    const miss = await waitDb(`select coalesce(last_notice,'') from loyalty_cards where id = '${daniId}'`, (v) => /extra/.test(v))
    check(/te extrañamos/.test(miss), `texto de última visita inesperado: ${miss}`)
    check((await text(d)).match(/Ya lo probaste/g).length === 2, 'los dos avisos de una vez deben decir "Ya lo probaste"')
    // Nothing real: no birthday saved, the last visit and the points are untouched, and nothing in the worker's table.
    check(dbOne(`select coalesce(last_scan_at::text,'-') || '|' || coalesce(birth_date::text,'-') || '|' || points from loyalty_cards where id = '${daniId}'`) === before, 'cambió la última visita, el cumpleaños o los puntos')
    check(dbOne(`select count(*) from loyalty_notice_log where card_id = '${daniId}'`) === '0', 'quedó una fila en loyalty_notice_log')
    await d.screenshot({ path: `${SHOTS}/desktop-notices.png` })
  })
  await test('con la tarjeta vencida, al recargar se ofrece crear otra', async () => {
    psql(`update loyalty_cards set demo_expires_at = now() at time zone 'UTC' - interval '1 minute' where id = '${daniId}'`)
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
  await test('iPhone sin la tarjeta instalada: la página lo dice y apaga los botones; sin la línea de sonido (es de Android)', async () => {
    const p = await newPage(browser, { mobile: true, ua: IPHONE })
    await p.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await createCard(p, `${MARK} Ivan`)
    await waitText(p, /Aún no vemos la tarjeta en tu iPhone/)
    for (const l of SIX) check((await isDisabled(p, l)) === true, `"${l}" debe estar apagado`)
    await p.screenshot({ path: `${SHOTS}/iphone-not-installed.png` })

    // The phone adds the pass: iOS registers the device with our web service. The page notices within a few seconds.
    const id = await cardIdOf(p)
    installCard(id)
    await waitText(p, /Tarjeta agregada a tu celular/)
    check((await isDisabled(p, 'Simular una visita')) === false, 'con la tarjeta instalada el botón debe activarse')
    await clickButton(p, 'Simular una visita')
    await waitCard(p, '1 de 5')
    await sleep(3200)
    await clickButton(p, 'Mandar una oferta')
    await waitText(p, /Oferta enviada/)
    check(!/con sonido/.test(await text(p)), 'iPhone no debe ver la línea de avisos con sonido')

    // The visitor deletes the card from Wallet: iOS unregisters the device.
    psql(`delete from apple_pass_registrations where card_id = '${id}'`)
    await waitText(p, /quitaste la tarjeta/, 40000)
    for (const l of SIX) check((await isDisabled(p, l)) === true, `tras borrarla "${l}" debe apagarse`)
    await p.close()
  })

  // ── Android ───────────────────────────────────────────────────────────────
  await test('Android: apagado hasta abrir el enlace de Google; luego "Te quedan N avisos con sonido hoy" y, al pasar el límite, se explica sin bloquear', async () => {
    const p = await newPage(browser, { mobile: true, ua: ANDROID })
    await p.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    await createCard(p, `${MARK} Luis`)
    const id = await cardIdOf(p)
    check((await isDisabled(p, 'Simular una visita')) === true, 'sin abrir el enlace de Google los botones deben estar apagados')
    await waitText(p, /Agrega la tarjeta a tu celular primero/)
    // The visitor opens "Agregar a Google Wallet": the server records it and the page stops saying "not installed".
    psql(`update loyalty_cards set google_link_opened_at = now() where id = '${id}'`)
    await waitText(p, /Esperando la confirmación de Google Wallet/, 20000)
    check((await isDisabled(p, 'Simular una visita')) === false, 'con el enlace abierto no se bloquea (Google confirma tarde)')
    await waitText(p, /Te quedan 3 avisos con sonido hoy/)
    await clickButton(p, 'Simular una visita'); await waitCard(p, '1 de 5')
    await waitText(p, /Te quedan 2 avisos con sonido hoy/)
    await sleep(3200); await clickButton(p, 'Mandar una oferta'); await waitText(p, /Oferta enviada/)
    await waitText(p, /Te quedan 1 aviso con sonido hoy/)
    await sleep(3200); await clickButton(p, 'Mandar aviso de cumpleaños'); await waitText(p, /Aviso de cumpleaños enviado/)
    await waitText(p, /Ya usaste los 3 avisos con sonido de hoy/)
    await p.screenshot({ path: `${SHOTS}/android-sound-limit.png` })
    // Past the limit nothing is blocked: the notice still goes to the card.
    check((await isDisabled(p, 'Mandar aviso de "Te extrañamos"')) === false, 'pasado el límite el botón no se bloquea')
    await sleep(3200); await clickButton(p, 'Mandar aviso de "Te extrañamos"'); await waitText(p, /Aviso de "Te extrañamos" enviado/)
    check(/Ya usaste los 3 avisos con sonido de hoy/.test(await text(p)), 'la explicación debe seguir')
    await p.close()
  })

  await test('celular (390 px): sin desplazamiento horizontal, botones de 40 px o más, y todos visibles', async () => {
    const p = await newPage(browser, { mobile: true, ua: ANDROID })
    await p.goto(`${WEB}/`, { waitUntil: 'networkidle0' })
    const over = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    check(over <= 0, `desbordamiento horizontal de ${over}px`)
    await createCard(p, `${MARK} Mo`)
    const over2 = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    check(over2 <= 0, `desbordamiento con la tarjeta: ${over2}px`)
    const boxes = await p.evaluate((labels) => labels.map((l) => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === l); const r = b?.getBoundingClientRect(); return { l, h: r ? Math.round(r.height) : 0, w: r ? Math.round(r.width) : 0, right: r ? Math.round(r.right) : 0 } }), SIX)
    check(boxes.every((x) => x.h >= 40 && x.w > 0 && x.right <= 390), `botones fuera de medida: ${JSON.stringify(boxes.filter((x) => x.h < 40 || x.right > 390))}`)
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
