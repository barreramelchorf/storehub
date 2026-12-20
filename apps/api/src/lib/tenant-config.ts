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
