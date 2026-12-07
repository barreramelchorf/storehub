// Takes the REAL screenshots of the landing page (.kiro/specs/landing.md, section 4.1) from the local Docker Compose
// stack with invented demo data (scripts/landing-seed-showcase.mjs). Never production, never customer data.
//
//   npm i --prefix /tmp/pptr puppeteer-core            # once, outside the repo
//   docker compose up -d
//   node scripts/landing-screenshots.mjs               # seeds, shoots, optimizes into apps/web/public/landing, cleans up
//
// The browser talks to one origin through a small proxy (/api/* -> API, the rest -> web), like the ingress does.
import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { seed, cleanup, SLUG, PASSWORD, API } from './landing-seed-showcase.mjs'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')
const sharp = createRequire(new URL('../apps/api/package.json', import.meta.url))('sharp')

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = path.join(ROOT, 'apps/web/public/landing')
const RAW = process.env.RAW_DIR ?? '/tmp/landing-raw'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PROXY_PORT = Number(process.env.PROXY_PORT ?? 43314)
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 3000)
const WEB = `http://localhost:${PROXY_PORT}`
if (!['localhost', '127.0.0.1'].includes(new URL(API).hostname)) throw new Error('Solo localhost')
mkdirSync(OUT, { recursive: true }); mkdirSync(RAW, { recursive: true })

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

// name -> { clip, width (output px) }. Clips are in CSS px of the 1360-wide desktop view.
const OUTPUTS = {}

const srv = await startProxy()
let browser
try {
  const data = await seed()
  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
  const p = await browser.newPage()
  await p.setViewport({ width: 1360, height: 900, deviceScaleFactor: 2 })

  const go = async (suffix) => { await p.evaluate((n) => { [...document.querySelectorAll('a')].find((a) => a.getAttribute('href')?.endsWith(n))?.click() }, suffix); await sleep(2500) }
  const btn = async (text, exact = false) => { await p.evaluate((t, ex) => { [...document.querySelectorAll('button')].find((e) => (ex ? e.textContent.trim() === t : e.textContent.includes(t)))?.click() }, text, exact); await sleep(1500) }
  // Click the smallest element whose text starts with `text` (tabs and rows are not always <button>).
  const clickText = async (text) => { await p.evaluate((t) => { const els = [...document.querySelectorAll('button,a,div,span,label')].filter((e) => e.textContent.trim().startsWith(t)); els.sort((a, b) => a.textContent.length - b.textContent.length); els[0]?.click() }, text); await sleep(1200) }
  // Bounding box (page coordinates) of the smallest element containing `text` inside the nearest ancestor that passes `up` levels.
  // Real mouse click on the smallest element whose text is exactly `text` (for controls that ignore synthetic clicks).
  const clickReal = async (text) => { const h = await p.evaluateHandle((t) => { const els = [...document.querySelectorAll('button,div,span,label')].filter((e) => e.textContent.trim() === t && e.getBoundingClientRect().width > 0); els.sort((a, b) => a.textContent.length - b.textContent.length); return els[els.length - 1] ?? null }, text); const el = h.asElement(); if (!el) throw new Error(`No encuentro "${text}"`); await el.click(); await sleep(900) }
  const boxOf = (text, up = 0) => p.evaluate((t, u) => { const els = [...document.querySelectorAll('*')].filter((e) => e.textContent.includes(t)); els.sort((a, b) => a.textContent.length - b.textContent.length); let e = els[0]; for (let i = 0; i < u && e?.parentElement; i++) e = e.parentElement; const r = e?.getBoundingClientRect(); return r ? { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height } : null }, text, up)
  const shot = async (name, clip, width) => {
    await p.screenshot({ path: path.join(RAW, `${name}.png`), clip })
    OUTPUTS[name] = { clip, width }
  }

  await p.goto(`${WEB}/t/${SLUG}/admin/login`); await p.waitForSelector('input'); await sleep(1200)
  const inputs = await p.$$('input')
  await inputs[0].type(`admin@${SLUG}.invalid`); await inputs[1].type(PASSWORD)
  await (await p.$('button[type=submit]')).click(); await sleep(3500)

  // 1 + 2. The card as Apple Wallet and Google Wallet show it (the panel's own preview of the real pass).
  await go('/admin/loyalty'); await btn('Programa'); await p.evaluate(() => [...document.querySelectorAll('button,a')].find((e) => e.textContent.trim() === 'Editar')?.click()); await sleep(1800)
  await shot('wallet-apple', { x: 995, y: 246, width: 284, height: 357 }, 420)
  await clickReal('Android')
  await shot('wallet-google', { x: 995, y: 246, width: 284, height: 480 }, 420)

  // 3. Birthday and last-visit notices (switched on in the form, not saved).
  await p.setViewport({ width: 1360, height: 2400, deviceScaleFactor: 2 })
  await p.evaluate(() => { for (const label of ['Cumpleaños', 'Recordatorio de última visita']) { const l = [...document.querySelectorAll('label')].find((e) => e.textContent.includes(label)); const i = l?.querySelector('input[type=checkbox]'); if (i && !i.checked) i.click() } })
  await sleep(900)
  const cumple = await boxOf('Últimos 30 días', 0)
  const last = await boxOf('Ana, ¡te extrañamos!', 0)
  if (cumple && last) await shot('notices', { x: 268, y: cumple.y - 14, width: 690, height: last.y + last.height + 14 - (cumple.y - 14) }, 760)
  await p.setViewport({ width: 1360, height: 900, deviceScaleFactor: 2 })

  // 4. Campaign with variables, and how many installed cards it will reach.
  await go('/admin/loyalty'); await btn('Campañas')
  await p.evaluate(() => { document.querySelector('textarea')?.focus() })
  await p.keyboard.type('¡Hola {nombre}! Llevas {progreso}. Ven hoy y te regalamos una galleta con tu café.', { delay: 4 })
  await sleep(500)
  await shot('campaigns', { x: 262, y: 170, width: 790, height: 470 }, 760)

  // 5. Cards list with the "installed" badges (iPhone / sin instalar).
  await btn('Tarjetas')
  await shot('cards', { x: 262, y: 110, width: 790, height: 640 }, 760)

  // 6. POS: a card read by phone number joins the sale; the stamp is added when the sale is charged.
  await go('/admin/pos')
  for (const name of ['Latte', 'Croissant']) await p.evaluate((n) => { const els = [...document.querySelectorAll('div,span')].filter((e) => e.textContent.trim().startsWith(n) && e.children.length < 4); els.sort((a, b) => a.textContent.length - b.textContent.length); els[0]?.click() }, name)
  await sleep(800)
  await p.evaluate(() => [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === '🎟')?.click()); await sleep(1200)
  await p.evaluate(() => [...document.querySelectorAll('button')].find((e) => e.textContent.includes('Buscar por celular'))?.click()); await sleep(800)
  const phone = data.cards[1].phone
  const fields = await p.$$('input'); await fields[fields.length - 1].type(phone)
  await btn('Buscar', true); await sleep(1500)
  await clickText('Carlos Ramírez'); await sleep(1500)
  await btn('Cerrar', true); await sleep(1000)
  await shot('pos', { x: 940, y: 20, width: 400, height: 790 }, 440)

  // 7. Sales: the sale paid with a prize (the free product at $0).
  await go('/admin/sales')
  await p.evaluate(() => { [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === 'Ver')?.click() }); await sleep(1500)
  const modal = await boxOf('Detalle de venta', 3)
  await shot('sales', { x: modal.x - 8, y: modal.y - 8, width: modal.width + 16, height: modal.height + 16 }, 480)
  await p.keyboard.press('Escape'); await sleep(500)

  // 8. Approvals.
  await go('/admin/approvals')
  await shot('approvals', { x: 262, y: 20, width: 1080, height: 190 }, 900)

  for (const [name, o] of Object.entries(OUTPUTS)) {
    const input = path.join(RAW, `${name}.png`)
    const img = sharp(input).resize({ width: o.width, withoutEnlargement: true })
    await img.clone().webp({ quality: 78, effort: 5 }).toFile(path.join(OUT, `${name}.webp`))
  }
  const meta = {}
  for (const name of Object.keys(OUTPUTS)) { const m = await sharp(path.join(OUT, `${name}.webp`)).metadata(); meta[name] = { width: m.width, height: m.height } }
  writeFileSync(path.join(RAW, 'sizes.json'), JSON.stringify(meta, null, 2))
  console.log(JSON.stringify(meta))
} finally {
  await browser?.close()
  srv.close()
  await cleanup()
}
