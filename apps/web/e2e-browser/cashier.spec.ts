import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import type { Browser } from 'puppeteer-core'
import { launchBrowser, newTestPage, loginAs, goto, menuLabels, waitForText, clickText, bodyText, pathOf, sleep, expectSettled, shoot } from './support/browser'

const world = inject('world')
let browser: Browser

beforeAll(async () => { browser = await launchBrowser() })
afterAll(async () => { await browser?.close() })

// The cashier role (sales.create, sales.delete, loyalty.scan) sees the POS, Ventas and the Lealtad scanner, none of the admin sections.
describe('cajero', () => {
  it('solo ve lo que sus permisos permiten', async () => {
    const s = world.full
    const t = await newTestPage(browser)
    try {
      await loginAs(t.page, s.slug, s.cashier!)
      // Lands on the first allowed page: the POS.
      await waitForText(t.page, 'Punto de Venta')
      expect(await menuLabels(t.page)).toEqual([expect.stringContaining('Punto de Venta'), expect.stringContaining('Ventas'), expect.stringContaining('Lealtad')])

      // Lealtad: the scanner and the card search (loyalty.scan); Campañas and Programa need loyalty.manage.
      await clickText(t.page, 'Lealtad', 'aside nav a')
      await waitForText(t.page, 'Escáner')
      const tabs = await t.page.evaluate(() => [...document.querySelectorAll('main button, [role="tab"]')].map((b) => b.textContent ?? ''))
      expect(tabs.some((x) => x.includes('Escáner')), 'pestaña Escáner').toBe(true)
      for (const adminTab of ['Campañas', 'Programa']) {
        expect(tabs.some((x) => x.includes(adminTab)), `pestaña ${adminTab}`).toBe(false)
      }

      // POS: the default cashier can give a discount (sales.discount), up to the store's limit.
      await clickText(t.page, 'Punto de Venta', 'aside nav a')
      await waitForText(t.page, s.productName!)
      await clickText(t.page, s.productName!, '.card, button')
      await clickText(t.page, 'Más', 'button')
      await waitForText(t.page, 'Resta un monto al total')

      // A direct URL to a forbidden section lands somewhere allowed.
      for (const forbidden of ['settings', 'users', 'inventory', 'notifications']) {
        await goto(t.page, `/t/${s.slug}/admin/${forbidden}`)
        await sleep(1000)
        expect(pathOf(t.page), forbidden).not.toContain(`/${forbidden}`)
        expect(await menuLabels(t.page)).toHaveLength(3)
      }
      await expectSettled(t.page, 'cajero tras redirección')
      expect(t.pageErrors).toEqual([])
    } catch (e) { await shoot(t.page, 'cashier'); throw e } finally { await t.close() }
  })

  // SEC-024 / D-3: a cashier whose role lacks sales.discount is not offered the field (the API refuses it too).
  it('sin el permiso de descuento no se le ofrece el descuento', async () => {
    const s = world.full
    const t = await newTestPage(browser)
    try {
      await loginAs(t.page, s.slug, s.cashierNoDiscount!)
      await waitForText(t.page, s.productName!)
      await clickText(t.page, s.productName!, '.card, button')
      await clickText(t.page, 'Más', 'button')
      await waitForText(t.page, 'Acciones de la venta')
      const text = await bodyText(t.page)
      expect(text).toContain('Nota')
      expect(text).not.toContain('Resta un monto al total')
    } catch (e) { await shoot(t.page, 'cashier-no-discount'); throw e } finally { await t.close() }
  })
})
