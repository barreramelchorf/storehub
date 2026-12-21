import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import type { Browser, Page } from 'puppeteer-core'
import { launchBrowser, newTestPage, loginAs, loginInPlace, waitForText, waitForPath, clickText, sleep, shoot } from './support/browser'

const world = inject('world')
let browser: Browser

beforeAll(async () => { browser = await launchBrowser() })
afterAll(async () => { await browser?.close() })

/** From now on, records on `window.__leaked` every text of `window.__markers` that ever shows on screen (checked every 40 ms, across client-side navigation). */
async function watchForLeaks(page: Page) {
  await page.evaluateOnNewDocument(() => {
    const w = window as any
    w.__markers = []
    w.__leaked = []
    setInterval(() => {
      const text = document.body?.innerText ?? ''
      for (const m of w.__markers) if (text.includes(m) && !w.__leaked.includes(m)) w.__leaked.push(m)
    }, 40)
  })
}
const setMarkers = (page: Page, markers: string[]) => page.evaluate((m) => { (window as any).__markers = m }, markers)
const clearLeaks = (page: Page) => page.evaluate(() => { (window as any).__leaked = [] })
const leaked = (page: Page) => page.evaluate(() => (window as any).__leaked as string[])
const logout = async (page: Page) => { await clickText(page, 'Cerrar sesión', 'button,a'); await waitForPath(page, /\/login$/) }

/** Client-side navigation through the app's own router (no reload, so the in-memory query cache survives). */
const routerPush = (page: Page, path: string) => page.evaluate((p) => (window as any).next.router.push(p), path)
const slowAdminReads = (t: { addRule: Function }) =>
  t.addRule({
    match: (r: any) => r.method() === 'GET' && /^\/api\/(admin|public\/info)/.test(new URL(r.url()).pathname),
    handle: async (r: any) => { await sleep(3000); await r.continue() },
  })

// SEC-014: the query cache belongs to one identity. After a logout, the next user in the same tab (no reload) must never see
// the previous user's data, not even while their own data is still loading.
describe('cambio de usuario en el mismo navegador (SEC-014)', () => {
  it('otra tienda: con respuestas lentas nunca aparece el producto de la primera', async () => {
    const first = world.full
    const second = world.posOnly
    const t = await newTestPage(browser)
    try {
      await watchForLeaks(t.page)
      await loginAs(t.page, first.slug, first.admin)
      await clickText(t.page, 'Inventario', 'aside nav a')
      await waitForText(t.page, first.productName!)
      // The product (page data) and the store name (menu header, from the store's config that the layout keeps in the same cache).
      await setMarkers(t.page, [first.productName!, 'E2E Web full'])

      await logout(t.page)
      await clearLeaks(t.page) // the first user's own screen is on display until the logout finishes: that is not a leak
      slowAdminReads(t)
      await routerPush(t.page, `/t/${second.slug}/admin/login`)
      await waitForPath(t.page, new RegExp(`/t/${second.slug}/admin/login$`))
      await loginInPlace(t.page, second.admin)
      await clickText(t.page, 'Inventario', 'aside nav a')
      await sleep(1500) // inside the 3 s delay: only a loading state may show
      expect(await leaked(t.page), 'datos de la primera tienda visibles mientras carga la segunda').toEqual([])
      await waitForText(t.page, second.productName!, 20_000)
      await waitForText(t.page, 'E2E Web pos')
      expect(await leaked(t.page)).toEqual([])
    } catch (e) { await shoot(t.page, 'identity-cross-store'); throw e } finally { await t.close() }
  })

  it('misma tienda: otro administrador no ve lo del primero mientras llega lo suyo', async () => {
    const s = world.full
    const MARKER_A = 'PRODUCTO_SECRETO_DE_A'
    const MARKER_B = 'PRODUCTO_PROPIO_DE_B'
    const payload = (marker: string) => ({
      summary: { totalSales: 0, totalTransactions: 0, avgTicket: 0 },
      previousPeriod: { totalSales: 0 },
      salesByDay: [],
      // The dashboard prints low-stock product names: a unique name proves whose data is on screen.
      lowStock: [{ id: 'low-1', name: marker, stock: 1, minStock: 2 }],
    })
    let who: 'a' | 'b' = 'a'
    const t = await newTestPage(browser)
    try {
      await watchForLeaks(t.page)
      t.addRule({
        match: (r) => new URL(r.url()).pathname === '/api/admin/analytics',
        handle: async (r) => {
          if (who === 'b') await sleep(3000)
          await r.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(payload(who === 'a' ? MARKER_A : MARKER_B)) })
        },
      })
      await loginAs(t.page, s.slug, s.admin)
      await waitForText(t.page, MARKER_A)
      await setMarkers(t.page, [MARKER_A])

      await logout(t.page)
      await clearLeaks(t.page)
      who = 'b'
      await loginInPlace(t.page, s.admin2!)
      await sleep(1500)
      expect(await leaked(t.page), 'datos del primer administrador visibles mientras carga el segundo').toEqual([])
      await waitForText(t.page, MARKER_B, 20_000)
      expect(await leaked(t.page)).toEqual([])
    } catch (e) { await shoot(t.page, 'identity-same-store'); throw e } finally { await t.close() }
  })
})
