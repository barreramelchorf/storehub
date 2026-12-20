/**
 * Object-storage side of store logos: save, read (cached) and clean up.
 * Uses the same store contract as wallet-assets.ts (Garage via plugins/storage.ts).
 */
import { getAssetStore } from '../loyalty/wallet-assets.js'
import { logoDir, parseManagedLogoUrl, type NormalizedLogo } from './logo-image.js'
import { storageOwnerOf } from '@storehub/schemas'

/** Unreferenced logos younger than this are kept: an admin may have uploaded one and not saved yet. */
export const LOGO_CLEANUP_MIN_AGE_MS = 7 * 24 * 3600 * 1000

/** Store the three files of a logo. The master goes last: if it exists, the icons do too. */
export async function saveLogo(tenantId: string, logo: NormalizedLogo): Promise<string> {
  const store = await getAssetStore()
  const dir = logoDir(tenantId, logo.hash)
  const masterKey = `${dir}/master.png`
  if (await store.exists(masterKey)) return masterKey // same bytes uploaded before
  await store.put(`${dir}/icon-32.png`, logo.icon32, 'image/png')
  await store.put(`${dir}/icon-180.png`, logo.icon180, 'image/png')
  await store.put(masterKey, logo.master, 'image/png')
  return masterKey
}

export async function logoExists(key: string): Promise<boolean> {
  return (await getAssetStore()).exists(key)
}

// ─── Reading a master (every pass build needs it) ───────────────────────────────────────────────
// Content-addressed, so a cached copy is never stale. Small LRU: a handful of logos per process.
let readerOverride: ((key: string) => Promise<Buffer>) | null = null
/** Tests only. */
export function setLogoReaderForTests(fn: ((key: string) => Promise<Buffer>) | null) { readerOverride = fn; masterCache.clear() }

const masterCache = new Map<string, Buffer>()
const MASTER_CACHE_MAX = 30

async function readObject(key: string): Promise<Buffer> {
  if (readerOverride) return readerOverride(key)
  const { storageClient, BUCKET } = await import('../../plugins/storage.js')
  const stream = await storageClient.getObject(BUCKET, key)
  const chunks: Buffer[] = []
  for await (const c of stream) chunks.push(c as Buffer)
  return Buffer.concat(chunks)
}

/** True when the storage error means "the file is not there" (as opposed to storage being down). */
export function isMissingObject(err: unknown): boolean {
  const e = err as { code?: string; statusCode?: number } | null
  return e?.code === 'NoSuchKey' || e?.code === 'NotFound' || e?.statusCode === 404
}

/** Bytes of a stored logo master. Throws on storage errors (check isMissingObject). */
export async function readLogoMaster(key: string): Promise<Buffer> {
  const hit = masterCache.get(key)
  if (hit) { masterCache.delete(key); masterCache.set(key, hit); return hit }
  const buf = await readObject(key)
  if (masterCache.size >= MASTER_CACHE_MAX) masterCache.delete(masterCache.keys().next().value as string)
  masterCache.set(key, buf)
  return buf
}

// ─── Cleanup ────────────────────────────────────────────────────────────────────────────────────

/** Hashes of logos the tenant still uses: its store logo and every program's own logo. */
export async function referencedLogoHashes(tenantId: string): Promise<Set<string>> {
  // Lazy: keep this module loadable without a database (pass builders import it; payload builders are unit-tested).
  const { db } = await import('@storehub/db')
  const [tenant, programs] = await Promise.all([
    db.query.tenants.findFirst({ where: (t, { eq }) => eq(t.id, tenantId), columns: { config: true } }),
    db.query.loyaltyPrograms.findMany({ where: (p, { eq }) => eq(p.tenantId, tenantId), columns: { branding: true } }),
  ])
  const urls = [
    (tenant?.config as any)?.branding?.logoUrl,
    ...programs.map((p) => (p.branding as any)?.logoUrl),
  ]
  const hashes = new Set<string>()
  for (const u of urls) {
    const m = parseManagedLogoUrl(u)
    if (m && m.tenantId === tenantId) hashes.add(m.hash)
  }
  return hashes
}

/**
 * Delete logo folders of this tenant that nothing references and that are older than the grace
 * period. Only ever looks under `tenants/<id>/logo/`. Returns how many folders were removed.
 */
export async function pruneUnusedLogos(
  tenantId: string,
  opts: { now?: number; minAgeMs?: number; referenced?: Set<string> } = {},
): Promise<number> {
  const { now = Date.now(), minAgeMs = LOGO_CLEANUP_MIN_AGE_MS } = opts
  const store = await getAssetStore()
  const referenced = opts.referenced ?? await referencedLogoHashes(tenantId)
  const prefix = `tenants/${tenantId}/logo/`
  const byHash = new Map<string, Array<{ key: string; lastModified: Date }>>()
  for (const o of await store.list(prefix)) {
    const hash = o.key.slice(prefix.length).split('/')[0]
    if (!/^[0-9a-f]{32}$/.test(hash)) continue // never touch anything that is not a logo folder
    byHash.set(hash, [...(byHash.get(hash) ?? []), o])
  }
  let removed = 0
  for (const [hash, files] of byHash) {
    if (referenced.has(hash)) continue
    // The folder is as young as its newest file (the master is written last).
    const newest = Math.max(...files.map((f) => f.lastModified.getTime()))
    if (now - newest < minAgeMs) continue
    for (const f of files) await store.remove(f.key)
    removed++
  }
  return removed
}

// ─── Checks when a logoUrl is saved ─────────────────────────────────────────────────────────────

/**
 * Spanish message when `url` is one of OUR logo files but not usable by this tenant (another tenant's
 * file, or already cleaned up). Returns null for empty URLs and for URLs that are not ours: the
 * platform-origin rule (logo-url.ts) covers those.
 */
export async function managedLogoProblem(url: string | null | undefined, tenantId: string): Promise<string | null> {
  const m = parseManagedLogoUrl(url)
  if (!m) {
    // Any other file of another store's folder (a product photo, a PDF) is not a usable logo either.
    const owner = storageOwnerOf(url)
    return owner && owner !== tenantId ? 'Ese logo no pertenece a esta tienda. Súbelo de nuevo.' : null
  }
  if (m.tenantId !== tenantId) return 'Ese logo no pertenece a esta tienda. Súbelo de nuevo.'
  if (!(await logoExists(m.key))) return 'El logo ya no está disponible. Súbelo de nuevo.'
  return null
}
