import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import type { Browser } from 'puppeteer-core'
import { launchBrowser, newTestPage, loginAs, goto, typeInto, clickText, waitForText, shoot } from './support/browser'

const world = inject('world')
let browser: Browser

beforeAll(async () => { browser = await launchBrowser() })
afterAll(async () => { await browser?.close() })

// Public sign-up (what a customer does from the QR) on a Loyalty-only store, then the owner finds the card in the panel.
describe('alta de tarjeta de Lealtad', () => {
  it('el cliente crea su tarjeta y el dueño la ve en Tarjetas', async () => {
    const s = world.loyaltyOnly
    const name = `Cliente Web ${Date.now().toString(36)}`
    const customer = await newTestPage(browser, { width: 390, height: 844 })
    try {
      await goto(customer.page, `/t/${s.slug}/loyalty`)
      await typeInto(customer.page, 'input[placeholder="Tu nombre"]', name)
      await typeInto(customer.page, 'input[placeholder="tucorreo@ejemplo.com"]', `cliente@${s.slug}.invalid`)
      await typeInto(customer.page, 'input[placeholder="55 1234 5678"]', '5512345678')
      await clickText(customer.page, 'Crear mi tarjeta', 'button')
      await waitForText(customer.page, `¡Listo, ${name.split(' ')[0]}!`)
      expect(customer.pageErrors).toEqual([])
    } catch (e) { await shoot(customer.page, 'signup-customer'); throw e } finally { await customer.close() }

    const owner = await newTestPage(browser)
    try {
      await loginAs(owner.page, s.slug, s.admin)
      await goto(owner.page, `/t/${s.slug}/admin/loyalty`)
      await clickText(owner.page, 'Tarjetas', 'button')
      await waitForText(owner.page, name)
    } catch (e) { await shoot(owner.page, 'signup-owner'); throw e } finally { await owner.close() }
  })
})
