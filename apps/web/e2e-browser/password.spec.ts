import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import type { Browser } from 'puppeteer-core'
import { launchBrowser, newTestPage, goto, typeInto, clickText, waitForPath, waitForText, bodyText, expectSettled, shoot } from './support/browser'
import { call, must } from './support/api'
import { mustChangePassword, setMustChangePassword } from './support/db'

const world = inject('world')
let browser: Browser

beforeAll(async () => { browser = await launchBrowser() })
afterAll(async () => { await browser?.close() })

const TEMP = 'E2e-Temp-Pass1!'
const NEW = 'Nueva-Clave-9xYz!'

// Cambio obligatorio de contraseña (the server enforces it: every route but change-password answers 403 must_change_password).
// This spec creates its own user WITHOUT clearing the flag; the other specs get users with the flag already cleared.
describe('cambio obligatorio de contraseña', () => {
  it('el usuario nuevo cambia la contraseña, no abre el panel por URL antes de hacerlo y después entra sin quedarse en "Cargando…"', async () => {
    const s = world.full
    const email = `nuevo-${Date.now().toString(36)}@${s.slug}.invalid`
    const login: any = await must('login admin', call('POST', '/api/auth/login', { slug: s.slug, body: { email: s.admin.email, password: s.admin.password } }))
    const auth = { slug: s.slug, token: login.accessToken as string }
    const roles: any[] = await must('roles', call('GET', '/api/admin/roles', auth))
    await must('create user', call('POST', '/api/admin/users', { ...auth, body: { email, password: TEMP, roleId: roles.find((r) => r.name === 'administrador').id } }))
    expect(await mustChangePassword(email), 'el usuario nuevo debe quedar con cambio pendiente').toBe(true)

    const t = await newTestPage(browser)
    try {
      await goto(t.page, `/t/${s.slug}/admin/login`)
      await typeInto(t.page, 'form input[type="text"]', email)
      await typeInto(t.page, 'form input[type="password"]', TEMP)
      await clickText(t.page, 'Entrar', 'button')
      await waitForPath(t.page, /\/change-password$/)
      await waitForText(t.page, 'Cambiar contraseña')

      // By URL the panel stays closed: it always comes back to the change screen.
      for (const p of ['', '/pos', '/users', '/settings', '/loyalty']) {
        await goto(t.page, `/t/${s.slug}/admin${p}`)
        await waitForPath(t.page, /\/change-password$/)
        const text = await bodyText(t.page)
        expect(text, `panel visible en ${p || '/'}`).not.toContain('Cerrar sesión')
      }

      await typeInto(t.page, 'input[autocomplete="new-password"]', NEW, 0)
      await typeInto(t.page, 'input[autocomplete="new-password"]', NEW, 1)
      await clickText(t.page, 'Guardar contraseña', 'button')
      await t.page.waitForFunction(() => !location.pathname.endsWith('/change-password'), { timeout: 20_000 })
      await waitForText(t.page, 'Cerrar sesión')
      await expectSettled(t.page, 'panel tras el cambio')
      expect(await mustChangePassword(email), 'la bandera debe apagarse').toBe(false)

      // With the session open, an admin flags the user again: the next request sends them to the change screen.
      await setMustChangePassword(email, true)
      await t.page.reload({ waitUntil: 'networkidle2' })
      await waitForPath(t.page, /\/change-password$/)
      await waitForText(t.page, 'Cambiar contraseña')
      expect(t.pageErrors).toEqual([])
    } catch (e) { await shoot(t.page, 'password'); throw e } finally { await t.close() }
  })
})
