// Browser launch and page helpers (puppeteer-core + the pinned Chrome for Testing).
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import puppeteer, { type Browser, type Page, type HTTPRequest } from 'puppeteer-core'
import { Browser as BrowserName, install, computeExecutablePath, detectBrowserPlatform } from '@puppeteer/browsers'
import { CHROME_BUILD_ID } from '../browser-version'
import { WEB_URL, isLocalHost } from './env'

const CACHE_DIR = process.env.E2E_BROWSER_CACHE ?? join(homedir(), '.cache', 'storehub-e2e-browsers')

/** Path of the pinned Chrome, downloaded on first use (about 150 MB, kept in ~/.cache). */
export async function ensureChrome(): Promise<string> {
  if (process.env.E2E_CHROME_PATH) {
    console.warn(`[browser-e2e] using E2E_CHROME_PATH (${process.env.E2E_CHROME_PATH}), not the pinned Chrome ${CHROME_BUILD_ID}`)
    return process.env.E2E_CHROME_PATH
  }
  const platform = detectBrowserPlatform()
  if (!platform) throw new Error('No Chrome for Testing build for this platform: set E2E_CHROME_PATH.')
  const executablePath = computeExecutablePath({ browser: BrowserName.CHROME, buildId: CHROME_BUILD_ID, cacheDir: CACHE_DIR })
  if (existsSync(executablePath)) return executablePath
  console.log(`[browser-e2e] downloading Chrome for Testing ${CHROME_BUILD_ID} to ${CACHE_DIR}`)
  return (await install({ browser: BrowserName.CHROME, buildId: CHROME_BUILD_ID, cacheDir: CACHE_DIR })).executablePath
}

export async function launchBrowser(): Promise<Browser> {
  return puppeteer.launch({ executablePath: await ensureChrome(), headless: true, args: ['--no-first-run', '--no-default-browser-check'] })
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A request rule: first match wins. `handle` must answer the request (continue / respond / abort). */
export interface Rule {
  match: (req: HTTPRequest) => boolean
  handle: (req: HTTPRequest) => Promise<void> | void
}

export interface TestPage {
  page: Page
  /** Rules are checked in order, newest first. */
  addRule: (rule: Rule) => void
  /** Browser-side problems seen so far: uncaught page errors. */
  pageErrors: string[]
  /** Admin API answers with status >= 400 (4xx/5xx), as `status METHOD path`. */
  apiErrors: string[]
}

/**
 * One page in its own browser context (own cookies and storage). Every request goes through one handler that refuses
 * anything that is not local (a bug or a stray link can never reach a real site), then applies the test's rules.
 */
export async function newTestPage(browser: Browser, opts: { width?: number; height?: number } = {}): Promise<TestPage & { close: () => Promise<void> }> {
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  await page.setViewport({ width: opts.width ?? 1280, height: opts.height ?? 900 })
  page.setDefaultTimeout(15_000)
  const rules: Rule[] = []
  const pageErrors: string[] = []
  const apiErrors: string[] = []
  await page.setRequestInterception(true)
  page.on('request', async (req) => {
    if (req.isInterceptResolutionHandled()) return
    try {
      const url = new URL(req.url())
      const web = new URL(WEB_URL)
      const scheme = url.protocol
      const allowed = scheme === 'data:' || scheme === 'blob:' || scheme === 'about:' || isLocalHost(url.hostname) || url.hostname.endsWith('.localhost') || url.hostname === web.hostname
      const rule = rules.find((r) => r.match(req))
      if (rule) return void (await rule.handle(req))
      if (!allowed) return void (await req.abort('blockedbyclient'))
      await req.continue()
    } catch { /* the page navigated away while the request was answered */ }
  })
  page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 200)))
  page.on('response', (r) => {
    const u = new URL(r.url())
    if (u.pathname.startsWith('/api/admin/') && r.status() >= 400) apiErrors.push(`${r.status()} ${r.request().method()} ${u.pathname}`)
  })
  return { page, addRule: (rule) => void rules.unshift(rule), pageErrors, apiErrors, close: () => context.close() }
}

// ---- Interaction helpers (plain DOM, no selectors tied to styling) ----

export const bodyText = (page: Page) => page.evaluate(() => document.body.innerText)

/** Waits until the page text contains `needle` (string, case-insensitive) or matches the RegExp. */
export async function waitForText(page: Page, needle: string | RegExp, timeout = 15_000) {
  const source = needle instanceof RegExp ? needle.source : needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const flags = needle instanceof RegExp ? needle.flags : 'i'
  try {
    await page.waitForFunction((s, f) => new RegExp(s, f).test(document.body.innerText), { timeout }, source, flags)
  } catch {
    throw new Error(`Text ${needle} did not appear on ${new URL(page.url()).pathname}. Page says: ${(await bodyText(page)).replace(/\s+/g, ' ').slice(0, 300)}`)
  }
}

/** Clicks the first visible, enabled element matching `selector` whose text contains `label`. */
export async function clickText(page: Page, label: string, selector = 'button,a') {
  const ok = await page.evaluate((l, s) => {
    const el = [...document.querySelectorAll<HTMLElement>(s)].find(
      (e) => e.textContent?.replace(/\s+/g, ' ').includes(l) && !(e as HTMLButtonElement).disabled && e.offsetParent !== null,
    )
    if (!el) return false
    el.click()
    return true
  }, label, selector)
  if (!ok) throw new Error(`No clickable <${selector}> with "${label}" on ${new URL(page.url()).pathname}. Page says: ${(await bodyText(page)).replace(/\s+/g, ' ').slice(0, 300)}`)
}

/** Clears the field and types with real key events (React sees them). */
export async function typeInto(page: Page, selector: string, value: string, index = 0) {
  await page.waitForSelector(selector)
  const els = await page.$$(selector)
  const el = els[index]
  if (!el) throw new Error(`No ${selector}[${index}] on ${new URL(page.url()).pathname}`)
  await el.click({ count: 3 })
  await el.press('Backspace')
  // A triple click does not select a password field: empty it key by key.
  const left = await el.evaluate((e) => (e as HTMLInputElement).value.length)
  for (let i = 0; i < left; i++) await el.press('Backspace')
  await el.type(value, { delay: 3 })
}

export const pathOf = (page: Page) => new URL(page.url()).pathname

export async function waitForPath(page: Page, re: RegExp, timeout = 15_000) {
  try {
    await page.waitForFunction((s) => new RegExp(s).test(location.pathname), { timeout }, re.source)
  } catch {
    throw new Error(`Path did not reach ${re}; it is ${pathOf(page)}`)
  }
}

/** Fails if the page is stuck on "Cargando…" or shows a framework error, after giving it time to settle. */
export async function expectSettled(page: Page, label: string, settleMs = 1200) {
  await page.waitForFunction(() => document.readyState === 'complete')
  await sleep(settleMs)
  const t = await bodyText(page)
  if (/Cargando/.test(t)) throw new Error(`${label}: stuck on "Cargando…" (${pathOf(page)})`)
  if (/Application error|Internal Server Error|This page could not be found/i.test(t)) throw new Error(`${label}: error page (${pathOf(page)})`)
}

/** Logs in through the real form and waits until the panel leaves /login. */
export async function loginAs(page: Page, slug: string, user: { email: string; password: string }) {
  await page.goto(`${WEB_URL}/t/${slug}/admin/login`, { waitUntil: 'networkidle2' })
  await typeInto(page, 'form input[type="text"]', user.email)
  await typeInto(page, 'form input[type="password"]', user.password)
  await clickText(page, 'Entrar', 'button')
  await page.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 20_000 })
}

/** Logs in on the login page the browser is ALREADY on (no reload: the in-memory state of the app survives, like a real logout and login). */
export async function loginInPlace(page: Page, user: { email: string; password: string }) {
  await typeInto(page, 'form input[type="text"]', user.email)
  await typeInto(page, 'form input[type="password"]', user.password)
  await clickText(page, 'Entrar', 'button')
  await page.waitForFunction(() => !location.pathname.endsWith('/login'), { timeout: 20_000 })
}

/** Menu entries (text of the sidebar links), in order. */
export const menuLabels = (page: Page) =>
  page.evaluate(() => [...document.querySelectorAll('aside nav a')].map((a) => (a.textContent ?? '').replace(/\s+/g, ' ').trim()))

export const goto = (page: Page, path: string) => page.goto(`${WEB_URL}${path}`, { waitUntil: 'networkidle2' })

/** Saves a screenshot of the page for a failing step (apps/web/e2e-browser/test-results/, ignored by git). */
export async function shoot(page: Page, name: string) {
  const { mkdirSync } = await import('node:fs')
  const dir = join(__dirname, '..', 'test-results')
  mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: join(dir, `${name.replace(/[^a-z0-9-]+/gi, '-')}.png`) }).catch(() => {})
}
