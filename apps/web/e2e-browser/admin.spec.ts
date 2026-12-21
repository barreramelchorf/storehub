import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import type { Browser } from 'puppeteer-core'
import { launchBrowser, newTestPage, loginAs, goto, menuLabels, waitForText, expectSettled, waitForPath, pathOf, clickText, shoot } from './support/browser'

// The 13 sections of the admin menu of a store with POS and Loyalty.
export const SECTIONS = [
  { path: '', heading: 'Dashboard', nav: 'Dashboard' },
  { path: '/pos', heading: 'Punto de Venta', nav: 'Punto de Venta' },
  { path: '/sales', heading: 'Ventas', nav: 'Ventas' },
  { path: '/cash', heading: 'Caja', nav: 'Caja' },
  { path: '/inventory', heading: 'Inventario', nav: 'Inventario' },
  { path: '/campaigns', heading: 'Campañas', nav: 'Campañas' },
  { path: '/loyalty', heading: 'Lealtad', nav: 'Lealtad' },
  { path: '/analytics', heading: 'Analytics', nav: 'Analytics' },
  { path: '/notifications', heading: 'Notificaciones', nav: 'Notificaciones' },
  { path: '/documents', heading: 'Documentos PDF', nav: 'Documentos' },
  { path: '/users', heading: 'Usuarios', nav: 'Usuarios' },
  { path: '/audit', heading: 'Auditoría', nav: 'Auditoría' },
  { path: '/settings', heading: 'Configuración', nav: 'Configuración' },
]

const world = inject('world')
let browser: Browser

beforeAll(async () => { browser = await launchBrowser() })
afterAll(async () => { await browser?.close() })

describe('panel del administrador (tienda con POS y Lealtad)', () => {
  it('entra con usuario y contraseña, ve las 13 secciones y abre cada una desde el menú', async () => {
    const t = await newTestPage(browser)
    try {
      const s = world.full
      await loginAs(t.page, s.slug, s.admin)
      await waitForText(t.page, 'Dashboard')
      const labels = await menuLabels(t.page)
      for (const sec of SECTIONS) {
        expect(labels.filter((l) => l.includes(sec.nav)), `menú: ${sec.nav}`).toHaveLength(1)
      }
      for (const sec of SECTIONS.slice(1)) {
        await clickText(t.page, sec.nav, 'aside nav a')
        await waitForPath(t.page, new RegExp(`/t/${s.slug}/admin${sec.path}$`))
        await waitForText(t.page, sec.heading)
      }
      expect(t.pageErrors).toEqual([])
    } catch (e) { await shoot(t.page, 'admin-menu'); throw e } finally { await t.close() }
  })

  // SEC-014: reloading with an open session must not leave the page on "Cargando…" forever (the query cache must not be
  // cleared when the token first appears after a reload).
  it('recargar cada sección con la sesión abierta no se queda en "Cargando…"', async () => {
    const t = await newTestPage(browser)
    try {
      const s = world.full
      await loginAs(t.page, s.slug, s.admin)
      for (const sec of SECTIONS) {
        await goto(t.page, `/t/${s.slug}/admin${sec.path}`)
        await waitForText(t.page, sec.heading)
        await t.page.reload({ waitUntil: 'networkidle2' })
        await waitForText(t.page, sec.heading)
        await expectSettled(t.page, `recarga de ${sec.nav}`)
        expect(pathOf(t.page), `${sec.nav} no debe mandar a otra parte`).toBe(`/t/${s.slug}/admin${sec.path}`)
      }
      expect(t.pageErrors).toEqual([])
    } catch (e) { await shoot(t.page, 'admin-reload'); throw e } finally { await t.close() }
  })

  it('el administrador ve el campo Descuento en el punto de venta', async () => {
    const t = await newTestPage(browser)
    try {
      const s = world.full
      await loginAs(t.page, s.slug, s.admin)
      await goto(t.page, `/t/${s.slug}/admin/pos`)
      await waitForText(t.page, s.productName!)
      await clickText(t.page, s.productName!, '.card, button')
      // Discount lives under "Más" in the cart header.
      await clickText(t.page, 'Más', 'button')
      await waitForText(t.page, 'Descuento')
    } catch (e) { await shoot(t.page, 'admin-discount'); throw e } finally { await t.close() }
  })
})

