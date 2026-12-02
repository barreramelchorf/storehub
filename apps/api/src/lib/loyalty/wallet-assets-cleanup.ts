/**
 * Delete wallet images (loyalty-assets/) that no Google class or card uses any more, e.g. the
 * old drawings after a store changes its colors. Run by hand (scripts/cleanup-wallet-assets.ts).
 *
 * "In use" = what the classes and the active cards would show today (computed like a re-issue).
 * A file is deleted only if it is unused AND older than `minAgeMs`: Google may still hold an
 * older URL for a while (an update that failed, a card not re-issued yet), so a grace period
 * keeps those working.
 */
import { WALLET_ASSETS_PREFIX, getAssetStore, type AssetStore } from './wallet-assets.js'

export const DEFAULT_MIN_AGE_MS = 7 * 24 * 3600 * 1000

/** Pure: which stored files may be deleted. */
export function pickDeletable(
  objects: Array<{ key: string; lastModified: Date }>,
  referenced: Set<string>,
  now: Date,
  minAgeMs: number,
): string[] {
  return objects
    .filter((o) => o.key.startsWith(`${WALLET_ASSETS_PREFIX}/`))
    .filter((o) => !referenced.has(o.key) && now.getTime() - o.lastModified.getTime() >= minAgeMs)
    .map((o) => o.key)
}

// Must match WALLET_ASSETS_PREFIX ('loyalty-assets') and assetKey (32 hex chars).
const ASSET_URL_RE = /\/api\/public\/storage\/(loyalty-assets\/[0-9a-f]{32}\.png)$/

/** Storage key from a published URL; null for URLs that are not wallet assets (store logos). */
export function keyFromAssetUrl(url: string | null | undefined): string | null {
  const m = url ? ASSET_URL_RE.exec(url) : null
  return m ? m[1] : null
}

/** Keys used today by every program's class and every active card (renders/uploads if missing). */
export async function referencedWalletAssetKeys(): Promise<Set<string>> {
  const { db } = await import('@storehub/db')
  const { loadProgramPassData } = await import('./pass-builder.js')
  const { resolveClassImages } = await import('./google-pass.js')
  const { googleHeroUrl } = await import('./wallet-assets.js')
  const keys = new Set<string>()
  const programs = await db.query.loyaltyPrograms.findMany({ columns: { id: true, rewardThreshold: true } })
  for (const p of programs) {
    const data = await loadProgramPassData(p.id)
    if (!data) continue
    const logo = keyFromAssetUrl((await resolveClassImages(data)).logoUri)
    if (logo) keys.add(logo)
    const cards = await db.query.loyaltyCards.findMany({
      where: (c, { eq, and }) => and(eq(c.programId, p.id), eq(c.status, 'active')),
      columns: { points: true },
    })
    for (const points of new Set(cards.map((c) => c.points))) {
      const hero = keyFromAssetUrl(await googleHeroUrl(points, p.rewardThreshold, data.branding))
      if (hero) keys.add(hero)
    }
  }
  return keys
}

export async function cleanupWalletAssets(opts: {
  dryRun: boolean
  minAgeMs?: number
  now?: Date
  store?: AssetStore
  referenced?: Set<string>
}): Promise<{ total: number; referenced: number; deleted: string[] }> {
  const store = opts.store ?? await getAssetStore()
  const referenced = opts.referenced ?? await referencedWalletAssetKeys()
  const objects = await store.list(`${WALLET_ASSETS_PREFIX}/`)
  const deletable = pickDeletable(objects, referenced, opts.now ?? new Date(), opts.minAgeMs ?? DEFAULT_MIN_AGE_MS)
  if (!opts.dryRun) for (const key of deletable) await store.remove(key)
  return { total: objects.length, referenced: referenced.size, deleted: deletable }
}
