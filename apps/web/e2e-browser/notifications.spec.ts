import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import type { Browser } from 'puppeteer-core'
import { launchBrowser, newTestPage, loginAs, goto, waitForText, clickText, bodyText, expectSettled, shoot } from './support/browser'
import { openDb } from './support/db'

const world = inject('world')
let browser: Browser

beforeAll(async () => { browser = await launchBrowser() })
afterAll(async () => { await browser?.close() })

describe('Notificaciones', () => {
  it('muestra los tres grupos, un cobro con algo raro, y al marcarlo como visto baja el contador', async () => {
    const s = world.full
    // Same trigger as apps/api/e2e/notifications: the real trigger (a cart unreadable after the charge) needs Point.
    const sql = openDb()
    try {
      const [admin] = await sql`select id from users where email = ${s.admin.email}`
      await sql`insert into audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload)
        values (${s.id}::uuid, ${admin.id}::uuid, 'point_paid_not_registered', 'point_order', ${'ORD-E2E-WEB'}, ${sql.json({ orderId: 'ORD-E2E-WEB', reason: 'invalid_quantities', paidAmount: 123.5 })})`
    } finally { await sql.end() }

    const t = await newTestPage(browser)
    try {
      await loginAs(t.page, s.slug, s.admin)
      await goto(t.page, `/t/${s.slug}/admin/notifications`)
      await waitForText(t.page, 'Por aprobar')
      await waitForText(t.page, /Cobros con algo raro \(1\)/)
      await waitForText(t.page, 'Descuentos de cajeros')

      await clickText(t.page, 'Cobros con algo raro', 'button')
      await waitForText(t.page, 'Se cobró $123.50 en la terminal y la venta no quedó registrada')
      await clickText(t.page, 'Marcar como visto', 'button')
      await t.page.waitForFunction(() => !/Se cobró \$123\.50/.test(document.body.innerText))
      await waitForText(t.page, 'No hay cobros con algo raro.')
      expect(await bodyText(t.page)).not.toMatch(/Cobros con algo raro \(/)

      await clickText(t.page, 'Descuentos de cajeros', 'button')
      await waitForText(t.page, 'No hay descuentos de cajeros.')
      await t.page.reload({ waitUntil: 'networkidle2' })
      await waitForText(t.page, 'Notificaciones')
      await expectSettled(t.page, 'Notificaciones tras recargar')
      expect(t.pageErrors).toEqual([])
    } catch (e) { await shoot(t.page, 'notifications'); throw e } finally { await t.close() }
  })
})
