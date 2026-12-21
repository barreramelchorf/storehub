// Browser pass for "Notificaciones" (adjustments of 2026-12-20), against the local Docker Compose stack with the PRODUCTION
// web image and the Point simulator (POINT_MOCK):
//  - the three tabs are fully visible at 360, 390 and 1280 px (no sideways scroll, "Por aprobar" included);
//  - the bell and the menu badge = pending approvals + unseen Point alerts; cashier discounts do NOT add to them;
//  - the cashier is shown by name (username), never by email;
//  - the tab is called "Cobros anormales";
//  - "Registrar venta" on a charge the terminal collected and nobody registered (frozen server-side order): one click
//    registers it once (also a double click), the row shows "Ver venta" and the bell goes down (390 and 1280 px);
//    a charge with no frozen order shows the products to sell by hand and no button;
//  - the other pages that use <Tabs> (Inventario, Analytics, Lealtad, Caja) still show their tabs at 360/390/1280 px.
// The store it creates has data in every tab. KEEP_STORE=1 keeps it (for a demo on localhost); otherwise it is deleted.
//
//   npm i --prefix /tmp/pptr puppeteer-core                  # once, outside the repo
//   COMPOSE_PROJECT_NAME=storehub-ajustes POSTGRES_PORT=44560 REDIS_PORT=44561 GARAGE_PORT=44562 API_PORT=44563 WEB_PORT=44564 \
//     docker compose -f docker-compose.yml -f docker-compose.prod-image.yml up --build -d
//   docker build -f docker/web.Dockerfile --target production -t storehub-ajustes-web-prod .
//   docker run -d --name storehub-ajustes-web-prod --network storehub-ajustes_default -p 44565:3000 \
//     -e API_URL=http://api:3001 -e NEXT_PUBLIC_API_URL= storehub-ajustes-web-prod
//   WEB_UPSTREAM_PORT=44565 WEB_URL=http://localhost:44568 API_URL=http://localhost:44563 PG_CONTAINER=storehub-ajustes-postgres-1 \
//     SHOTS_DIR=/tmp/notif-adjust-shots node scripts/browser-notifications.mjs
// Like the other browser scripts it starts a small proxy (/api/* -> API, the rest -> web) so the browser sees one origin.
// With KEEP_STORE=1 the proxy keeps running until you stop the script (Ctrl+C) so you can open WEB_URL yourself.
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')

const WEB = process.env.WEB_URL ?? 'http://localhost:44568'
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 44565)
const API = process.env.API_URL ?? 'http://localhost:44563'
const PG = process.env.PG_CONTAINER ?? 'storehub-ajustes-postgres-1'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PLATFORM_KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const SHOTS = process.env.SHOTS_DIR ?? '/tmp/notif-adjust-shots'
const KEEP = process.env.KEEP_STORE === '1'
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
const slug = process.env.STORE_SLUG ?? (KEEP ? 'demo-notificaciones' : `e2e-ui-notif-${Date.now().toString(36)}`)
const adminEmail = `admin@${slug}.invalid`
const cashierEmail = `lucia@${slug}.invalid`
const results = []
let page = null
let browser, proxy, tenantId = ''
let lucia = '', luciaId = '', cafe = null, galleta = null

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
const ok = (r, what) => { assert(r.status >= 200 && r.status < 300, `${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`); return r.body }

/** A charge the terminal collected whose sale was never registered, with the audit row the server leaves (its real trigger, a database failure, cannot be forced here). */
async function seedPaidNotRegistered() {
  const c = ok(await api('POST', '/api/admin/point/charge', { token: lucia, body: { items: [{ productId: cafe.id, quantity: 1 }, { productId: galleta.id, quantity: 2 }], clientRequestId: crypto.randomUUID() } }), 'cobro Point')
  ok(await api('POST', `/api/admin/point/mock-resolve/${c.orderId}`, { token: lucia, body: { outcome: 'paid' } }), 'pago simulado')
  const payload = JSON.stringify({ orderId: c.orderId, reason: 'register_failed', paidAmount: c.total, total: c.total, lines: [{ name: 'Café', quantity: 1 }, { name: 'Galleta', quantity: 2 }], source: 'server_order' })
  psql(`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload)
    values ('${tenantId}', '${luciaId}', 'point_paid_not_registered', 'point_order', '${c.orderId}', '${payload}'::jsonb)`)
  return c.orderId
}

async function seed() {
  const t = ok(await api('POST', '/api/platform/tenants', { platform: true, body: { name: 'Demo Notificaciones', slug, adminEmail, adminPassword: PASSWORD, products: ['pos', 'loyalty'] } }), 'crear tienda')
  tenantId = t.tenant.id
  psql(`update tenants set config = jsonb_set(coalesce(config, '{}'), '{modules,cashSessions}', 'false'::jsonb, true) where id = '${tenantId}'`)
  // A new admin must change the temporary password first: the script acts as a user who already did.
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const admin = (await api('POST', '/api/auth/login', { body: { email: adminEmail, password: PASSWORD } })).body.accessToken
  const cat = ok(await api('POST', '/api/admin/categories', { token: admin, body: { name: 'Bebidas' } }), 'categoría')
  cafe = ok(await api('POST', '/api/admin/products', { token: admin, body: { categoryId: cat.id, name: 'Café', price: 70, stock: 200 } }), 'producto')
  galleta = ok(await api('POST', '/api/admin/products', { token: admin, body: { categoryId: cat.id, name: 'Galleta', price: 40, stock: 200 } }), 'producto')
  const roleId = psql(`select id from roles where tenant_id='${tenantId}' and name='cajero'`)
  assert(roleId, 'no hay rol cajero')
  ok(await api('POST', '/api/admin/users', { token: admin, body: { email: cashierEmail, password: PASSWORD, roleId } }), 'crear cajera')
  psql(`update users set must_change_password = false, username = 'Lucía' where email = '${cashierEmail}'`)
  lucia = (await api('POST', '/api/auth/login', { body: { email: cashierEmail, password: PASSWORD } })).body.accessToken
  assert(lucia, 'login de Lucía')

  // The internal flag, switched like the developers do (the API caches it for 5 s).
  execFileSync('node', ['scripts/feature-flag.mjs', '--target-container', PG, slug, 'point-server-order', 'on', '--note', 'demo de Notificaciones'], { stdio: 'pipe' })
  await sleep(6000)

  // Discounts of a cashier (counter sales).
  for (const d of [10, 15, 5]) {
    ok(await api('POST', '/api/admin/sales', { token: lucia, body: { paymentMethod: 'cash', discount: d, items: [{ productId: cafe.id, quantity: 1, unitPrice: 70 }] } }), 'venta con descuento')
  }
  // Approvals: a backdated sale and a delete request, both by the cashier.
  const old = ok(await api('POST', '/api/admin/sales', { token: lucia, body: { paymentMethod: 'cash', saleDate: '2026-01-05T12:00:00.000Z', items: [{ productId: galleta.id, quantity: 1, unitPrice: 40 }] } }), 'venta de otra fecha')
  assert(old.status === 'pending_approval', `la venta de otra fecha quedó ${old.status}`)
  const toDelete = ok(await api('POST', '/api/admin/sales', { token: lucia, body: { paymentMethod: 'cash', items: [{ productId: galleta.id, quantity: 1, unitPrice: 40 }] } }), 'venta a borrar')
  ok(await api('POST', `/api/admin/sales/${toDelete.id}/request-delete`, { token: lucia, body: { reason: 'Se equivocó de producto' } }), 'pedir borrar')

  // Point alerts, from the real flows with the simulator.
  const charge = async (items, paid) => {
    const c = ok(await api('POST', '/api/admin/point/charge', { token: lucia, body: { items, clientRequestId: crypto.randomUUID() } }), 'cobro Point')
    ok(await api('POST', `/api/admin/point/mock-resolve/${c.orderId}`, { token: lucia, body: { outcome: 'paid', ...(paid !== undefined ? { amount: paid } : {}) } }), 'pago simulado')
    return c.orderId
  }
  // Unusual tip: $70 sale, the terminal collected $570.
  ok(await api('POST', '/api/admin/point/register-sale', { token: lucia, body: { orderId: await charge([{ productId: cafe.id, quantity: 1 }], 570) } }), 'registrar propina inusual')
  // Collected less than agreed: $70 sale, the terminal collected $30.
  ok(await api('POST', '/api/admin/point/register-sale', { token: lucia, body: { orderId: await charge([{ productId: cafe.id, quantity: 1 }], 30) } }), 'registrar cobro de menos')
  // The screen never registered it (reconciled by the worker) and a charge Mercado Pago never confirmed.
  await charge([{ productId: galleta.id, quantity: 2 }])
  luciaId = psql(`select id from users where email='${cashierEmail}'`)
  psql(`insert into point_orders (id, tenant_id, user_id, sale_user_id, status, items, items_total, total, audit, created_at)
    values (gen_random_uuid(), '${tenantId}', '${luciaId}', '${luciaId}', 'creating', '[]'::jsonb, 85, 85, '{"lines":[{"name":"Café","quantity":1}]}'::jsonb, now() - interval '20 minutes')`)
  ok(await api('POST', '/api/admin/point/mock-reconcile', { token: lucia, body: { graceMinutes: 0 } }), 'reconciliar')
  // Paid and not registered, WITHOUT a frozen order (flag-off flow: the cart was invalid): shows the products to sell by hand.
  psql(`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload)
    values ('${tenantId}', '${luciaId}', 'point_paid_not_registered', 'point_order', 'DEMO-ORDEN-1',
      '{"orderId":"DEMO-ORDEN-1","reason":"invalid_quantities","paidAmount":180,"lines":[{"productId":"${cafe.id}","quantity":"2"},{"productId":"${galleta.id}","quantity":"1"}]}'::jsonb)`)
  // Paid and not registered WITH a frozen order (server-order flow): two for the browser pass; a third one is added at the end for the demo.
  // Seeded after the reconcile above, which would register them.
  await seedPaidNotRegistered()
  await seedPaidNotRegistered()
  // Cash sessions on again at the end: the seed sells without opening a cash session and Caja needs the module to show its tabs.
  psql(`update tenants set config = jsonb_set(coalesce(config, '{}'), '{modules,cashSessions}', 'true'::jsonb, true) where id = '${tenantId}'`)
  return admin
}

const bodyText = () => page.evaluate(() => document.body.innerText)
async function login(email) {
  await page.goto(`${WEB}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
  await page.type('input[type="text"]', email)
  await page.type('input[type="password"]', PASSWORD)
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Entrar')?.click())
  await page.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 15000 })
}
const resize = async (width) => { await page.setViewport({ width, height: width < 600 ? 844 : 820, isMobile: width < 600, hasTouch: width < 600 }); await sleep(500) }
const go = async (path) => { await page.goto(`${WEB}/t/${slug}/admin/${path}`, { waitUntil: 'networkidle2' }); await sleep(1500) }
const clickTab = async (text) => {
  const done = await page.evaluate((t) => { const e = [...document.querySelectorAll('[role="tab"]')].find((x) => x.textContent.includes(t)); e?.click(); return !!e }, text)
  assert(done, `no hay pestaña "${text}"`); await sleep(1200)
}
/** Every tab of every tablist fully inside the screen, and no tablist that scrolls sideways. */
const tabsFit = () => page.evaluate(() => {
  const w = document.documentElement.clientWidth
  return [...document.querySelectorAll('[role="tablist"]')].map((list) => ({
    label: list.getAttribute('aria-label'),
    scrolls: list.scrollWidth > list.clientWidth + 1,
    tabs: [...list.querySelectorAll('[role="tab"]')].map((t) => { const r = t.getBoundingClientRect(); return { text: t.textContent.trim().replace(/^[^A-Za-zÁ-ú]+/, ''), left: Math.round(r.left), right: Math.round(r.right), inside: r.left >= 0 && r.right <= w + 0.5, height: Math.round(r.height) } }),
  }))
})
const bellCount = () => page.evaluate(() => {
  const bell = document.querySelector('a[title$="sin ver"]')
  const n = bell?.querySelector('span:last-child')?.textContent?.trim()
  return n ? Number(n) : 0
})

try {
  proxy = await startProxy()
  const adminToken = await seed()
  const summary = (await api('GET', '/api/admin/notifications/summary', { token: adminToken })).body
  const approvals = (await api('GET', '/api/admin/sales?status=pending_approval', { token: adminToken })).body.items.length
    + (await api('GET', '/api/admin/sales?status=pending_delete', { token: adminToken })).body.items.length
  console.log(`\nTienda ${slug}: avisos ${summary.alerts}, descuentos ${summary.discounts}, por aprobar ${approvals}`)
  assert(summary.alerts === 7 && summary.discounts === 3 && approvals === 2, `datos de la demo inesperados: ${JSON.stringify(summary)} / ${approvals}`)

  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
  page = await browser.newPage()
  page.on('dialog', async (d) => { results.push({ name: `diálogo nativo: ${d.message()}`, ok: false }); await d.dismiss() })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e)))
  await page.setViewport({ width: 1280, height: 820 })
  await login(adminEmail)

  for (const width of [360, 390, 1280]) {
    console.log(`\nNotificaciones a ${width} px`)
    await resize(width)
    await go('notifications')
    await step(`las tres pestañas se ven completas, sin deslizar de lado (${width} px)`, async () => {
      const lists = await tabsFit()
      const list = lists.find((l) => l.label === 'Tipo de aviso')
      assert(list && list.tabs.length === 3, `pestañas: ${JSON.stringify(lists)}`)
      assert(list.tabs.every((t) => t.inside), `alguna pestaña se sale de la pantalla: ${JSON.stringify(list.tabs)}`)
      assert(!list.scrolls, 'la barra de pestañas se desliza de lado')
      assert(list.tabs[0].text.startsWith('Por aprobar'), `la primera pestaña es "${list.tabs[0].text}"`)
      await page.screenshot({ path: `${SHOTS}/notificaciones-${width}-por-aprobar.png` })
    })
    await step(`campana y contador del menú = por aprobar + avisos de Point (${width} px)`, async () => {
      const expected = approvals + summary.alerts
      assert(expected === 9, `esperado ${expected}`)
      assert((await bellCount()) === expected, `la campana dice ${await bellCount()} y debía decir ${expected}`)
      const tabs = (await tabsFit()).find((l) => l.label === 'Tipo de aviso').tabs.map((t) => t.text)
      assert(tabs[0] === `Por aprobar (${approvals})` && tabs[1] === `Cobros anormales (${summary.alerts})` && tabs[2] === `Descuentos de cajeros (${summary.discounts})`, `pestañas: ${tabs}`)
    })
    await step(`Cobros anormales: los tres avisos nuevos y el nombre de la cajera (${width} px)`, async () => {
      await clickTab('Cobros anormales')
      const txt = (await bodyText()).replace(/\s+/g, ' ')
      for (const line of ['Se registró sola una venta de Point: la pantalla no alcanzó a registrarla.', 'Propina inusual: $500.00', 'Mercado Pago no confirmó el envío a la terminal. Revisa la terminal.']) assert(txt.includes(line), `falta «${line}»`)
      assert(txt.includes('Lucía'), 'no aparece el nombre de la cajera')
      assert(txt.includes('Cobro de $180.00 sin venta registrada. Regístrala desde el Punto de Venta con estos productos: 2 × Café, 1 × Galleta.'), 'falta el aviso sin carrito con la lista de productos')
      assert(txt.includes('toca «Registrar venta»'), 'falta el aviso con el botón')
      const buttons = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.textContent.trim() === 'Registrar venta' && b.offsetParent !== null).length)
      assert(buttons === 2, `debe haber 2 botones «Registrar venta» (los avisos con carrito congelado) y hay ${buttons}`)
      assert(!/algo raro/i.test(txt), 'sigue apareciendo «algo raro»')
      assert(!txt.includes('@'), 'aparece un correo en la pantalla')
      await page.screenshot({ path: `${SHOTS}/notificaciones-${width}-cobros.png`, fullPage: width < 600 })
    })
    await step(`Descuentos de cajeros: "Lucía dio un descuento" y no cuentan en la campana (${width} px)`, async () => {
      await clickTab('Descuentos de cajeros')
      const txt = (await bodyText()).replace(/\s+/g, ' ')
      if (width < 600) assert(txt.includes('Lucía dio un descuento'), `no dice "Lucía dio un descuento": ${txt.slice(0, 300)}`)
      else assert(txt.includes('Lucía') && /% de la venta/i.test(txt), 'la tabla no muestra a Lucía')
      assert(!txt.includes('@'), 'aparece un correo en la pantalla')
      await page.screenshot({ path: `${SHOTS}/notificaciones-${width}-descuentos.png`, fullPage: width < 600 })
      assert((await bellCount()) === 9, `la campana cambió a ${await bellCount()}`)
    })
  }

  await step('marcar un descuento como visto baja el contador de la pestaña, pero la campana no cambia; marcar un aviso de Point sí la baja', async () => {
    await resize(1280); await go('notifications'); await clickTab('Descuentos de cajeros')
    await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Marcar como visto' && b.offsetParent !== null)?.click())
    await sleep(1500)
    const tabs = (await tabsFit()).find((l) => l.label === 'Tipo de aviso').tabs.map((t) => t.text)
    assert(tabs[2] === 'Descuentos de cajeros (2)', `pestaña: ${tabs[2]}`)
    assert((await bellCount()) === 9, `la campana cambió a ${await bellCount()}`)
    await clickTab('Cobros anormales')
    await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Marcar como visto' && b.offsetParent !== null)?.click())
    await sleep(2000)
    assert((await bellCount()) === 8, `la campana dice ${await bellCount()} y debía bajar a 8`)
    // Put the demo back as it was.
    psql(`delete from notification_seen where tenant_id = '${tenantId}'`)
  })

  // Registrar venta (390 and 1280 px). The seen marks are cleared first so both frozen rows are unseen.
  for (const width of [390, 1280]) {
    await step(`Registrar venta: una sola venta aunque se toque dos veces, "Ver venta" y la campana baja (${width} px)`, async () => {
      await resize(width); await go('notifications'); await clickTab('Cobros anormales')
      const bellBefore = await bellCount()
      const salesBefore = Number(psql(`select count(*) from sales where tenant_id='${tenantId}' and point_order_id is not null`))
      // Two taps in the same instant, like a nervous double click.
      const tapped = await page.evaluate(() => {
        const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Registrar venta' && x.offsetParent !== null)
        if (!b) return false
        b.click(); b.click(); return true
      })
      assert(tapped, 'no hay botón «Registrar venta»')
      await page.waitForFunction(() => [...document.querySelectorAll('a')].some((a) => a.textContent.trim() === 'Ver venta' && a.offsetParent !== null), { timeout: 15000 })
      await sleep(1500)
      const salesAfter = Number(psql(`select count(*) from sales where tenant_id='${tenantId}' and point_order_id is not null`))
      assert(salesAfter === salesBefore + 1, `ventas con orden de Point: antes ${salesBefore}, después ${salesAfter} (debía subir 1)`)
      assert((await bellCount()) === bellBefore - 1, `la campana dice ${await bellCount()} y debía bajar a ${bellBefore - 1}`)
      const txt = (await bodyText()).replace(/\s+/g, ' ')
      assert(txt.includes('La venta de este cobro ya quedó registrada.'), 'la fila no dice que ya se registró')
      const audit = psql(`select count(*) from audit_log where tenant_id='${tenantId}' and event_type='point_registered_by_admin'`)
      assert(Number(audit) >= 1, 'no hay huella del administrador en la auditoría')
      const owner = psql(`select u.email from sales s join users u on u.id = s.user_id where s.tenant_id='${tenantId}' and s.point_order_id is not null order by s.created_at desc limit 1`)
      assert(owner === cashierEmail, `la venta quedó a nombre de ${owner}`)
      await page.screenshot({ path: `${SHOTS}/registrar-${width}.png`, fullPage: width < 600 })
      // "Ver venta" opens the sale.
      await page.evaluate(() => [...document.querySelectorAll('a')].find((a) => a.textContent.trim() === 'Ver venta' && a.offsetParent !== null)?.click())
      await page.waitForFunction(() => location.pathname.endsWith('/sales') && location.search.includes('sale='), { timeout: 15000 })
    })
  }
  // Leave the demo with one charge to try (a third frozen order) and everything else unseen as before.
  await step('la tienda de demostración queda con un cobro por registrar y uno sin carrito', async () => {
    await seedPaidNotRegistered()
    const s2 = (await api('GET', '/api/admin/notifications/summary', { token: adminToken })).body
    assert(s2.alerts >= 6, `avisos sin ver: ${s2.alerts}`)
  })

  console.log('\nOtras pantallas con pestañas (sin cambios)')
  for (const width of [360, 390, 1280]) {
    await resize(width)
    for (const [path, label] of [['inventory', 'Vista del inventario'], ['analytics', 'Periodo'], ['loyalty', 'Sección de lealtad'], ['cash', 'Vista de caja']]) {
      await step(`${path}: pestañas visibles (${width} px)`, async () => {
        await go(path)
        const list = (await tabsFit()).find((l) => l.label === label)
        assert(list && list.tabs.length >= 2, `no hay pestañas "${label}"`)
        assert(list.tabs.every((t) => t.height >= 36), 'pestaña demasiado baja')
        // Not wrapped: these keep their sideways scroll when they do not fit; the selected one is in view.
        await page.screenshot({ path: `${SHOTS}/otras-${path}-${width}.png` })
      })
    }
  }

  await step('sin errores de JavaScript en la página', async () => { assert(pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300)) })
} catch (e) {
  results.push({ name: 'script', ok: false, error: String(e?.message ?? e) }); console.log(`\n✗ ${String(e?.stack ?? e).split('\n').slice(0, 4).join('\n')}`)
} finally {
  await browser?.close().catch(() => {})
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} pasos correctos. Capturas en ${SHOTS}`)
  if (KEEP && tenantId && !failed.length) {
    console.log(`\nTienda de demostración conservada: ${WEB}/t/${slug}/admin/login`)
    console.log(`  Administrador: ${adminEmail}  /  ${PASSWORD}`)
    console.log(`  Cajera (Lucía): ${cashierEmail}  /  ${PASSWORD}`)
    console.log('El proxy sigue corriendo; Ctrl+C para detenerlo.')
    await new Promise(() => {})
  }
  proxy?.close()
  if (tenantId) { try { psql(`delete from sales where tenant_id='${tenantId}'`); psql(`delete from tenants where id='${tenantId}'`) } catch (e) { console.log('limpieza:', e.message) } }
  process.exit(failed.length ? 1 : 0)
}
