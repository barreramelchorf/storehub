// Mobile layout audit of the admin: opens every admin page (and the tabs that can start off screen) on a 360 px phone and
// fails if something sticks out of the screen or is cut by a container that cannot scroll. On 2026-12-13 that hid
// "Modificadores" (Inventario), "Año"/"Rango" (Analytics) and half of the Auditoría table. Sideways scroll areas
// (tables, tabs that do not fit) are listed but allowed. It only reads: run it against the seeded local store or staging.
//
//   npm i --prefix /tmp/pptr puppeteer-core                  # once, outside the repo
//   Local (production web image on :43114, API on :43112; the script proxies both on one origin like the ingress):
//     WEB_UPSTREAM_PORT=43114 API_URL=http://localhost:43112 node scripts/browser-mobile-audit.mjs
//   Staging (real data; credentials from ~/.storehub/staging-credentials, never printed):
//     BASE_URL=https://storehub-staging.barreramelchorf.top AUDIT_USER=… AUDIT_PASSWORD=… node scripts/browser-mobile-audit.mjs
// Optional: SLUG (demo-cafe), WIDTHS (360; e.g. 360,390,844 for landscape), SHOTS_DIR (/tmp/mobile-audit).
import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')

const BASE = process.env.BASE_URL
const PROXY_PORT = Number(process.env.PROXY_PORT ?? 43419)
const WEB = BASE ?? `http://localhost:${PROXY_PORT}`
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 43114)
const API = process.env.API_URL ?? 'http://localhost:43112'
const SLUG = process.env.SLUG ?? 'demo-cafe'
const USER = process.env.AUDIT_USER ?? 'admin@demo-cafe.com'
const PASSWORD = process.env.AUDIT_PASSWORD ?? 'password123' // the local seed's password; staging must pass its own
const WIDTHS = (process.env.WIDTHS ?? '360').split(',').map(Number)
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const SHOTS = process.env.SHOTS_DIR ?? '/tmp/mobile-audit'
const ROUTES = ['pos', 'sales', 'cash', 'cash/movements', 'inventory', 'bulk', 'campaigns', 'loyalty', 'analytics', 'approvals', 'documents', 'users', 'audit', 'settings', 'profile']
// Tabs that a user must be able to reach on a phone (they used to sit off screen).
const TABS = { inventory: ['Categorías', 'Modificadores'], analytics: ['Año', 'Rango'], loyalty: ['Tarjetas', 'Campañas', 'Programa'] }
if (!BASE && !['localhost', '127.0.0.1'].includes(new URL(API).hostname)) throw new Error('API_URL must be localhost (or set BASE_URL)')
mkdirSync(SHOTS, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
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

// What sticks out of the screen (outside any scroll area), what is cut by overflow hidden, and the sideways scroll areas.
const measure = (page) => page.evaluate(() => {
  const vw = innerWidth
  const label = (e) => (e.getAttribute('aria-label') || e.textContent || e.tagName).trim().replace(/\s+/g, ' ').slice(0, 40)
  const visible = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' }
  const inScroller = (e) => { for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) { const s = getComputedStyle(a); if (/(auto|scroll)/.test(s.overflowX) && a.scrollWidth > a.clientWidth + 1) return true } return false }
  const out = [], clipped = [], scrollers = []
  for (const e of document.querySelectorAll('body *')) {
    if (!visible(e) || e.closest('[aria-hidden="true"]')) continue
    const r = e.getBoundingClientRect(); const s = getComputedStyle(e)
    if (r.right > vw + 1 && !inScroller(e)) {
      const p = e.parentElement
      if (!(p && p.getBoundingClientRect().right > vw + 1 && !inScroller(p))) out.push(`${e.tagName.toLowerCase()} "${label(e)}" termina en ${Math.round(r.right)} px`)
    }
    if (/(hidden|clip)/.test(s.overflowX) && e.children.length && !['SELECT', 'INPUT', 'TEXTAREA'].includes(e.tagName) && e.scrollWidth > e.clientWidth + 4 && !inScroller(e)) clipped.push(`${e.tagName.toLowerCase()} de ${e.clientWidth} px recorta ${e.scrollWidth} px: "${label(e).slice(0, 30)}"`)
    if (/(auto|scroll)/.test(s.overflowX) && e.scrollWidth > e.clientWidth + 4) scrollers.push(`"${label(e).slice(0, 30)}" ${e.clientWidth}→${e.scrollWidth} px`)
  }
  return { out: [...new Set(out)], clipped: [...new Set(clipped)], scrollers: [...new Set(scrollers)], docScroll: document.documentElement.scrollWidth - vw }
})

const report = {}
let failures = 0, proxy, browser
try {
  if (!BASE) proxy = await startProxy()
  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
  const page = await browser.newPage()
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
  await page.goto(`${WEB}/t/${SLUG}/admin/login`, { waitUntil: 'networkidle2' })
  await page.type('input[type="text"], input[type="email"]', USER)
  await page.type('input[type="password"]', PASSWORD)
  await Promise.all([page.waitForNavigation({ timeout: 30000 }).catch(() => {}), page.keyboard.press('Enter')])
  await sleep(1000)
  if (page.url().includes('/login')) throw new Error('No se pudo iniciar sesión')

  for (const w of WIDTHS) {
    await page.setViewport({ width: w, height: w > 600 ? 390 : 800, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
    console.log(`\n${w} px`)
    for (const route of ROUTES) {
      await page.goto(`${WEB}/t/${SLUG}/admin/${route}`, { waitUntil: 'networkidle2' }).catch(() => {})
      await sleep(1500)
      if (page.url().includes('/login')) throw new Error(`Se perdió la sesión en ${route}`)
      const views = [null, ...(TABS[route] ?? [])]
      for (const tab of views) {
        if (tab) {
          // Reach the tab the way a person does: it must be on screen (or in a sideways scroll) and tappable.
          const found = await page.evaluate((t) => {
            const e = [...document.querySelectorAll('[role="tab"]')].find((x) => x.textContent.trim().endsWith(t))
            if (!e) return 'missing'
            e.scrollIntoView({ block: 'nearest', inline: 'nearest' })
            const r = e.getBoundingClientRect()
            if (r.right > innerWidth + 1 || r.left < -1) return 'offscreen'
            e.click(); return 'ok'
          }, tab)
          if (found === 'missing') continue // e.g. Modificadores with the module off, Programa for a cashier
          if (found === 'offscreen') { failures++; console.log(`  ✗ ${route} › ${tab}: la pestaña no se puede alcanzar`); continue }
          await sleep(1200)
        }
        const key = `${w} ${route}${tab ? ` › ${tab}` : ''}`
        const m = await measure(page)
        report[key] = m
        await page.screenshot({ path: `${SHOTS}/${w}-${route.replace('/', '_')}${tab ? `-${tab}` : ''}.png`, fullPage: true })
        const bad = [...m.out, ...m.clipped, ...(m.docScroll > 0 ? [`la página se desplaza ${m.docScroll} px de lado`] : [])]
        if (bad.length) { failures++; console.log(`  ✗ ${key}\n      ${bad.slice(0, 5).join('\n      ')}`) }
        else console.log(`  ✓ ${key}${m.scrollers.length ? `  (desplazable: ${m.scrollers.slice(0, 2).join('; ')})` : ''}`)
      }
    }
  }

  // Desktop cart with two products: "Dividir" shows up from two products on, and on 2026-12-13 the row of cart buttons
  // grew past the cart card (v0.57.0 in production). Nothing is charged: the cart lives in the browser.
  console.log('\nCarrito en computadora con 2 productos')
  for (const w of [1024, 1280]) {
    await page.setViewport({ width: w, height: 800, deviceScaleFactor: 1 })
    await page.goto(`${WEB}/t/${SLUG}/admin/pos`, { waitUntil: 'networkidle2' }).catch(() => {})
    await sleep(1500)
    // A Loyalty-only store has no POS (the route goes back to Lealtad), and a store without products cannot fill a cart:
    // skip the check and say so, instead of failing for something that is not a layout problem.
    let skipped = !page.url().includes('/admin/pos')
    if (skipped) { console.log(`  - ${w} px: la tienda no tiene POS; se omite`); continue }
    await page.evaluate(() => { localStorage.removeItem('storehub-cart'); localStorage.removeItem('storehub-comandas') })
    for (let n = 0; n < 2; n++) {
      // The price of the n-th product on the left (the click bubbles up to the card; with modifiers on, a dialog follows).
      const clicked = await page.evaluate((n) => {
        const prices = [...document.querySelectorAll('*')].filter((e) => e.children.length === 0 && /^\$[\d,.]+$/.test(e.textContent.trim()) && e.getBoundingClientRect().left < 700 && e.getBoundingClientRect().top > 120)
        prices[n]?.click(); return !!prices[n]
      }, n)
      if (!clicked) { skipped = true; break }
      await sleep(900)
      await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Agregar sin extras')?.click())
      await sleep(700)
    }
    if (skipped) { console.log(`  - ${w} px: la tienda no tiene productos en el POS; se omite`); continue }
    const m = await page.evaluate(() => {
      const actions = [...document.querySelectorAll('[data-testid^="cart-actions"]')].find((e) => e.getBoundingClientRect().width > 0)
      const card = actions?.closest('.card')
      if (!actions || !card) return { found: false }
      const c = card.getBoundingClientRect()
      const out = [...actions.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().right > c.right - 8).map((b) => b.textContent.trim())
      const title = actions.parentElement?.firstElementChild
      return { found: true, out, titleLines: title ? Math.round(title.getBoundingClientRect().height / 24) : 1 }
    })
    await page.screenshot({ path: `${SHOTS}/${w}-pos-carrito-2-productos.png` })
    const bad = !m.found ? ['no encontré los botones del carrito (¿hay productos?)'] : [...(m.out.length ? [`botones fuera de la tarjeta del carrito: ${m.out.join(', ')}`] : []), ...(m.titleLines > 1 ? ['el nombre de la comanda ocupa más de un renglón'] : [])]
    if (bad.length) { failures++; console.log(`  ✗ ${w} px\n      ${bad.join('\n      ')}`) } else console.log(`  ✓ ${w} px`)
    await page.evaluate(() => { localStorage.removeItem('storehub-cart'); localStorage.removeItem('storehub-comandas') })
  }
} catch (e) {
  failures++
  console.log('ERROR', e?.message ?? e)
} finally {
  await browser?.close().catch(() => {})
  proxy?.close()
}
writeFileSync(`${SHOTS}/report.json`, JSON.stringify(report, null, 1))
console.log(`\n${failures ? `${failures} problema(s)` : 'Sin problemas'}. Capturas y reporte en ${SHOTS}`)
process.exit(failures ? 1 : 0)
