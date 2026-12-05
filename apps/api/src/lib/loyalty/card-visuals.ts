/**
 * Server-side pieces of the loyalty card visuals:
 *  - member codes (short QR payload),
 *  - PNG rendering of the stamp grid (Apple strip image, Google hero image).
 * The geometry/state logic lives in @storehub/schemas so the admin preview draws the same.
 */
import crypto from 'node:crypto'
import sharp from 'sharp'
import {
  MEMBER_CODE_ALPHABET, MEMBER_CODE_LENGTH, buildStampsSvg, buildPassIconSvg, type StampColors,
} from '@storehub/schemas'

/** Random member code (8 chars of Crockford base32 → 32^8 ≈ 1.1e12 combinations). */
export function generateMemberCode(): string {
  const bytes = crypto.randomBytes(MEMBER_CODE_LENGTH)
  let out = ''
  for (let i = 0; i < MEMBER_CODE_LENGTH; i++) out += MEMBER_CODE_ALPHABET[bytes[i] % 32]
  return out
}

/**
 * Apple storeCard strip, rendered at 1x/2x/3x. Apple's 2018 guide says 375x123 pt (iPhone 6),
 * but current iPhones show the strip at ~375x144 pt (2.6:1): measured on a real device
 * (2026-12-01) a 3:1 image was scaled to the height and cropped on both sides. Wallet scales
 * to FILL and crops, so the image must match the real ratio; padX adds a safety margin.
 * The primary fields are drawn ON TOP of the strip, so passes with stamps leave them empty.
 */
export const APPLE_STRIP = { width: 375, height: 144 } as const
export const APPLE_STRIP_PAD = { padX: 0.06, padY: 0.05 } as const

/**
 * Google hero image: full width under the pass data. Google recommends ~5:4 (1032x812)
 * and warns against "thin rectangular images"; the stamp grid is wide, so we use 2:1,
 * centered with top/bottom padding (Google: "Include 20dp padding on the top and bottom").
 */
export const GOOGLE_HERO = { width: 1032, height: 516 } as const

/**
 * Per-process cache of the rendered Apple image sets. Rasterizing the SVGs is the slowest part of
 * building a pass (~0.5-2 s per download on the server's CPU), and the result depends only on the
 * colors and the stamp count, which many cards share (every new card starts at the same count).
 * Small LRU: each set is ~10-40 KB, 300 sets stay under ~12 MB. Buffers are never mutated
 * (passkit copies them into the zip), so sharing them across requests is safe.
 */
const IMAGE_CACHE_MAX = 300
const imageCache = new Map<string, Promise<Record<string, Buffer>>>()
function cachedImages(key: string, render: () => Promise<Record<string, Buffer>>): Promise<Record<string, Buffer>> {
  const hit = imageCache.get(key)
  if (hit) { imageCache.delete(key); imageCache.set(key, hit); return hit } // refresh LRU position
  const p = render().catch((e) => { imageCache.delete(key); throw e }) // do not cache failures
  imageCache.set(key, p)
  if (imageCache.size > IMAGE_CACHE_MAX) imageCache.delete(imageCache.keys().next().value!)
  return p
}
/** For tests. */
export function clearCardImageCache() { imageCache.clear() }

export async function renderStampsPng(opts: {
  filled: number
  total: number
  colors: StampColors
  width: number
  height: number
  padY?: number
}): Promise<Buffer> {
  const svg = buildStampsSvg(opts)
  return sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer()
}

/** The three strip sizes Apple expects in the pass bundle. */
export async function renderAppleStrips(filled: number, total: number, colors: StampColors) {
  return cachedImages(`strips|${filled}|${total}|${JSON.stringify(colors)}`, () => renderAppleStripsUncached(filled, total, colors))
}
async function renderAppleStripsUncached(filled: number, total: number, colors: StampColors) {
  const make = (k: number) => renderStampsPng({
    filled, total, colors, width: APPLE_STRIP.width * k, height: APPLE_STRIP.height * k, ...APPLE_STRIP_PAD,
  })
  const [x1, x2, x3] = await Promise.all([make(1), make(2), make(3)])
  return { 'strip.png': x1, 'strip@2x.png': x2, 'strip@3x.png': x3 }
}

/**
 * Pass icon (shown in lock-screen notifications) when the program has no logo: the stamp icon
 * on a square of the circle color. Apple: icon 38x38 pt, provided at 1x/2x/3x.
 */
export const APPLE_ICON_PT = 38
export async function renderAppleIcons(colors: StampColors) {
  return cachedImages(`icons|${JSON.stringify(colors)}`, () => renderAppleIconsUncached(colors))
}
async function renderAppleIconsUncached(colors: StampColors) {
  const make = (k: number) => sharp(Buffer.from(buildPassIconSvg(colors, APPLE_ICON_PT * k))).png({ compressionLevel: 9 }).toBuffer()
  const [x1, x2, x3] = await Promise.all([make(1), make(2), make(3)])
  return { 'icon.png': x1, 'icon@2x.png': x2, 'icon@3x.png': x3 }
}

/**
 * Card logo (top left, next to the business name) when the program has no logo: the same
 * pending stamp with a transparent background. iOS also uses the logo in lock-screen
 * notifications: with a transparent 1x1 logo they showed a black square (seen 2026-12-02).
 * Apple: logo up to 160x50 pt; a 34 pt square keeps it in proportion with the name.
 */
export const APPLE_LOGO_PT = 34
export async function renderAppleLogos(colors: StampColors) {
  return cachedImages(`logos|${JSON.stringify(colors)}`, () => renderAppleLogosUncached(colors))
}
async function renderAppleLogosUncached(colors: StampColors) {
  const make = (k: number) => sharp(Buffer.from(buildPassIconSvg(colors, APPLE_LOGO_PT * k, { transparent: true }))).png({ compressionLevel: 9 }).toBuffer()
  const [x1, x2, x3] = await Promise.all([make(1), make(2), make(3)])
  return { 'logo.png': x1, 'logo@2x.png': x2, 'logo@3x.png': x3 }
}

/** Google programLogo fallback: 660x660 (Google's recommendation; shown inside a circle). */
export const GOOGLE_LOGO_PX = 660
export async function renderGoogleLogoPng(colors: StampColors) {
  return sharp(Buffer.from(buildPassIconSvg(colors, GOOGLE_LOGO_PX))).png({ compressionLevel: 9 }).toBuffer()
}
