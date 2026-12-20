// Browser pass for the Loyalty product gate (MO-1 / M-6), against the local Docker Compose stack with the PRODUCTION web image.
// Three stores made with the platform API: POS only (never contracted Loyalty), POS + Loyalty (the shape of a normal store) and the
// same POS + Loyalty store after the platform turns Loyalty off. For each one: the menu, a hand-typed /admin/loyalty URL, a reload of
// each section with the session open, and the cashier (only loyalty.scan).
//
//   npm i --prefix /tmp/pptr puppeteer-core qrcode            # once, outside the repo (qrcode: the fake camera)
//   docker build -f docker/web.Dockerfile --target production -t storehub-l03-web-prod . && docker run -d --name storehub-l03-web-prod \
//     --network storehub-l03_default -p 44527:3000 -e API_URL=http://api:3001 -e NEXT_PUBLIC_API_URL= storehub-l03-web-prod
//   WEB_UPSTREAM_PORT=44527 API_URL=http://localhost:44523 PROXY_PORT=44525 PG_CONTAINER=storehub-l03-postgres-1 node scripts/browser-loyalty-gate.mjs
// (The Compose `web` service is the dev server even with docker-compose.prod-image.yml; its React strict mode starts the camera
// twice and the fake camera stays black, so the QR steps need the production web image.)
//
// A fourth store HAD Loyalty (programs, a gift card with balance, a card with an earned prize) and the platform turned it off: it must
// open the section READ-ONLY (banner, no create/edit controls, block still there) and let the cashier charge the gift balance and give
// the earned prize through the UI, reading the QR with a fake camera. Screenshots (390 and 1280 px) go to SHOTS_DIR.
//
// Starts a small proxy (/api/* -> API, the rest -> web) so the browser talks to one origin, like the ingress. Creates stores
// e2e-gate-*.invalid and deletes them at the end. Refuses to run against anything but localhost. Exit code 1 on any failure.
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')
const QRCode = require('qrcode')

const PROXY_PORT = Number(process.env.PROXY_PORT ?? 44415)
const WEB = `http://localhost:${PROXY_PORT}`
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 44414)
const API = process.env.API_URL ?? 'http://localhost:44413'
const PG = process.env.PG_CONTAINER ?? 'storehub-l02-postgres-1'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
if (!['localhost', '127.0.0.1'].includes(new URL(API).hostname)) throw new Error('Only localhost')

const SHOTS = process.env.SHOTS_DIR ?? '/tmp/loyalty-readonly-shots'
mkdirSync(SHOTS, { recursive: true })
const PASSWORD = 'E2e-Gate-Pass1!'
const stamp = Date.now().toString(36)
const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const psql = (q) => execFileSync('docker', ['exec', PG, 'psql', '-U', 'storehub', '-At', '-c', q]).toString().trim()
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }
async function api(method, path, { slug, token, body, platform } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(slug ? { 'x-tenant-slug': slug } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(platform ? { 'x-platform-key': PLATFORM_KEY } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  try { return { status: res.status, body: text ? JSON.parse(text) : null } } catch { return { status: res.status, body: text } }
}
let activePage = null
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name}`) }
  catch (e) {
    results.push({ name, ok: false }); console.log(`  ✗ ${name}\n      ${String(e?.message ?? e).split('\n').slice(0, 3).join('\n      ')}`)
    if (activePage) {
      await activePage.screenshot({ path: `${SHOTS}/fail-${results.length}.png` }).catch(() => {})
      console.log(`      pantalla: ${(await text(activePage).catch(() => '')).replace(/\s+/g, ' ').slice(0, 300)}`)
    }
  }
}
const text = (p) => p.evaluate(() => document.body.innerText)
const pathOf = (p) => new URL(p.url()).pathname
async function typeInto(p, sel, value) {
  const el = (await p.$$(sel))[0]
  assert(el, `No existe ${sel}`)
  await el.click({ clickCount: 3 }); await el.type(value, { delay: 5 })
}
async function clickText(p, label, { last = false, any = false } = {}) {
  const ok = await p.evaluate((l, last, any) => {
    const els = [...document.querySelectorAll(any ? 'button,a,[role="button"],[role="tab"]' : 'button,a,[role="tab"]')].filter((e) => e.textContent.trim().includes(l) && !e.disabled && e.getClientRects().length > 0)
    const el = last ? els[els.length - 1] : els[0]
    if (!el) return false
    el.click(); return true
  }, label, last, any)
  assert(ok, `No se encontró "${label}"`)
}
async function login(p, slug, email) {
  await p.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
  await typeInto(p, 'input[type="text"]', email)
  await typeInto(p, 'input[type="password"]', PASSWORD)
  await clickText(p, 'Entrar')
  await p.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 15000 })
  await sleep(1200)
}
async function menu(p) { return p.evaluate(() => [...document.querySelectorAll('aside nav a')].map((a) => a.textContent.replace(/^[^\p{L}]+/u, '').trim())) }
async function waitPathNot(p, re, timeout = 10000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) { if (!re.test(pathOf(p))) return; await sleep(200) }
  throw new Error(`Se quedó en ${pathOf(p)}`)
}

// QR as a fake camera: a y4m video (grayscale frames of the QR with a quiet zone).
function writeQrVideo(textToEncode, file) {
  const qr = QRCode.create(textToEncode, { errorCorrectionLevel: 'M' })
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
  writeFileSync(file, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`), ...Array.from({ length: 30 }, () => frame)]))
}
const launchWithCamera = (video) => puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${video}`] })
async function waitText(p, wanted, timeout = 12000) {
  try { await p.waitForFunction((t) => document.body.innerText.includes(t), { timeout }, wanted) }
  catch { throw new Error(`No apareció "${wanted}". Texto visible: ${(await text(p)).replace(/\s+/g, ' ').slice(0, 300)}`) }
}
// A real (trusted) click: the camera video only plays after a user gesture on a phone-sized page.
async function realClick(p, label) {
  const h = await p.evaluateHandle((l) => [...document.querySelectorAll('button')].find((e) => e.textContent.includes(l) && !e.disabled && e.getClientRects().length > 0), label)
  const el = h.asElement()
  assert(el, `No se encontró "${label}"`)
  await el.click()
}
const shot = (p, name) => p.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false })
const BANNER = 'Lealtad está desactivada en esta tienda: solo puedes cobrar saldos y premios que tus clientes ya tienen.'

const tenants = []
async function makeStore(tag, products) {
  const slug = `e2e-gate-${tag}-${stamp}`
  const adminEmail = `admin@${slug}.invalid`, cashierEmail = `cajero@${slug}.invalid`
  const r = await api('POST', '/api/platform/tenants', { platform: true, body: { name: `Gate ${tag}`, slug, adminEmail, adminPassword: PASSWORD, products } })
  assert(r.status === 201, `crear ${tag}: ${r.status}`)
  tenants.push(r.body.tenant.id)
  // New store admins must change their password first (server-enforced since SE-3): clear it before using the admin.
  psql(`update users set must_change_password = false where tenant_id = '${r.body.tenant.id}'`)
  const l = await api('POST', '/api/auth/login', { slug, body: { email: adminEmail, password: PASSWORD } })
  const roles = await api('GET', '/api/admin/roles', { slug, token: l.body.accessToken })
  const cashierRole = roles.body.find((x) => x.name === 'cajero')
  assert((await api('POST', '/api/admin/users', { slug, token: l.body.accessToken, body: { email: cashierEmail, password: PASSWORD, roleId: cashierRole.id } })).status === 201, 'crear cajero')
  psql(`update users set must_change_password = false where tenant_id = '${r.body.tenant.id}'`)
  return { slug, adminEmail, cashierEmail, id: r.body.tenant.id }
}

const srv = await new Promise((resolve) => {
  const apiPort = Number(new URL(API).port)
  const s = http.createServer((req, resp) => {
    const up = http.request({ host: '127.0.0.1', port: req.url.startsWith('/api/') ? apiPort : WEB_UPSTREAM, method: req.method, path: req.url, headers: req.headers }, (r) => { resp.writeHead(r.statusCode, r.headers); r.pipe(resp) })
    up.on('error', () => { resp.statusCode = 502; resp.end() })
    req.pipe(up)
  })
  s.listen(PROXY_PORT, '127.0.0.1', () => resolve(s))
})
let browser
try {
  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
  const fresh = async () => { const p = await (await browser.createBrowserContext()).newPage(); await p.setViewport({ width: 1280, height: 900 }); return p }
  const loyaltyRefusals = (p) => { const hits = []; p.on('response', (r) => { if (r.url().includes('/api/admin/loyalty') && r.status() === 403) hits.push(r.url()) }); return hits }

  const posOnly = await makeStore('pos', ['pos'])
  const both = await makeStore('both', ['pos', 'loyalty'])

  console.log('\nTienda de solo POS (nunca contrató Lealtad)')
  const a = await fresh()
  await step('el menú no trae Lealtad', async () => {
    await login(a, posOnly.slug, posOnly.adminEmail)
    const m = await menu(a)
    assert(m.length > 3 && !m.includes('Lealtad'), `menú: ${m.join(', ')}`)
  })
  await step('abrir /admin/loyalty escrito a mano regresa al panel (no muestra Lealtad)', async () => {
    await a.goto(`${WEB}/t/${posOnly.slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await waitPathNot(a, /\/admin\/loyalty$/)
    await sleep(800)
    assert(!/\/admin\/loyalty/.test(pathOf(a)), pathOf(a))
    assert(!/Escáner|Programa de lealtad/i.test(await text(a)), 'se alcanzó a ver el panel de Lealtad')
  })
  await step('cada sección del menú recarga con la sesión abierta sin quedarse en "Cargando..."', async () => {
    for (const href of await a.evaluate(() => [...document.querySelectorAll('aside nav a')].map((x) => x.getAttribute('href')))) {
      await a.goto(`${WEB}${href}`, { waitUntil: 'networkidle2' }); await sleep(1500)
      assert(!/^Cargando\.\.\.$/m.test(await text(a)), `${href} sigue en Cargando`)
      assert(pathOf(a).startsWith(href.split('?')[0]), `${href} terminó en ${pathOf(a)}`)
    }
  })
  await step('el cajero tampoco entra a /admin/loyalty por URL', async () => {
    const c = await fresh()
    await login(c, posOnly.slug, posOnly.cashierEmail)
    await c.goto(`${WEB}/t/${posOnly.slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await waitPathNot(c, /\/admin\/loyalty$/)
    assert(!(await menu(c)).includes('Lealtad'), 'el cajero ve Lealtad')
  })

  console.log('\nTienda con POS y Lealtad (la forma de Xalli)')
  const b = await fresh()
  const refusedB = loyaltyRefusals(b)
  await step('el menú trae Lealtad y /admin/loyalty abre, también al recargar', async () => {
    await login(b, both.slug, both.adminEmail)
    assert((await menu(b)).includes('Lealtad'), `menú: ${(await menu(b)).join(', ')}`)
    await b.goto(`${WEB}/t/${both.slug}/admin/loyalty`, { waitUntil: 'networkidle2' }); await sleep(1500)
    assert(pathOf(b).endsWith('/admin/loyalty'), pathOf(b))
    await b.reload({ waitUntil: 'networkidle2' }); await sleep(1500)
    assert(pathOf(b).endsWith('/admin/loyalty'), `tras recargar: ${pathOf(b)}`)
    assert(!/^Cargando\.\.\.$/m.test(await text(b)), 'sigue en Cargando')
  })
  await step('el cajero (solo loyalty.scan) entra a Lealtad', async () => {
    const c = await fresh()
    await login(c, both.slug, both.cashierEmail)
    await c.goto(`${WEB}/t/${both.slug}/admin/loyalty`, { waitUntil: 'networkidle2' }); await sleep(1500)
    assert(pathOf(c).endsWith('/admin/loyalty'), pathOf(c))
  })
  await step('la pantalla de Lealtad no recibió ningún 403 del servidor', async () => { assert(refusedB.length === 0, refusedB.join(' ')) })

  console.log('\nLa misma tienda con Lealtad apagada desde la plataforma')
  await step('con la sesión abierta, al recargar Lealtad el panel sale de ahí y el menú ya no la trae', async () => {
    assert((await api('PUT', `/api/platform/tenants/${both.id}`, { platform: true, body: { loyaltyEnabled: false } })).status === 200, 'apagar Lealtad')
    await b.goto(`${WEB}/t/${both.slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await waitPathNot(b, /\/admin\/loyalty$/)
    await sleep(800)
    assert(!(await menu(b)).includes('Lealtad'), 'el menú sigue trayendo Lealtad')
  })

  // ── A store that HAD Loyalty and was turned off: read-only screen ──────────────────────────────────────────────────────
  console.log('\nTienda que tuvo Lealtad (con clientes y saldos) y se apagó: pantalla de solo lectura')
  const had = await makeStore('had', ['pos', 'loyalty'])
  const hadLogin = await api('POST', '/api/auth/login', { slug: had.slug, body: { email: had.adminEmail, password: PASSWORD } })
  const hadToken = hadLogin.body.accessToken
  const hadApi = (m, path, body) => api(m, path, { slug: had.slug, token: hadToken, body })
  assert((await api('PUT', `/api/platform/tenants/${had.id}`, { platform: true, body: { multiProgramEnabled: true, cardTypesEnabled: true } })).status === 200, 'complementos')
  const stampsProgram = (await hadApi('POST', '/api/admin/loyalty/programs', { name: 'Café', pointsPerVisit: 1, welcomePoints: 0, maxScansPerDay: 5, rewardThreshold: 3, rewardDescription: 'Café gratis' })).body
  const giftProgram = (await hadApi('POST', '/api/admin/loyalty/programs', { name: 'Regalo', cardType: 'gift', typeConfig: {} })).body
  assert(stampsProgram?.id && giftProgram?.id, 'programas')
  const enrolled = await api('POST', '/api/public/loyalty/enroll', { slug: had.slug, body: { customerName: 'Cliente Premio', customerEmail: `premio-${stamp}@loyalty-test.invalid`, customerPhone: '5598765401', programId: stampsProgram.id } })
  assert(enrolled.status === 201, `inscripción ${enrolled.status}`)
  const prizeCard = enrolled.body.cardId
  psql(`update loyalty_cards set points = 3 where id = '${prizeCard}'`)
  const prizeCode = psql(`select member_code from loyalty_cards where id = '${prizeCard}'`)
  const sold = await hadApi('POST', '/api/admin/loyalty/gift-cards', { programId: giftProgram.id, requestId: crypto.randomUUID(), amount: 200, customerName: 'Cliente Regalo', customerPhone: '5598765402' })
  assert(sold.status === 201, `venta de tarjeta de regalo ${sold.status}`)
  const giftCard = sold.body.card.id
  const giftCode = psql(`select member_code from loyalty_cards where id = '${giftCard}'`)
  assert((await api('PUT', `/api/platform/tenants/${had.id}`, { platform: true, body: { loyaltyEnabled: false } })).status === 200, 'apagar Lealtad')

  const desk = await fresh()
  activePage = desk
  const refusedHad = loyaltyRefusals(desk)
  const tabsOf = (p) => p.evaluate(() => [...document.querySelectorAll('[role="tab"]')].map((t) => t.textContent.replace(/^[^\p{L}]+/u, '').trim()))
  await step('el administrador ve Lealtad en el menú, abre la sección y sigue ahí al recargar, con el aviso en español', async () => {
    await login(desk, had.slug, had.adminEmail)
    assert((await menu(desk)).includes('Lealtad'), `menú: ${(await menu(desk)).join(', ')}`)
    await desk.goto(`${WEB}/t/${had.slug}/admin/loyalty`, { waitUntil: 'networkidle2' }); await sleep(1500)
    await desk.reload({ waitUntil: 'networkidle2' }); await sleep(1500)
    assert(pathOf(desk).endsWith('/admin/loyalty'), `tras recargar: ${pathOf(desk)}`)
    await waitText(desk, BANNER)
    assert(!/^Cargando\.\.\.$/m.test(await text(desk)), 'sigue en Cargando')
    await shot(desk, 'readonly-1280-escaner')
  })
  await step('solo hay Escáner y Tarjetas: sin Campañas ni Programa, sin crear ni editar nada', async () => {
    const tabs = await tabsOf(desk)
    assert(JSON.stringify(tabs) === JSON.stringify(['Escáner', 'Tarjetas']), `pestañas: ${tabs.join(', ')}`)
  })
  await step('Tarjetas: lista las tarjetas, ofrece Bloquear, y no ofrece Anular, Entregar ni Vender tarjeta de regalo', async () => {
    await clickText(desk, 'Tarjetas')
    await waitText(desk, 'Cliente Regalo')
    await sleep(600) // the tab's color transition
    const t = await text(desk)
    for (const bad of ['Anular', 'Entregar tarjeta', 'Vender tarjeta de regalo', 'Entregar tarjeta de descuento']) assert(!t.includes(bad), `no debería ofrecer "${bad}"`)
    assert(t.includes('Bloquear'), 'falta Bloquear')
    await shot(desk, 'readonly-1280-tarjetas')
  })
  await step('detalle de una tarjeta de regalo: saldo e historial, sin Recargar, Ajustar saldo, Revertir ni Anular; Bloquear sí', async () => {
    await clickText(desk, 'Cliente Regalo', { any: true })
    await desk.waitForSelector('[data-testid="card-balance"]', { timeout: 10000 })
    const t = await desk.evaluate(() => document.querySelector('[role="dialog"]').innerText)
    for (const bad of ['Recargar', 'Ajustar saldo', 'Revertir', 'Anular', 'Entregar tarjeta']) assert(!t.includes(bad), `el detalle no debería ofrecer "${bad}"`)
    assert(t.includes('Bloquear'), 'el detalle debe poder bloquear')
    await shot(desk, 'readonly-1280-detalle')
    await desk.evaluate(() => [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent.trim() === 'Cerrar').click())
    await sleep(500)
  })
  await step('bloquear y desbloquear desde la lista funciona con Lealtad apagada', async () => {
    await clickText(desk, 'Bloquear', { last: true })
    await clickText(desk, 'Bloquear', { last: true })
    await sleep(1500)
    const blocked = psql(`select count(*) from loyalty_cards where tenant_id = '${had.id}' and status = 'blocked'`)
    assert(blocked === '1', `tarjetas bloqueadas: ${blocked}`)
    await clickText(desk, 'Desbloquear')
    await clickText(desk, 'Desbloquear', { last: true })
    await sleep(1500)
    assert(psql(`select count(*) from loyalty_cards where tenant_id = '${had.id}' and status = 'blocked'`) === '0', 'no se desbloqueó')
  })
  await step('ninguna pantalla recibió un 403 de Lealtad del servidor', async () => { assert(refusedHad.length === 0, refusedHad.join(' ')) })
  await step('cada sección del menú recarga con la sesión abierta sin quedarse en "Cargando..."', async () => {
    for (const href of await desk.evaluate(() => [...document.querySelectorAll('aside nav a')].map((x) => x.getAttribute('href')))) {
      await desk.goto(`${WEB}${href}`, { waitUntil: 'networkidle2' }); await sleep(1500)
      assert(!/^Cargando\.\.\.$/m.test(await text(desk)), `${href} sigue en Cargando`)
      assert(pathOf(desk).startsWith(href.split('?')[0]), `${href} terminó en ${pathOf(desk)}`)
    }
  })

  console.log('\nCelular (390 px) con cámara simulada: cobrar el saldo de regalo y entregar el premio ganado')
  writeQrVideo(giftCode, '/tmp/l03-qr-gift.y4m')
  const cam = await launchWithCamera('/tmp/l03-qr-gift.y4m')
  let cam2
  try {
    const m = (await cam.pages())[0] // the first tab: a background tab gets no camera frames
    activePage = m
    await m.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await login(m, had.slug, had.adminEmail)
    await m.goto(`${WEB}/t/${had.slug}/admin/loyalty`, { waitUntil: 'networkidle2' }); await sleep(1200)
    await step('móvil: el aviso y las dos pestañas caben en la pantalla', async () => {
      await waitText(m, BANNER)
      const overflow = await m.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
      assert(!overflow, 'la pantalla se desborda a lo ancho')
      await shot(m, 'readonly-390-escaner')
    })
    await step('escanear el QR de la tarjeta de regalo muestra el saldo y cobra con confirmación; el saldo de la base baja', async () => {
      await realClick(m, 'Iniciar escáner')
      await m.waitForSelector('[data-testid="gift-balance"]', { timeout: 25000 })
      assert((await m.$eval('[data-testid="gift-balance"]', (e) => e.textContent)) === '$200.00', 'saldo leído incorrecto')
      const t = await text(m)
      assert(!t.includes('Recargar') && !t.includes('ya no se puede recargar'), 'no debe ofrecer recargar ni repetir el aviso')
      await shot(m, 'readonly-390-saldo')
      await typeInto(m, 'input[aria-label="Monto a descontar"]', '30.5')
      await clickText(m, 'Usar saldo')
      await waitText(m, 'Se descontarán $30.50')
      await clickText(m, 'Descontar', { last: true })
      await waitText(m, 'Se descontaron $30.50. Saldo: $169.50')
      assert(psql(`select balance_cents from loyalty_cards where id = '${giftCard}'`) === '16950', 'el saldo de la base no coincide')
      assert(psql(`select count(*) from loyalty_transactions where card_id = '${giftCard}' and type = 'spend'`) === '1', 'falta el movimiento de cobro')
      await shot(m, 'readonly-390-cobrado')
    })
    await step('cobrar más que el saldo se rechaza y no mueve nada', async () => {
      await typeInto(m, 'input[aria-label="Monto a descontar"]', '999')
      await clickText(m, 'Usar saldo')
      await waitText(m, 'no alcanza')
      assert(psql(`select balance_cents from loyalty_cards where id = '${giftCard}'`) === '16950', 'el saldo cambió')
    })
    writeQrVideo(prizeCode, '/tmp/l03-qr-prize.y4m')
    cam2 = await launchWithCamera('/tmp/l03-qr-prize.y4m')
    const n = (await cam2.pages())[0]
    activePage = n
    await n.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await login(n, had.slug, had.adminEmail)
    await n.goto(`${WEB}/t/${had.slug}/admin/loyalty`, { waitUntil: 'networkidle2' }); await sleep(1200)
    await step('escanear una tarjeta con premio ganado: no suma visita, ofrece canjear y entrega el premio', async () => {
      await realClick(n, 'Iniciar escáner')
      await n.waitForSelector('[data-testid="lookup-result"]', { timeout: 25000 })
      const t = await n.$eval('[data-testid="lookup-result"]', (e) => e.innerText)
      assert(t.includes('3 pts'), `no debe sumar visita: ${t}`)
      await shot(n, 'readonly-390-premio')
      await clickText(n, 'Canjear')
      await clickText(n, 'Confirmar canje')
      await waitText(n, 'Premio entregado')
      assert(psql(`select points from loyalty_cards where id = '${prizeCard}'`) === '0', 'los puntos no bajaron')
      assert(psql(`select count(*) from loyalty_transactions where card_id = '${prizeCard}' and type = 'earn'`) === '0', 'se sumó una visita')
    })
  } finally { await cam.close().catch(() => {}); await cam2?.close().catch(() => {}) }

  await step('el cajero (solo loyalty.scan) también abre el escáner de solo lectura, sin pestañas de más', async () => {
    const c = await fresh()
    await login(c, had.slug, had.cashierEmail)
    await c.goto(`${WEB}/t/${had.slug}/admin/loyalty`, { waitUntil: 'networkidle2' }); await sleep(1500)
    assert(pathOf(c).endsWith('/admin/loyalty'), pathOf(c))
    await waitText(c, BANNER)
    const tabs = await tabsOf(c)
    assert(tabs.join(',') === 'Escáner', `pestañas del cajero: ${tabs.join(', ')}`)
  })

  console.log('\nTienda con Lealtad encendida: la pantalla completa no cambia')
  await step('con Lealtad: sin aviso de solo lectura y con las cuatro pestañas', async () => {
    const full = await fresh()
    await api('PUT', `/api/platform/tenants/${had.id}`, { platform: true, body: { loyaltyEnabled: true, multiProgramEnabled: true, cardTypesEnabled: true } })
    await login(full, had.slug, had.adminEmail)
    await full.goto(`${WEB}/t/${had.slug}/admin/loyalty`, { waitUntil: 'networkidle2' }); await sleep(1500)
    const t = await text(full)
    assert(!t.includes('Lealtad está desactivada'), 'no debe mostrar el aviso')
    const tabs = await tabsOf(full)
    assert(tabs.join(',') === 'Escáner,Tarjetas,Campañas,Programa', `pestañas: ${tabs.join(', ')}`)
    await shot(full, 'con-lealtad-1280')
  })

  console.log('\nTienda de solo POS: abrir Lealtad a mano sigue sin mostrar nada (ni el aviso de solo lectura)')
  await step('POS sin programas: /admin/loyalty regresa al panel y no aparece el aviso', async () => {
    const q = await fresh()
    await login(q, posOnly.slug, posOnly.adminEmail)
    await q.goto(`${WEB}/t/${posOnly.slug}/admin/loyalty`, { waitUntil: 'networkidle2' })
    await waitPathNot(q, /\/admin\/loyalty$/)
    assert(!(await text(q)).includes('Lealtad está desactivada'), 'apareció el aviso')
  })
} finally {
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} pasaron`)
  try { await browser?.close() } catch {}
  for (const id of tenants) { try { psql(`delete from sales where tenant_id = '${id}'`); psql(`delete from tenants where id = '${id}'`) } catch (e) { console.log(`limpieza: ${e.message}`) } }
  srv.close()
  process.exitCode = failed.length ? 1 : 0
}
