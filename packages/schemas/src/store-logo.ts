/**
 * Where store / program logos live in object storage, shared by the API and the web.
 * A logo is a folder named by the content hash:
 *   tenants/<tenantId>/logo/<hash>/{master,icon-32,icon-180}.png
 * (see apps/api/src/lib/branding/logo-image.ts). Logos set by hand through the API before the
 * upload existed are plain URLs ("legacy"): they have no icon files and are used as they are.
 */
const PUBLIC_PREFIX = '/api/public/storage/'
const MASTER_RE = /^tenants\/([0-9a-f-]{36})\/logo\/([0-9a-f]{32})\/master\.png$/

export type LogoFile = 'master' | 'icon-32' | 'icon-180'

export function logoDir(tenantId: string, hash: string): string {
  return `tenants/${tenantId}/logo/${hash}`
}

/** Public URL (relative) of a file of a logo folder. */
export function logoFileUrl(tenantId: string, hash: string, file: LogoFile): string {
  return `${PUBLIC_PREFIX}${logoDir(tenantId, hash)}/${file}.png`
}

/**
 * If `url` points at a logo master we stored, return its tenant, hash and storage key.
 * Accepts the relative form (what we save) and the absolute form (what the pass builders resolve).
 */
export function parseManagedLogoUrl(url: string | null | undefined): { tenantId: string; hash: string; key: string } | null {
  const raw = (url ?? '').trim()
  if (!raw) return null
  let path: string
  try { path = new URL(raw, 'http://placeholder.invalid').pathname } catch { return null }
  if (!path.startsWith(PUBLIC_PREFIX)) return null
  const key = path.slice(PUBLIC_PREFIX.length)
  const m = MASTER_RE.exec(key)
  return m ? { tenantId: m[1], hash: m[2], key } : null
}

/** URL of the favicon (32) / touch icon (180) for a logoUrl; legacy URLs are returned as they are. */
export function logoIconUrl(logoUrl: string | null | undefined, size: 32 | 180): string | null {
  const raw = (logoUrl ?? '').trim()
  if (!raw) return null
  const m = parseManagedLogoUrl(raw)
  return m ? logoFileUrl(m.tenantId, m.hash, size === 32 ? 'icon-32' : 'icon-180') : raw
}

// ─── Storage keys owned by a store ──────────────────────────────────────────────────────────────

/** Folders a store writes under `tenants/<tenantId>/`: product photos, logo folders, PDFs. */
export type StorageArea = 'products' | 'logo' | 'docs'

const KEY_SEGMENT_RE = /^[A-Za-z0-9._-]+$/
const BUCKET_PATH_PREFIX = '/storehub/' // older absolute URLs carried the bucket name instead of /api/public/storage/

/**
 * Storage key (`tenants/<tenantId>/<area>/...`) that `urlOrKey` points at, or null when it does not point at an
 * object of THIS store. Accepts a bare key, the relative public URL, an absolute URL with that path and the older
 * `.../storehub/<key>` form. Used before saving a reference to a file and before deleting one, so a store can
 * neither reference nor remove another store's files. Dot segments, `%`, backslashes and empty segments are refused.
 */
export function ownStorageKey(tenantId: string, urlOrKey: string | null | undefined, area?: StorageArea): string | null {
  const raw = (urlOrKey ?? '').trim()
  if (!raw || !tenantId) return null
  let key: string
  if (raw.startsWith('tenants/')) {
    if (/[?#\\]/.test(raw)) return null
    key = raw
  } else {
    let path: string
    try { path = new URL(raw, 'http://placeholder.invalid').pathname } catch { return null }
    if (path.startsWith(PUBLIC_PREFIX)) key = path.slice(PUBLIC_PREFIX.length)
    else if (path.startsWith(BUCKET_PATH_PREFIX)) key = path.slice(BUCKET_PATH_PREFIX.length)
    else return null
  }
  const parts = key.split('/')
  if (parts.length < 4 || parts[0] !== 'tenants' || parts[1] !== tenantId) return null
  if (area && parts[2] !== area) return null
  for (const part of parts) if (part === '.' || part === '..' || !KEY_SEGMENT_RE.test(part)) return null
  return key
}

/** Tenant id when `url` is a path into OUR storage under another store's folder (`tenants/<id>/...`), else null. */
export function storageOwnerOf(url: string | null | undefined): string | null {
  const raw = (url ?? '').trim()
  if (!raw) return null
  let path: string
  try { path = new URL(raw, 'http://placeholder.invalid').pathname } catch { return null }
  const key = path.startsWith(PUBLIC_PREFIX) ? path.slice(PUBLIC_PREFIX.length) : path.startsWith(BUCKET_PATH_PREFIX) ? path.slice(BUCKET_PATH_PREFIX.length) : ''
  const m = /^tenants\/([^/]+)\//.exec(key)
  return m ? m[1] : null
}
