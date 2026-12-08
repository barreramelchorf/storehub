/**
 * A store's uploaded logo, drawn at the sizes Apple Wallet and Google Wallet ask for.
 *
 * Apple (PassKit Package Format, "Images Fill Their Allotted Space"): logo.png up to 160x50 pt,
 *   icon.png 29x29 pt, each at @1x/@2x/@3x. Images are scaled keeping proportion and CROPPED to the
 *   allotted space, so we deliver the logo already fitted: a wide logo is not cut, a square one is
 *   not stretched.
 * Google (Wallet brand guidelines, "Logos"): PNG, at least 660x660, 1:1, drawn inside a circle:
 *   keep it inside a 15 % margin and do not pre-mask it.
 *
 * The icon (lock-screen notifications) and the Google logo cannot be transparent: iOS paints a
 * transparent icon black (seen 2026-12-02) and Google masks the logo over its own background. They
 * go on the pass color, or, when the logo itself is opaque (a JPEG with a white background), on the
 * color of its corner so no foreign rectangle shows.
 */
import sharp from 'sharp'
import { getWebServiceBaseUrl } from './config.js'
import { fetchLogoBuffer } from './logo-url.js'
import { parseManagedLogoUrl } from '../branding/logo-image.js'
import { readLogoMaster, isMissingObject } from '../branding/logo-store.js'
import { APPLE_ICON_PT } from './card-visuals.js'
import { publishPng } from './wallet-assets.js'
import { DEFAULT_BRANDING } from './pass-data.js'
import { logoBackdropHex } from '@storehub/schemas'

export const APPLE_LOGO_BOX = { width: 160, height: 50 } as const
export const GOOGLE_LOGO_PX = 660
/** Google masks the logo into a circle: 15 % of margin on each side. */
const GOOGLE_SAFE_PX = Math.round(GOOGLE_LOGO_PX * 0.7)
/** Small margin inside the Apple icon so the logo does not touch the rounded corners. */
const ICON_PAD = 0.1

export interface LogoSource { id: string; buf: Buffer }

type Logger = { error: (obj: object, msg: string) => void }

/**
 * The image bytes behind a `logoUrl`, or null when there is none to draw (no logo, a legacy URL that
 * cannot be fetched, a file that is gone). Our own logos are read from storage (cached by content hash).
 * A storage failure other than "not found" THROWS: the callers (pass build, re-issue job) fail and
 * retry instead of putting the stamp drawing on customers' phones because storage blinked.
 */
export async function loadLogoSource(logoUrl: string | null | undefined, log?: Logger): Promise<LogoSource | null> {
  if (!logoUrl || !logoUrl.trim()) return null
  const managed = parseManagedLogoUrl(logoUrl)
  if (managed) {
    try {
      return { id: managed.hash, buf: await readLogoMaster(managed.key) }
    } catch (err) {
      if (!isMissingObject(err)) throw err
      log?.error({ key: managed.key }, 'logo: archivo del logo no encontrado, se usa el dibujo de respaldo')
      return null
    }
  }
  // Legacy URL set through the API: same-origin rule and size limits of logo-url.ts.
  const buf = await fetchLogoBuffer(logoUrl, { baseUrl: getWebServiceBaseUrl() })
  return buf ? { id: `legacy:${buf.length}:${buf.subarray(0, 64).toString('hex')}`, buf } : null
}

type Rgb = { r: number; g: number; b: number }
function parseHex(hex: string | undefined): Rgb {
  const m = /^#?([0-9a-fA-F]{6})$/.exec((hex ?? '').trim()) ?? /^#?([0-9a-fA-F]{6})$/.exec(DEFAULT_BRANDING.bgColor)!
  const n = parseInt(m[1], 16)
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 }
}

/** Pass color, or the logo's corner color when the logo is opaque. */
async function backdrop(buf: Buffer, bgHex: string | undefined): Promise<Rgb> {
  // Same rule as the panel preview (logoBackdropHex in @storehub/schemas), on the full-size pixels.
  const rgba = await sharp(buf).ensureAlpha().raw().toBuffer()
  const pass = parseHex(bgHex)
  const hex = (n: number) => n.toString(16).padStart(2, '0')
  return parseHex(logoBackdropHex(rgba, `#${hex(pass.r)}${hex(pass.g)}${hex(pass.b)}`))
}

const clear = { r: 0, g: 0, b: 0, alpha: 0 }

export interface AppleLogoFiles {
  logos: Record<string, Buffer>
  icons: Record<string, Buffer>
}

const appleCache = new Map<string, AppleLogoFiles>()
const APPLE_CACHE_MAX = 60

/** logo.png and icon.png at @1x/@2x/@3x for a pass. Cached by logo content and pass color. */
export async function appleLogoFiles(src: LogoSource, bgHex: string | undefined): Promise<AppleLogoFiles> {
  const cacheKey = `${src.id}|${(bgHex ?? '').toLowerCase()}`
  const hit = appleCache.get(cacheKey)
  if (hit) return hit
  const bg = await backdrop(src.buf, bgHex)
  const scales = [1, 2, 3] as const
  const suffix = (k: number) => (k === 1 ? '' : `@${k}x`)

  const logoEntries = await Promise.all(scales.map(async (k) => [
    `logo${suffix(k)}.png`,
    await sharp(src.buf)
      .resize(APPLE_LOGO_BOX.width * k, APPLE_LOGO_BOX.height * k, { fit: 'inside', background: clear })
      .png({ compressionLevel: 9 }).toBuffer(),
  ] as const))
  const iconEntries = await Promise.all(scales.map(async (k) => {
    const size = APPLE_ICON_PT * k
    const inner = Math.round(size * (1 - 2 * ICON_PAD))
    const fitted = await sharp(src.buf).resize(inner, inner, { fit: 'inside', background: clear }).png().toBuffer()
    const png = await sharp({ create: { width: size, height: size, channels: 4, background: { ...bg, alpha: 1 } } })
      .composite([{ input: fitted, gravity: 'center' }])
      .png({ compressionLevel: 9 }).toBuffer()
    return [`icon${suffix(k)}.png`, png] as const
  }))

  const files: AppleLogoFiles = { logos: Object.fromEntries(logoEntries), icons: Object.fromEntries(iconEntries) }
  if (appleCache.size >= APPLE_CACHE_MAX) appleCache.clear()
  appleCache.set(cacheKey, files)
  return files
}

/** Google programLogo: 660x660 PNG, the logo inside the safe circle area, on a full-bleed background. */
export async function googleLogoPng(src: LogoSource, bgHex: string | undefined): Promise<Buffer> {
  const bg = await backdrop(src.buf, bgHex)
  const fitted = await sharp(src.buf).resize(GOOGLE_SAFE_PX, GOOGLE_SAFE_PX, { fit: 'inside', background: clear }).png().toBuffer()
  return sharp({ create: { width: GOOGLE_LOGO_PX, height: GOOGLE_LOGO_PX, channels: 4, background: { ...bg, alpha: 1 } } })
    .composite([{ input: fitted, gravity: 'center' }])
    .png({ compressionLevel: 9 }).toBuffer()
}

/**
 * logo/icon files for an Apple pass, or null when there is no logo to draw (the caller then draws the
 * stamp). A legacy URL that is not a readable image also gives null, as before; our own files never
 * hide an error behind the stamp.
 */
export async function appleLogoFilesFor(logoUrl: string | null | undefined, bgHex: string | undefined, log?: Logger): Promise<AppleLogoFiles | null> {
  const src = await loadLogoSource(logoUrl, log)
  if (!src) return null
  try {
    return await appleLogoFiles(src, bgHex)
  } catch (err) {
    if (parseManagedLogoUrl(logoUrl)) throw err
    log?.error({ err }, 'logo: la imagen del logo no se pudo leer, se usa el dibujo de respaldo')
    return null
  }
}

/**
 * Public URL Google will download for the class logo of one of OUR logos: the 660x660 drawing
 * published as a content-addressed file (wallet-assets.ts). Null when the logo is not ours or its
 * file is gone (the caller keeps the previous behavior / the fallback stamp).
 */
export async function googleManagedLogoUrl(logoUrl: string | null | undefined, bgHex: string | undefined, log?: Logger): Promise<string | null> {
  if (!parseManagedLogoUrl(logoUrl)) return null
  const src = await loadLogoSource(logoUrl, log)
  if (!src) return null
  return publishPng(await googleLogoPng(src, bgHex))
}
