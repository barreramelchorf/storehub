import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import type { Browser } from 'puppeteer-core'
import { launchBrowser, newTestPage, loginAs, goto, menuLabels, waitForText, clickText, pathOf, bodyText, sleep, expectSettled, shoot } from './support/browser'

const world = inject('world')
let browser: Browser

beforeAll(async () => { browser = await launchBrowser() })
afterAll(async () => { await browser?.close() })

const POS_SECTIONS = ['pos', 'sales', 'cash', 'inventory', 'campaigns', 'analytics', 'notifications', 'documents', 'bulk']

// Two products sold separately: each store must show only what it contracted.
describe('tienda solo de Lealtad', () => {
  it('el menú no trae nada de POS, las secciones de Lealtad abren y recargan, y las URLs de POS no abren', async () => {
    const s = world.loyaltyOnly
    const t = await newTestPage(browser)
    try {
      await loginAs(t.page, s.slug, s.admin)
      await waitForText(t.page, 'Lealtad')
      await expectSettled(t.page, 'inicio de la tienda de Lealtad')
      const labels = (await menuLabels(t.page)).join(' | ')
      for (const pos of ['Punto de Venta', 'Ventas', 'Caja', 'Inventario', 'Campañas', 'Analytics', 'Notificaciones', 'Documentos', 'Dashboard']) {
        expect(labels, `menú de Lealtad sola no debe traer ${pos}`).not.toContain(pos)
      }
      for (const own of ['Lealtad', 'Usuarios', 'Auditoría', 'Configuración']) expect(labels).toContain(own)

      // Every Lealtad tab opens, and the sections reload with the session open.
      await goto(t.page, `/t/${s.slug}/admin/loyalty`)
      for (const tab of ['Escáner', 'Tarjetas', 'Campañas', 'Programa']) {
        await clickText(t.page, tab, 'button')
        await sleep(500)
        await expectSettled(t.page, `pestaña ${tab}`, 600)
      }
      for (const path of ['loyalty', 'users', 'audit', 'settings']) {
        await goto(t.page, `/t/${s.slug}/admin/${path}`)
        await t.page.reload({ waitUntil: 'networkidle2' })
        await expectSettled(t.page, `recarga de ${path}`)
        expect(pathOf(t.page)).toBe(`/t/${s.slug}/admin/${path}`)
      }
      // Normal use of a Loyalty-only store must not touch POS routes (the API answers them 403).
      expect(t.apiErrors, 'la web no debe pedir rutas de POS en una tienda de Lealtad sola').toEqual([])
      // POS pages typed by hand do not open and never show POS screens.
      for (const path of POS_SECTIONS) {
        await goto(t.page, `/t/${s.slug}/admin/${path}`)
        await sleep(1200)
        expect(pathOf(t.page), `/${path} no debe abrir en Lealtad sola`).not.toContain(`/admin/${path}`)
      }
      expect(await bodyText(t.page)).not.toContain('Punto de Venta')
      expect(t.pageErrors).toEqual([])
    } catch (e) { await shoot(t.page, 'products-loyalty-only'); throw e } finally { await t.close() }
  })
})

describe('tienda solo de POS', () => {
  it('el menú no trae Lealtad, las secciones abren y recargan, y /loyalty no abre', async () => {
    const s = world.posOnly
    const t = await newTestPage(browser)
    try {
      await loginAs(t.page, s.slug, s.admin)
      await waitForText(t.page, 'Dashboard')
      const labels = (await menuLabels(t.page)).join(' | ')
      expect(labels).not.toContain('Lealtad')
      for (const own of ['Dashboard', 'Punto de Venta', 'Ventas', 'Caja', 'Inventario', 'Campañas', 'Analytics', 'Notificaciones', 'Documentos', 'Usuarios', 'Auditoría', 'Configuración']) {
        expect(labels, `menú de POS solo: ${own}`).toContain(own)
      }
      for (const path of ['', '/pos', '/sales', '/cash', '/inventory', '/notifications', '/settings']) {
        await goto(t.page, `/t/${s.slug}/admin${path}`)
        await t.page.reload({ waitUntil: 'networkidle2' })
        await expectSettled(t.page, `recarga de ${path || 'dashboard'}`)
        expect(pathOf(t.page)).toBe(`/t/${s.slug}/admin${path}`)
      }
      // The POS has no loyalty card button in the cart.
      await goto(t.page, `/t/${s.slug}/admin/pos`)
      await waitForText(t.page, s.productName!)
      await clickText(t.page, s.productName!, '.card, button')
      expect(await t.page.$('button[aria-label="Agregar tarjeta de lealtad"]')).toBeNull()

      // Normal use of a POS-only store must not touch Loyalty routes.
      expect(t.apiErrors, 'la web no debe pedir rutas de Lealtad en una tienda de POS sola').toEqual([])
      await goto(t.page, `/t/${s.slug}/admin/loyalty`)
      await sleep(1200)
      expect(pathOf(t.page), 'Lealtad no contratada: la URL no debe abrir').not.toContain('/admin/loyalty')

      // The public sign-up page of a store without Loyalty offers no card.
      const pub = await newTestPage(browser)
      try {
        await goto(pub.page, `/t/${s.slug}/loyalty`)
        await sleep(1000)
        expect(await bodyText(pub.page)).not.toContain('Crear mi tarjeta')
      } finally { await pub.close() }
      expect(t.pageErrors).toEqual([])
    } catch (e) { await shoot(t.page, 'products-pos-only'); throw e } finally { await t.close() }
  })
})
