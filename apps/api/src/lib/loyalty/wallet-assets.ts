/**
 * Images Google Wallet downloads from us (fallback program logo, stamp hero images),
 * published as content-addressed files in object storage BEFORE their URL is given to Google.
 *
 * Why: Google fetches the URL while a rolling deploy may still route that request to an old
 * pod. With images rendered on request, an old pod either lacks the route (Google rejects
 * the update) or renders the OLD drawing under the new URL (Google caches the wrong image,
 * silently). Here the key is the SHA-256 of the PNG bytes and the file is served by the
 * generic storage route that every API version has, so any pod returns the same bytes.
 * Same drawing = same URL (Google does not refetch); new drawing = new URL.
 *
 * Only these Google images live here. Apple images travel inside the .pkpass; site assets
 * live in the web image; uploads by stores already live in storage.
 */
import crypto from 'node:crypto'
import { stampState, resolveStampColors, stampImageVersion, type StampColors } from '@storehub/schemas'
import { getWebServiceBaseUrl } from './config.js'
import { renderGoogleLogoPng, renderStampsPng, GOOGLE_HERO } from './card-visuals.js'
import { DEFAULT_BRANDING, type PassBranding } from './pass-data.js'

export const WALLET_ASSETS_PREFIX = 'loyalty-assets'

/** Minimal object-store contract (Garage via the S3 client in plugins/storage.ts). */
export interface AssetStore {
  exists(key: string): Promise<boolean>
  put(key: string, body: Buffer, contentType: string): Promise<void>
  /** Objects under a prefix, with their upload time (cleanup only). */
  list(prefix: string): Promise<Array<{ key: string; lastModified: Date }>>
  remove(key: string): Promise<void>
}

async function defaultStore(): Promise<AssetStore> {
  const { storageClient, BUCKET } = await import('../../plugins/storage.js')
  return {
    async exists(key) {
      try { await storageClient.statObject(BUCKET, key); return true } catch { return false }
    },
    async put(key, body, contentType) {
      await storageClient.putObject(BUCKET, key, body, body.length, { 'Content-Type': contentType })
    },
    async list(prefix) {
      const out: Array<{ key: string; lastModified: Date }> = []
      for await (const o of storageClient.listObjectsV2(BUCKET, prefix, true)) {
        if (o.name) out.push({ key: o.name, lastModified: o.lastModified })
      }
      return out
    },
    async remove(key) { await storageClient.removeObject(BUCKET, key) },
  }
}

let storeOverride: AssetStore | null = null
/** Tests only: replace the object store. */
export function setAssetStoreForTests(store: AssetStore | null) { storeOverride = store; urlCache.clear() }

/** The store in use (tests can override it). */
export async function getAssetStore(): Promise<AssetStore> { return storeOverride ?? await defaultStore() }

/** Storage key of a PNG: its SHA-256 (first 32 hex chars, 128 bits). */
export function assetKey(png: Buffer): string {
  return `${WALLET_ASSETS_PREFIX}/${crypto.createHash('sha256').update(png).digest('hex').slice(0, 32)}.png`
}

/** Upload the PNG if it is not there yet; return its public absolute URL. */
export async function publishPng(png: Buffer): Promise<string> {
  const key = assetKey(png)
  const store = await getAssetStore()
  if (!(await store.exists(key))) await store.put(key, png, 'image/png')
  return `${getWebServiceBaseUrl()}/api/public/storage/${key}`
}

// Per-process cache "what was drawn" → URL, so a scan does not re-render and re-check the
// same image. Keyed by the drawing inputs (incl. STAMP_LAYOUT_VERSION); a new pod starts
// empty, so a code change that alters the drawing yields new bytes and a new URL.
const urlCache = new Map<string, string>()
const URL_CACHE_MAX = 1000
async function cached(key: string, render: () => Promise<Buffer>): Promise<string> {
  const hit = urlCache.get(key)
  if (hit) return hit
  const url = await publishPng(await render())
  if (urlCache.size >= URL_CACHE_MAX) urlCache.clear()
  urlCache.set(key, url)
  return url
}

function stampColors(branding: PassBranding): StampColors {
  return resolveStampColors(branding, branding.bgColor ?? DEFAULT_BRANDING.bgColor)
}

/** Fallback program logo (one pending stamp) for programs without a logo. */
export function googleFallbackLogoUrl(branding: PassBranding): Promise<string> {
  const colors = stampColors(branding)
  return cached(`logo|${stampImageVersion(1, colors)}`, () => renderGoogleLogoPng(colors))
}

/** Stamp grid hero image for a card; null when the program shows numbers, not stamps. */
export async function googleHeroUrl(points: number, rewardThreshold: number | null | undefined, branding: PassBranding): Promise<string | null> {
  const state = stampState(points, rewardThreshold)
  if (state.mode !== 'stamps') return null
  const colors = stampColors(branding)
  return cached(`hero|${stampImageVersion(state.total, colors)}|${state.filled}`, () => renderStampsPng({
    filled: state.filled, total: state.total, ...GOOGLE_HERO, padY: 0.12, colors,
  }))
}
