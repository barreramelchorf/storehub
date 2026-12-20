/**
 * What may leave the API from `tenants.config`.
 *
 * `config` mixes things the public store pages need (branding, contact, ...) with credentials (`payments`:
 * Mercado Pago and Point access tokens). Two views, and nothing else may serialize a tenant row:
 *  - `publicTenantConfig`: ALLOW-list for unauthenticated pages and the logged-in web app (/api/public/info).
 *    A new key in `config` is private until it is added here on purpose.
 *  - `redactTenantConfig`: for the store admin (Configuración) and the platform panel. Same config, but
 *    credentials are replaced by "is it set" and the last 4 characters.
 * `mergePaymentsConfig` is the write side: a save that does not send a token keeps the stored one.
 */

import { tenantConfigSchema, validHexColor, normalizeHref } from '@storehub/schemas'
import { STORE_CONTROLLED_MODULES, PLAN_MODULES } from './store-modules.js'

type Obj = Record<string, unknown>
const asObj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {})
const isSet = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0

/** Public fields per section. Only strings are copied (modules: booleans), whatever the stored value is. */
const PUBLIC_STRING_FIELDS: Record<string, readonly string[]> = {
  meta: ['title', 'description', 'ogImage'],
  branding: ['logoUrl', 'primaryColor', 'secondaryColor'],
  contact: ['address', 'phone', 'whatsapp', 'email', 'hours'],
  social: ['instagram', 'facebook', 'tiktok', 'website'],
}

export function publicTenantConfig(config: unknown): Record<string, unknown> {
  const c = asObj(config)
  const out: Obj = {}
  for (const [section, fields] of Object.entries(PUBLIC_STRING_FIELDS)) {
    const src = asObj(c[section])
    const picked: Obj = {}
    for (const f of fields) if (typeof src[f] === 'string') picked[f] = src[f]
    // Defence in depth: a value stored before the write-side checks existed must not reach a page as CSS or as a link.
    if (section === 'branding') for (const f of ['primaryColor', 'secondaryColor']) if (f in picked) { const hex = validHexColor(picked[f]); if (hex) picked[f] = hex; else delete picked[f] }
    if (section === 'social') for (const f of ['facebook', 'website']) if (f in picked) { const href = normalizeHref(picked[f]); if (href) picked[f] = href; else delete picked[f] }
    if (Object.keys(picked).length > 0) out[section] = picked
  }
  // Plan and store switches are booleans (pos, loyalty, cashSessions, ...).
  const modules: Obj = {}
  for (const [k, v] of Object.entries(asObj(c.modules))) if (typeof v === 'boolean') modules[k] = v
  out.modules = modules
  if (typeof c.weekStart === 'number' && Number.isFinite(c.weekStart)) out.weekStart = c.weekStart
  // Online checkout stays disabled during security containment: always false for now.
  const p = asObj(c.payments)
  out.payments = { pointEnabled: isSet(p.pointTerminalId) && isSet(p.pointAccessToken), mercadoPagoEnabled: false }
  return out
}

/** Keys that look like credentials: dropped from any admin/platform response, wherever they are in `config`. */
export const SECRET_KEY_PATTERN = /token|secret|password|passwd|api[-_]?key|private|credential|authorization/i

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub)
  if (value && typeof value === 'object') {
    const out: Obj = {}
    for (const [k, v] of Object.entries(value as Obj)) {
      if (SECRET_KEY_PATTERN.test(k) && (typeof v === 'string' || typeof v === 'number')) continue
      out[k] = scrub(v)
    }
    return out
  }
  return value
}

/** Last 4 characters, only for values long enough that 4 of them reveal nothing useful. */
function hintOf(token: unknown): string | null {
  return isSet(token) && token.trim().length >= 16 ? token.trim().slice(-4) : null
}

export interface RedactedPayments {
  hasMercadoPagoAccessToken: boolean
  mercadoPagoAccessTokenHint: string | null
  hasPointAccessToken: boolean
  pointAccessTokenHint: string | null
  /** The terminal id is a device label, useless without the token; the admin edits it as plain text. */
  pointTerminalId: string
}

export function redactPayments(payments: unknown): RedactedPayments {
  const p = asObj(payments)
  return {
    hasMercadoPagoAccessToken: isSet(p.mercadoPagoAccessToken),
    mercadoPagoAccessTokenHint: hintOf(p.mercadoPagoAccessToken),
    hasPointAccessToken: isSet(p.pointAccessToken),
    pointAccessTokenHint: hintOf(p.pointAccessToken),
    pointTerminalId: typeof p.pointTerminalId === 'string' ? p.pointTerminalId : '',
  }
}

/** `config` for the store admin and the platform panel: everything, with no credential in it. */
export function redactTenantConfig(config: unknown): Record<string, unknown> {
  const { payments, ...rest } = asObj(config)
  return { ...(scrub(rest) as Obj), payments: redactPayments(payments) }
}

interface TenantRowLike { id: string; slug: string; customDomain: string | null; name: string; giro: string; config: unknown; createdAt: Date | string }

/** A tenant row with explicit columns (a new column is not returned until it is listed here). */
export function redactTenant(t: TenantRowLike) {
  return { id: t.id, slug: t.slug, customDomain: t.customDomain, name: t.name, giro: t.giro, config: redactTenantConfig(t.config), createdAt: t.createdAt }
}

/**
 * The `payments` to store after a save. `current` is what the database has, `incoming` what the browser sent.
 *   not sent / not an object -> everything stays
 *   token: non-empty text -> replaces it; null -> removes it; '' or not sent -> keeps it
 *   terminal id: text -> replaces it ('' clears it); not sent -> keeps it
 * Other stored keys under `payments` are kept as they are. Returns undefined when there is nothing to store.
 */
export function mergePaymentsConfig(current: unknown, incoming: unknown): Obj | undefined {
  const merged: Obj = { ...asObj(current) }
  const inc = asObj(incoming)
  for (const key of ['mercadoPagoAccessToken', 'pointAccessToken'] as const) {
    const v = inc[key]
    if (v === null) delete merged[key]
    else if (isSet(v)) merged[key] = v.trim()
  }
  const terminal = inc.pointTerminalId
  if (typeof terminal === 'string') {
    if (terminal.trim()) merged.pointTerminalId = terminal.trim()
    else delete merged.pointTerminalId
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

// ---------------------------------------------------------------------------------------------------------------
// Write side for everything except payments and the logo: what Configuración may put into `config`.
// ---------------------------------------------------------------------------------------------------------------

const SECTIONS = ['branding', 'contact', 'social', 'meta'] as const
/** Keys of `config` that Configuración knows. Anything else sent is dropped (and logged), never stored. */
const KNOWN_TOP_LEVEL = new Set<string>([...SECTIONS, 'weekStart', 'cashierDiscountMaxPercent', 'modules', 'payments'])
const sectionKeys = (section: string): Set<string> => {
  const shape = (tenantConfigSchema.shape as Record<string, any>)[section]?.unwrap?.().shape ?? {}
  return new Set([...Object.keys(shape), ...(section === 'branding' ? ['logoUrl'] : [])])
}

export type ConfigUpdate =
  | { ok: true; sections: Record<string, Obj>; weekStart?: number; cashierDiscountMaxPercent?: number; modules: Obj; notes: string[] }
  | { ok: false; error: string }

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const getPath = (o: unknown, path: (string | number)[]): unknown => path.reduce<unknown>((acc, k) => (acc && typeof acc === 'object' ? (acc as Obj)[k as string] : undefined), o)

/**
 * Validates the `config` a store admin sent from Configuración against `stored` (what the database has).
 *
 *  - `demo` is refused (it hides the store for everybody) and so is any plan key in `modules` whose value differs from
 *    the stored one (same value = an older page echoing what it read: ignored). The plan is changed by the platform only.
 *  - Unknown keys are dropped and reported in `notes` (for a warn log); an older cached page must not fail to save.
 *  - A value that fails the schema is refused with a Spanish message, UNLESS it is exactly what is stored (a legacy value
 *    the form just sent back): then it is cleared (never kept, it may be a malicious link) and reported in `notes`, so
 *    a store with an old bad value can still save.
 *  - Result `sections` are merged over the stored sections, so stored keys the form does not edit survive.
 * `payments` and `branding.logoUrl` are not handled here (mergePaymentsConfig / logo ownership check).
 */
export function parseConfigUpdate(incoming: unknown, stored: unknown): ConfigUpdate {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return { ok: false, error: 'La configuración no es válida.' }
  const inc = incoming as Obj
  const st = asObj(stored)
  const notes: string[] = []

  if ('demo' in inc) return { ok: false, error: 'Esa configuración está reservada y no se puede cambiar desde aquí.' }
  if ('modules' in inc && (!inc.modules || typeof inc.modules !== 'object' || Array.isArray(inc.modules))) return { ok: false, error: 'La configuración no es válida.' }
  const storedModules = asObj(st.modules)
  for (const [k, v] of Object.entries(asObj(inc.modules))) {
    if ((STORE_CONTROLLED_MODULES as readonly string[]).includes(k)) continue
    if (v !== storedModules[k]) return { ok: false, error: 'Los productos contratados no se pueden cambiar desde Configuración. Escríbenos si necesitas un cambio.' }
  }
  for (const k of Object.keys(inc)) if (!KNOWN_TOP_LEVEL.has(k)) notes.push(`dropped key ${k}`)

  const input: Obj = {}
  for (const section of SECTIONS) {
    if (!(section in inc)) continue
    const src = inc[section]
    if (!src || typeof src !== 'object' || Array.isArray(src)) return { ok: false, error: 'La configuración no es válida.' }
    const known = sectionKeys(section)
    const copy: Obj = {}
    for (const [k, v] of Object.entries(src as Obj)) {
      if (known.has(k)) { if (k !== 'logoUrl') copy[k] = v } else notes.push(`dropped key ${section}.${k}`)
    }
    input[section] = copy
  }
  if ('weekStart' in inc) input.weekStart = inc.weekStart
  if ('cashierDiscountMaxPercent' in inc) input.cashierDiscountMaxPercent = inc.cashierDiscountMaxPercent

  let parsed: any
  for (let attempt = 0; attempt < 40; attempt++) {
    const r = tenantConfigSchema.safeParse(input, { errorMap: () => ({ message: 'La configuración no es válida.' }) })
    if (r.success) { parsed = r.data; break }
    const unchanged = r.error.issues.filter((i) => {
      const p = i.path as (string | number)[]
      const was = getPath(stored, p)
      return p.length > 0 && p[0] !== undefined && sameValue(getPath(input, p), was) && was !== undefined
    })
    if (unchanged.length !== r.error.issues.length) {
      const bad = r.error.issues.find((i) => !unchanged.includes(i))!
      return { ok: false, error: bad.message }
    }
    for (const i of unchanged) {
      const p = i.path as string[]
      const parent = getPath(input, p.slice(0, -1)) as Obj | undefined
      if (parent) { delete parent[p[p.length - 1]]; notes.push(`cleared stored value ${p.join('.')}`) }
    }
  }
  if (!parsed) return { ok: false, error: 'La configuración no es válida.' }

  const sections: Record<string, Obj> = {}
  for (const section of SECTIONS) {
    if (!(section in input)) continue
    const merged: Obj = { ...asObj(st[section]) }
    // A value cleared above (unsafe and unchanged) also leaves the stored copy.
    for (const k of Object.keys(asObj(inc[section]))) if (!(k in (parsed[section] ?? {})) && sectionKeys(section).has(k) && k !== 'logoUrl') delete merged[k]
    for (const [k, v] of Object.entries(parsed[section] ?? {})) { if (v === undefined) delete merged[k]; else merged[k] = v }
    sections[section] = merged
  }
  return { ok: true, sections, ...(parsed.weekStart !== undefined ? { weekStart: parsed.weekStart } : {}), ...(parsed.cashierDiscountMaxPercent !== undefined ? { cashierDiscountMaxPercent: parsed.cashierDiscountMaxPercent } : {}), modules: asObj(inc.modules), notes }
}

/**
 * `config` of a store the platform creates. The operator may choose the products (PLAN_MODULES) and the store switches;
 * sections go through the same schema (refused, not cleared: there is no stored value); `demo` and unknown keys never.
 */
export function parseNewTenantConfig(incoming: unknown): { ok: true; config: Obj; notes: string[] } | { ok: false; error: string } {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return { ok: false, error: 'La configuración no es válida.' }
  const inc = incoming as Obj
  const { modules: _m, payments: _p, ...rest } = inc
  const r = parseConfigUpdate(rest, {})
  if (!r.ok) return r
  const modules: Obj = {}
  for (const [k, v] of Object.entries(asObj(inc.modules))) {
    if (typeof v === 'boolean' && ([...PLAN_MODULES, ...STORE_CONTROLLED_MODULES] as string[]).includes(k)) modules[k] = v
  }
  const payments = mergePaymentsConfig(undefined, inc.payments)
  return { ok: true, config: { ...r.sections, ...(r.weekStart !== undefined ? { weekStart: r.weekStart } : {}), ...(r.cashierDiscountMaxPercent !== undefined ? { cashierDiscountMaxPercent: r.cashierDiscountMaxPercent } : {}), modules, ...(payments ? { payments } : {}) }, notes: r.notes }
}
