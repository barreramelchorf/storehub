import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import type { Browser } from 'puppeteer-core'
import { launchBrowser, newTestPage, loginAs, goto, waitForText, clickText, bodyText, expectSettled, shoot } from './support/browser'
import { openDb } from './support/db'

const world = inject('world')
let browser: Browser

beforeAll(async () => { browser = await launchBrowser() })
afterAll(async () => { await browser?.close() })

describe('Notificaciones', () => {
  it('muestra los tres grupos, un cobro anormal, y al marcarlo como visto baja el contador', async () => {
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
      await waitForText(t.page, /Cobros anormales \(1\)/)
      await waitForText(t.page, 'Descuentos de cajeros')

      await clickText(t.page, 'Cobros anormales', 'button')
      // No frozen order for this row (legacy flow): no button, the text tells what to register by hand.
      await waitForText(t.page, 'Cobro de $123.50 sin venta registrada')
      await clickText(t.page, 'Marcar como visto', 'button')
      await t.page.waitForFunction(() => !/Cobro de \$123\.50/.test(document.body.innerText))
      await waitForText(t.page, 'No hay cobros anormales.')
      expect(await bodyText(t.page)).not.toMatch(/Cobros anormales \(/)

      await clickText(t.page, 'Descuentos de cajeros', 'button')
      await waitForText(t.page, 'No hay descuentos de cajeros.')
      await t.page.reload({ waitUntil: 'networkidle2' })
      await waitForText(t.page, 'Notificaciones')
      await expectSettled(t.page, 'Notificaciones tras recargar')
      expect(t.pageErrors).toEqual([])
    } catch (e) { await shoot(t.page, 'notifications'); throw e } finally { await t.close() }
  })
})
