// Browser pass for scheduled campaigns (.kiro/specs/loyalty-scheduled-campaigns.md), against the local Docker Compose stack
// with the PRODUCTION images (API, worker and web; web with NEXT_PUBLIC_API_URL = the proxy origin below).
//
//   npm i --prefix /tmp/pptr puppeteer-core            # once, outside the repo
//   COMPOSE_PROJECT_NAME=… API_URL=http://localhost:44173 WEB_UPSTREAM_PORT=44174 PROXY_PORT=44175 \
//     node scripts/browser-loyalty-scheduled-campaigns.mjs          # from the repo root
//
// One origin through a small proxy (/api/* -> API, the rest -> web). It creates its own store (slug e2e-sched-*, cards
// @loyalty-test.invalid) and deletes it at the end. Only runs against localhost. The whole Campañas flow runs twice:
// desktop (1280 px) and phone (390 px): schedule, edit, cancel, "already started", send now, reload, no sideways scroll;
// then a cashier on the phone does not see Campañas. Time passes by moving rows in the database (the worker sends them).
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import http from 'node:http'

const require = createRequire(`${process.env.PPTR_DIR ?? '/tmp/pptr'}/`)
const puppeteer = require('puppeteer-core')

const PROXY_PORT = Number(process.env.PROXY_PORT ?? 43315)
const WEB = `http://localhost:${PROXY_PORT}`
const WEB_UPSTREAM = Number(process.env.WEB_UPSTREAM_PORT ?? 3000)
const API = process.env.API_URL ?? 'http://localhost:3001'
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
const SHOTS = process.env.SHOTS_DIR ?? '/tmp/sched-browser'
const TZ = process.env.NEXT_PUBLIC_TIMEZONE ?? 'America/Mexico_City'
const PASSWORD = 'E2e-Test-Pass1!'
const slug = `e2e-sched-${Date.now().toString(36)}`
for (const u of [WEB, API]) if (!['localhost', '127.0.0.1'].includes(new URL(u).hostname)) throw new Error('Solo localhost')
mkdirSync(SHOTS, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const psql = (q) => execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'storehub', '-At', '-c', q], { encoding: 'utf8' }).trim()
const ymd = (daysAhead) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + daysAhead * 86_400_000))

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
  throw new Error(`No apareció ${re} (texto actual: ${(await text(p)).replace(/\s+/g, ' ').slice(-400)})`)
}
async function waitGone(p, re, timeout = 12000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) { if (!re.test(await text(p))) return; await sleep(200) }
  throw new Error(`Sigue apareciendo ${re}`)
}
const tid = (id) => `[data-testid="${id}"]`
const clickBy = async (p, selector, label) => {
  const ok = await p.evaluate((s, l) => { const b = [...document.querySelectorAll(s)].find((e) => !l || e.textContent.trim() === l); if (!b || b.disabled) return false; b.click(); return true }, selector, label ?? null)
  check(ok, `No se pudo tocar ${selector}${label ? ` "${label}"` : ''}`)
}
// React-controlled inputs: set the value through the native setter and fire the input event.
const setValue = (p, sel, value) => p.evaluate((s, v) => {
  const el = document.querySelector(s)
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, v)
  el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }))
}, sel, value)

// ── Native date/time inputs (the phone's own pickers). Values are set the way React sees a real change. ──
const pickDate = (p, d) => setValue(p, tid('campaign-date'), d)
const pickTime = (p, hhmm) => setValue(p, tid('campaign-time'), hhmm)
const dateValue = (p) => p.$eval(tid('campaign-date'), (e) => e.value)
const timeValue = (p) => p.$eval(tid('campaign-time'), (e) => e.value)
const pressed = (p) => p.$$eval(tid('campaign-quick'), (bs) => bs.filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent.trim()))
/** Store wall clock (date, HH:MM) of an instant, same zone as the page. */
const wall = (ms) => { const o = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value])); return { date: `${o.year}-${o.month}-${o.day}`, time: `${o.hour}:${o.minute}` } }
const noSidewaysScroll = async (p, label) => {
  const [sw, iw] = await p.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth])
  check(sw <= iw + 1, `${label}: scroll horizontal (${sw} > ${iw})`)
}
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
async function openCampaigns(p) {
  await p.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle0' })
  await p.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.includes('Campañas')), { timeout: 15000 })
  const ok = await p.evaluate(() => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent.includes('Campañas')); if (!b) return false; b.click(); return true })
  check(ok, 'Pestaña Campañas no encontrada')
  await p.waitForSelector(tid('campaign-form'), { timeout: 15000 })
}
const rows = (p, id) => p.evaluate((s) => [...document.querySelectorAll(s)].map((e) => e.innerText.replace(/\s+/g, ' ').trim()), tid(id))

// Tap a button inside the scheduled item that contains `label` (the list also holds the other run's campaigns).
const clickIn = (p, label, testId) => p.evaluate((l, id) => {
  const it = [...document.querySelectorAll('[data-testid="campaign-scheduled-item"]')].find((e) => e.innerText.includes(l))
  const b = it?.querySelector(`[data-testid="${id}"]`); if (!b) return false; b.click(); return true
}, label, testId).then((ok) => check(ok, `No hay ${testId} en la campaña "${label}"`))
async function waitRow(p, id, pred, what, timeout = 15000) {
  const t0 = Date.now(); let last = []
  while (Date.now() - t0 < timeout) { last = await rows(p, id); if (last.some(pred)) return last; await sleep(200) }
  throw new Error(`${what}: ${JSON.stringify(last)}`)
}

// ─── Setup ──────────────────────────────────────────────────────────────────
const srv = await startProxy()
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] })
let tenantId = ''
try {
  const created = await api('POST', '/api/platform/tenants', { platform: true, body: { name: 'E2E Programadas', slug, adminEmail: `admin@${slug}.invalid`, adminPassword: PASSWORD } })
  tenantId = created.body.tenant.id
  await api('PUT', `/api/platform/tenants/${tenantId}`, { platform: true, body: { loyaltyEnabled: true } })
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const adminToken = (await api('POST', '/api/auth/login', { body: { email: `admin@${slug}.invalid`, password: PASSWORD } })).body.accessToken
  const roles = await api('GET', '/api/admin/roles', { token: adminToken })
  await api('POST', '/api/admin/users', { token: adminToken, body: { email: `cajero@${slug}.invalid`, password: PASSWORD, roleId: roles.body.find((r) => r.name === 'cajero').id } })
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const program = (await api('POST', '/api/admin/loyalty/programs', { token: adminToken, body: { name: 'Sellos', pointsPerVisit: 1, welcomePoints: 0, maxScansPerDay: 5, rewardThreshold: 5, rewardDescription: 'Café gratis' } })).body.id
  for (let i = 0; i < 3; i++) {
    const id = psql(`insert into loyalty_cards (tenant_id, program_id, customer_name, customer_email, serial_number, member_code, auth_token, points)
      values ('${tenantId}', '${program}', 'Cliente ${i}', 'c${i}-${Date.now()}@loyalty-test.invalid', gen_random_uuid()::text, upper(substr(md5(random()::text), 1, 8)), md5(random()::text), 0) returning id`).split('\n')[0]
    psql(`insert into apple_pass_registrations (card_id, device_library_id, push_token) values ('${id}', 'dev-${i}-${Date.now()}', 'tok-${i}-${Date.now()}')`)
  }
  console.log(`Tienda ${slug}`)

  // The same flow on desktop and on a 390 px phone. `day` keeps the two runs from sitting within an hour of each other.
  for (const [label, mobile, day] of [['escritorio', false, 5], ['celular 390 px', true, 9]].filter(([l]) => !process.env.ONLY || l.startsWith(process.env.ONLY))) {
    const p = await newPage(browser, { mobile })
    await login(p, `admin@${slug}.invalid`)
    const msg = `Oferta e2e ${label}`
    const date = ymd(day)

    await test(`${label}: la pantalla trae "Enviar ahora" y "Programar"; sin programar no hay fecha`, async () => {
      await openCampaigns(p)
      await p.waitForSelector(tid('campaign-mode-later'))
      check((await p.$(tid('campaign-date'))) === null, 'la fecha se ve sin elegir Programar')
      await waitText(p, /Se enviará a 3 de 3 tarjetas/)
      await noSidewaysScroll(p, label)
      await p.screenshot({ path: `${SHOTS}/${label}-1-ahora.png` })
    })

    await test(`${label}: Programar pide fecha y hora; el aviso dice "hoy llegaría" sin prometer`, async () => {
      const t0 = Date.now()
      await clickBy(p, tid('campaign-mode-later'))
      await p.waitForSelector(tid('campaign-date'))
      // prefilled with the store's clock + 10 min rounded up to 5 (10 to 15 min ahead; the date rolls over after 23:50)
      const lo = Math.ceil((t0 + 600_000) / 300_000) * 300_000
      const got = { date: await dateValue(p), time: await timeValue(p) }
      check([wall(lo), wall(lo + 300_000)].some((w) => w.date === got.date && w.time === got.time), `prellenado ${JSON.stringify(got)}, esperado ${JSON.stringify(wall(lo))}`)
      check((await pressed(p)).length === 0, 'un atajo sale marcado sin tocarlo')
      check((await p.$(tid('campaign-date-help'))) === null, 'el prellenado marca error')
      // switching to "Enviar ahora" and back keeps what was there
      await pickTime(p, '03:00'); await clickBy(p, tid('campaign-mode-now')); await clickBy(p, tid('campaign-mode-later'))
      check((await timeValue(p)) === '03:00', 'volver a Programar borró la hora elegida')
      await waitText(p, /Hoy llegaría a 3 de 3 tarjetas/)
      await waitText(p, /El número final se calcula al enviar/)
      check(!/Se envía entre las/.test(await text(p)), 'quedó la línea del horario')
      await p.type(tid('campaign-message'), msg)
      await pickDate(p, date)
      await pickTime(p, '03:00')
      await sleep(300)
      check((await p.$(tid('campaign-date-help'))) === null, 'la madrugada se marca como error')
      check(!(await p.$eval(tid('campaign-submit'), (b) => b.disabled)), 'el botón está bloqueado con 03:00')
      // the native calendar blocks days outside today .. today + 90
      const lim = await p.$eval(tid('campaign-date'), (e) => [e.min, e.max])
      check(lim[0] === ymd(0) && lim[1] === ymd(90), `límites de fecha ${lim}, esperado ${ymd(0)}..${ymd(90)}`)
      check((await p.$eval(tid('campaign-time'), (e) => e.step)) === '300', 'la hora no va de 5 en 5')
      await pickDate(p, ymd(0))
      await pickTime(p, '00:00')
      await waitText(p, /Elige una hora al menos 5 minutos después de ahora\./)
      check(await p.$eval(tid('campaign-submit'), (b) => b.disabled), 'el botón sigue activo con una hora que ya pasó')
      await noSidewaysScroll(p, label)
      await p.screenshot({ path: `${SHOTS}/${label}-2-programar.png` })
    })

    await test(`${label}: los atajos llenan fecha y hora y quedan marcados; un cambio a mano los desmarca`, async () => {
      const labels = await p.$$eval(tid('campaign-quick'), (bs) => bs.map((b) => b.textContent.trim()))
      check(labels.join('|') === 'En 1 hora|Mañana 9:00|Mañana 13:00', `atajos: ${labels}`)
      const small = await p.$$eval(tid('campaign-quick'), (bs) => bs.filter((b) => b.getBoundingClientRect().height < 44).length)
      check(small === 0, 'un atajo mide menos de 44 px')
      await clickBy(p, tid('campaign-quick'), 'Mañana 9:00'); await sleep(200)
      check((await timeValue(p)) === '09:00' && (await dateValue(p)) === ymd(1), 'Mañana 9:00 no llenó fecha y hora')
      check((await pressed(p)).join() === 'Mañana 9:00', `marcado: ${await pressed(p)}`)
      await clickBy(p, tid('campaign-quick'), 'Mañana 13:00'); await sleep(200)
      check((await timeValue(p)) === '13:00', 'Mañana 13:00 no puso la hora')
      check((await pressed(p)).join() === 'Mañana 13:00', `marcado: ${await pressed(p)}`)
      await clickBy(p, tid('campaign-quick'), 'En 1 hora'); await sleep(300)
      const t = await timeValue(p); check(/^\d\d:\d[05]$/.test(t), `En 1 hora puso ${t}`)
      check(!(await p.$eval(tid('campaign-submit'), (b) => b.disabled)), 'En 1 hora deja el botón bloqueado')
      check((await p.$(tid('campaign-date-help'))) === null, 'En 1 hora marca error')
      await p.screenshot({ path: `${SHOTS}/${label}-2b-atajo.png` })
      await pickTime(p, '18:00'); await sleep(200)
      check((await pressed(p)).length === 0, 'cambiar la hora a mano no desmarcó el atajo')
      await noSidewaysScroll(p, label)
    })

    await test(`${label}: programa para 12:00 de la tienda; aparece en "Programadas" con su fecha; se guarda en UTC`, async () => {
      await pickDate(p, date)
      await pickTime(p, '12:00')
      await sleep(300)
      await clickBy(p, tid('campaign-submit'))
      await waitRow(p, 'campaign-scheduled-item', (t) => t.includes(msg) && /Sale el .*12:00/.test(t), 'no aparece con su hora')
      const [r] = psql(`select to_char(scheduled_at, 'YYYY-MM-DD HH24:MI'), status from loyalty_campaigns where tenant_id = '${tenantId}' and message = '${msg}'`).split('\n')
      // 12:00 in the store's zone, as the same Intl conversion the page uses
      const expected = new Date(`${date}T12:00:00Z`)
      const offsetMin = (() => { const f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(expected).map((x) => [x.type, x.value]); const o = Object.fromEntries(f); return (Date.UTC(o.year, o.month - 1, o.day, o.hour, o.minute) - expected.getTime()) / 60000 })()
      const utc = new Date(expected.getTime() - offsetMin * 60000).toISOString().slice(0, 16).replace('T', ' ')
      check(r === `${utc}|scheduled`, `en la base: ${r}, esperado ${utc}|scheduled`)
      check(!/Cargando/.test(await text(p)), 'se quedó cargando')
      await noSidewaysScroll(p, label)
      await p.screenshot({ path: `${SHOTS}/${label}-3-programada.png` })
    })

    await test(`${label}: editar cambia mensaje y hora; recarga la lista`, async () => {
      await clickIn(p, msg, 'campaign-edit')
      await waitText(p, /Editar oferta programada/)
      check((await p.$eval(tid('campaign-message'), (e) => e.value)) === msg, 'el mensaje no viene cargado')
      check((await timeValue(p)) === '12:00', 'la hora no viene cargada')
      check((await dateValue(p)) === date, 'la fecha no viene cargada')
      check((await pressed(p)).length === 0, 'al editar sale un atajo marcado')
      check((await p.$(tid('campaign-mode-later'))) === null, 'al editar no debe verse el selector ahora/programar')
      await p.click(tid('campaign-message'), { clickCount: 3 })
      await setValue(p, tid('campaign-message'), `${msg} editada`)
      await pickTime(p, '13:30')
      await sleep(300)
      await p.screenshot({ path: `${SHOTS}/${label}-4-editar.png` })
      await clickBy(p, tid('campaign-submit'))
      await waitRow(p, 'campaign-scheduled-item', (t) => t.includes(`${msg} editada`) && /13:30/.test(t), 'no se actualizó')
      check(!/Editar oferta programada/.test(await text(p)), 'el formulario sigue en modo edición')
    })

    await test(`${label}: cancelar pide confirmación; "Volver" no cancela; confirmar la mueve al historial como Cancelada`, async () => {
      await clickIn(p, `${msg} editada`, 'campaign-cancel')
      await waitText(p, /No se enviará la oferta del/)
      await clickBy(p, 'button', 'Volver')
      await sleep(300)
      check((await rows(p, 'campaign-scheduled-item')).some((t) => t.includes(`${msg} editada`)), 'Volver canceló la campaña')
      await clickIn(p, `${msg} editada`, 'campaign-cancel')
      await waitText(p, /No se enviará la oferta del/)
      await clickBy(p, 'button', 'Cancelar oferta')
      await waitRow(p, 'campaign-history-item', (t) => t.includes(`${msg} editada`) && /Cancelada/.test(t), 'historial')
      check(psql(`select status || '|' || cancel_reason from loyalty_campaigns where tenant_id = '${tenantId}' and message = '${msg} editada'`) === 'cancelled|owner', 'estado en la base')
      await p.screenshot({ path: `${SHOTS}/${label}-5-cancelada.png` })
    })

    await test(`${label}: si ya empezó a enviarse, editar y cancelar lo dicen claro y corto`, async () => {
      const m2 = `Empezada ${label}`
      await clickBy(p, tid('campaign-mode-later'))
      await p.type(tid('campaign-message'), m2)
      await pickDate(p, ymd(day + 1)); await pickTime(p, '10:00'); await sleep(300)
      await clickBy(p, tid('campaign-submit'))
      await waitRow(p, 'campaign-scheduled-item', (t) => t.includes(m2), 'm2')
      // edit: the worker takes it while the form is open
      await clickIn(p, m2, 'campaign-edit')
      await waitText(p, /Editar oferta programada/)
      psql(`update loyalty_campaigns set status = 'sending' where tenant_id = '${tenantId}' and message = '${m2}'`)
      await clickBy(p, tid('campaign-submit'))
      await waitText(p, /Esta campaña ya empezó a enviarse; no se puede editar\./)
      await clickBy(p, tid('campaign-edit-cancel'))
      psql(`update loyalty_campaigns set status = 'sent' where tenant_id = '${tenantId}' and message = '${m2}'`)
      // cancel: same, the dialog is open when the worker takes it
      const m3 = `Cancelar tarde ${label}`
      await clickBy(p, tid('campaign-mode-later'))
      await p.type(tid('campaign-message'), m3)
      await pickDate(p, ymd(day + 3)); await pickTime(p, '10:00'); await sleep(300)
      await clickBy(p, tid('campaign-submit'))
      await waitRow(p, 'campaign-scheduled-item', (t) => t.includes(m3), 'm3')
      await clickIn(p, m3, 'campaign-cancel')
      await waitText(p, /No se enviará la oferta del/)
      psql(`update loyalty_campaigns set status = 'sending' where tenant_id = '${tenantId}' and message = '${m3}'`)
      if (process.env.DEBUG_CANCEL) p.on('response', async (r) => { if (r.url().includes('/cancel')) console.log('cancel ->', r.status(), (await r.text()).slice(0, 200)) })
      await clickBy(p, 'button', 'Cancelar oferta')
      await waitText(p, /Esta campaña ya empezó a enviarse; no se puede cancelar\./)
      await waitRow(p, 'campaign-history-item', (t) => t.includes(m3), 'm3 sale de Programadas')
      await p.screenshot({ path: `${SHOTS}/${label}-6-empezada.png` })
      psql(`update loyalty_campaigns set status = 'sent' where tenant_id = '${tenantId}' and message = '${m3}'`)
    })

    await test(`${label}: dos ofertas con menos de una hora: el segundo intento muestra el motivo`, async () => {
      const a = `Choque A ${label}`, b = `Choque B ${label}`
      const d = ymd(day + 5)
      await clickBy(p, tid('campaign-mode-later'))
      await p.type(tid('campaign-message'), a)
      await pickDate(p, d); await pickTime(p, '16:00'); await sleep(300)
      await clickBy(p, tid('campaign-submit'))
      await waitRow(p, 'campaign-scheduled-item', (t) => t.includes(a), 'a')
      await clickBy(p, tid('campaign-mode-later'))
      await p.type(tid('campaign-message'), b)
      await pickDate(p, d); await pickTime(p, '16:30'); await sleep(300)
      await clickBy(p, tid('campaign-submit'))
      await waitText(p, /Ya hay otra oferta de este programa el .* a las 16:00\. Deja al menos 1 hora entre una y otra\./)
      await p.screenshot({ path: `${SHOTS}/${label}-7-choque.png` })
      await noSidewaysScroll(p, label)
      // clean the form for the next step
      await p.evaluate((sel) => { const el = document.querySelector(sel); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true })) }, tid('campaign-message'))
    })

    await test(`${label}: "Enviar ahora" sigue igual: llega al historial y el worker la marca Enviada`, async () => {
      // earlier steps left scheduled campaigns far away (days), none within the next hour
      await clickBy(p, tid('campaign-mode-now'))
      await p.type(tid('campaign-message'), `Ahora ${label}`)
      check((await p.$eval(tid('campaign-submit'), (b) => b.textContent)) === 'Enviar oferta', 'el botón no dice "Enviar oferta"')
      await clickBy(p, tid('campaign-submit'))
      await waitRow(p, 'campaign-history-item', (t) => t.includes(`Ahora ${label}`) && /Enviada/.test(t) && /3\/3 enviadas/.test(t), 'historial', 40000)
      await noSidewaysScroll(p, label)
    })

    await test(`${label}: recargar con la sesión abierta no se queda en "Cargando..." y las programadas siguen ahí`, async () => {
      await p.reload({ waitUntil: 'networkidle0' })
      await openCampaigns(p)
      check(!/Cargando/.test(await text(p)), 'Cargando…')
      await waitRow(p, 'campaign-scheduled-item', (t) => t.includes(`Choque A ${label}`), 'la programada no aparece tras recargar')
    })
    await p.browserContext().close()
  }

  // ── El cajero en celular no ve ni toca campañas ──────────────────────────
  const cashier = await newPage(browser, { mobile: true })
  await login(cashier, `cajero@${slug}.invalid`)
  await test('cajero: en Lealtad no hay pestaña Campañas y la API se las niega', async () => {
    await cashier.goto(`${WEB}/t/${slug}/admin/loyalty`, { waitUntil: 'networkidle0' })
    const tabs = await cashier.evaluate(() => [...document.querySelectorAll('button')].map((b) => b.textContent.trim()))
    check(!tabs.some((b) => /Campañas/.test(b)), `el cajero ve ${tabs}`)
    const status = await cashier.evaluate(async (slug) => {
      const store = JSON.parse(localStorage.getItem(Object.keys(localStorage).find((k) => k.includes(slug)) ?? '{}') ?? '{}')
      const token = store?.state?.token
      const r = await fetch('/api/admin/loyalty/campaigns', { headers: { authorization: `Bearer ${token}`, 'x-tenant-slug': slug } })
      return r.status
    }, slug)
    check([401, 403].includes(status), `la API respondió ${status}`)
  })
  await cashier.browserContext().close()
} catch (e) {
  console.error('Error de la corrida:', e)
  results.push({ name: 'corrida', ok: false, error: String(e) })
} finally {
  if (tenantId) {
    try {
      psql(`delete from loyalty_campaigns where tenant_id = '${tenantId}'`)
      psql(`delete from tenants where id = '${tenantId}'`)
    } catch (e) { console.error('No se pudo limpiar la tienda', e) }
  }
  await browser.close(); srv.close()
}
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} pruebas ok; errores de página: ${pageErrors.length}`)
for (const e of pageErrors) console.log('  página:', e)
process.exit(failed.length || pageErrors.length ? 1 : 0)
