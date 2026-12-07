/**
 * Store / program logo: validation, normalization and storage paths.
 *
 * One normalized PNG per logo ("master") plus the icons for browsers, stored under a folder named
 * by the content hash: `tenants/<tenantId>/logo/<hash>/{master,icon-32,icon-180}.png`.
 * Same bytes = same URL; a new logo = a new URL, so no cache (browser, Google) shows the old one,
 * and passes that still point to the old file keep working until the cleanup removes it.
 *
 * The original upload is never stored or served: only what sharp re-encodes (no metadata, no
 * scripts, no animation). SVG is not accepted.
 */
import crypto from 'node:crypto'
import sharp from 'sharp'

export const LOGO_MAX_UPLOAD_BYTES = 10 * 1024 * 1024
/** Google asks for 660 px (its logo is drawn at 660x660); a wide logo only needs its LONG side that big. */
export const LOGO_MIN_LONG_SIDE = 660
export const LOGO_MASTER_MAX_PX = 1024
/** Decompression-bomb guard: a 10 MB file can describe a billion pixels. */
export const LOGO_MAX_INPUT_PIXELS = 40_000_000
/** The master is read by every pass build: keep it small. */
const LOGO_MASTER_MAX_BYTES = 1_500_000

/** Error whose message is safe to show to the user (Spanish). */
export class LogoError extends Error {}

export interface NormalizedLogo {
  hash: string
  master: Buffer
  icon32: Buffer
  icon180: Buffer
  width: number
  height: number
}

export const MSG_EMPTY = 'La imagen llegó vacía. Si está en iCloud, descárgala primero en tu celular e intenta de nuevo.'
export const MSG_TOO_HEAVY = 'La imagen pesa demasiado. Elige una más ligera (menos de 10 MB).'
export const MSG_TOO_MANY_PIXELS = 'La imagen es demasiado grande. Prueba con una más chica.'
export const MSG_UNREADABLE = 'No pudimos abrir esa imagen. Prueba con otra.'
export const MSG_BAD_FORMAT = 'Ese archivo no es una imagen que podamos usar. Prueba con una foto o con tu logo guardado como imagen (JPG, PNG o WebP).'
export const MSG_TOO_SMALL = 'La imagen es muy chica y se vería borrosa en las tarjetas. Usa una más grande.'
export const MSG_CROP_TOO_SMALL = 'La zona elegida es muy chica y el logo se vería borroso. Elige una zona más grande o usa una imagen más grande.'
export const MSG_BAD_CROP = 'El recorte no es válido. Vuelve a elegir la zona del logo.'
export const MSG_CROP_MISMATCH = 'No pudimos recortar esta foto. Prueba con otra o sube la imagen sin recortar.'

/** Crop rectangle in pixels of the image AFTER the EXIF rotation. */
export interface CropRect { x: number; y: number; width: number; height: number }

export interface NormalizeOptions {
  /** JSON string (as sent in the multipart field) or already-parsed object. Undefined = no crop. */
  crop?: unknown
  /** Size of the (rotated) image the browser showed when the crop was chosen. Required with `crop`. */
  sourceWidth?: unknown
  sourceHeight?: unknown
}

/**
 * Strict parse of the crop sent by the browser: exactly x, y, width, height, all finite integers,
 * x,y >= 0 and width,height >= 1. Anything else is a LogoError (never a silent clamp: a wrong
 * rectangle would crop somewhere the user did not see).
 */
export function parseCrop(raw: unknown): CropRect {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw) } catch { throw new LogoError(MSG_BAD_CROP) }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new LogoError(MSG_BAD_CROP)
  const o = value as Record<string, unknown>
  const keys = Object.keys(o).sort().join(',')
  if (keys !== 'height,width,x,y') throw new LogoError(MSG_BAD_CROP)
  for (const k of ['x', 'y', 'width', 'height']) {
    if (typeof o[k] !== 'number' || !Number.isSafeInteger(o[k])) throw new LogoError(MSG_BAD_CROP)
  }
  const c = { x: o.x as number, y: o.y as number, width: o.width as number, height: o.height as number }
  if (c.x < 0 || c.y < 0 || c.width < 1 || c.height < 1) throw new LogoError(MSG_BAD_CROP)
  return c
}

function parseSourceSize(v: unknown): number {
  const n = typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : v
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw new LogoError(MSG_BAD_CROP)
  return n
}

/** Decode metadata and validate what does not depend on the crop. Returns the size after EXIF rotation. */
async function inspectImage(input: Buffer): Promise<{ width: number; height: number }> {
  if (input.length === 0) throw new LogoError(MSG_EMPTY)
  if (input.length > LOGO_MAX_UPLOAD_BYTES) throw new LogoError(MSG_TOO_HEAVY)
  let meta: sharp.Metadata
  try {
    meta = await sharp(input, { limitInputPixels: LOGO_MAX_INPUT_PIXELS }).metadata()
  } catch (e: any) {
    if (/pixel limit/i.test(e?.message ?? '')) throw new LogoError(MSG_TOO_MANY_PIXELS)
    throw new LogoError(MSG_UNREADABLE)
  }
  // The decoder decides, not the file name or the Content-Type header sent by the browser.
  if (meta.format !== 'png' && meta.format !== 'jpeg' && meta.format !== 'webp') throw new LogoError(MSG_BAD_FORMAT)
  // EXIF orientations 5-8 swap width and height.
  const swapped = (meta.orientation ?? 1) >= 5
  return { width: (swapped ? meta.height : meta.width) ?? 0, height: (swapped ? meta.width : meta.height) ?? 0 }
}

/**
 * Validate, optionally crop, and re-encode an uploaded image. Throws LogoError (user-facing) when it
 * cannot be a logo. Order is rotate -> extract -> resize in ONE sharp pass, so the crop is in the
 * pixels the user saw and no intermediate image is held in memory.
 */
export async function normalizeLogo(input: Buffer, opts: NormalizeOptions = {}): Promise<NormalizedLogo> {
  const { width: w, height: h } = await inspectImage(input)

  let crop: CropRect | undefined
  if (opts.crop !== undefined) {
    crop = parseCrop(opts.crop)
    // The browser says how big the image looked to it; if the server sees a different size (a browser
    // that did not apply the EXIF rotation) the rectangle would land elsewhere: refuse.
    if (parseSourceSize(opts.sourceWidth) !== w || parseSourceSize(opts.sourceHeight) !== h) throw new LogoError(MSG_CROP_MISMATCH)
    if (crop.x + crop.width > w || crop.y + crop.height > h) throw new LogoError(MSG_BAD_CROP)
    if (Math.max(crop.width, crop.height) < LOGO_MIN_LONG_SIDE) throw new LogoError(MSG_CROP_TOO_SMALL)
  } else if (Math.max(w, h) < LOGO_MIN_LONG_SIDE) {
    throw new LogoError(MSG_TOO_SMALL)
  }

  try {
    let side = LOGO_MASTER_MAX_PX
    let out: { data: Buffer; info: sharp.OutputInfo }
    for (;;) {
      let pipeline = sharp(input, { limitInputPixels: LOGO_MAX_INPUT_PIXELS })
        .rotate() // EXIF orientation; first frame only for animated WebP
      if (crop) pipeline = pipeline.extract({ left: crop.x, top: crop.y, width: crop.width, height: crop.height })
      out = await pipeline
        .toColorspace('srgb')
        .resize(side, side, { fit: 'inside', withoutEnlargement: true })
        .png({ compressionLevel: 9 })
        .toBuffer({ resolveWithObject: true })
      if (out.data.length <= LOGO_MASTER_MAX_BYTES || side <= LOGO_MIN_LONG_SIDE) break
      side = Math.max(LOGO_MIN_LONG_SIDE, Math.floor(side * 0.8))
    }
    const master = out.data
    const [icon32, icon180] = await Promise.all([
      // Favicon: transparent, the logo as large as possible.
      sharp(master).resize(32, 32, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer(),
      // apple-touch-icon: iOS paints transparency black, so it goes on white with a small margin.
      sharp(master).resize(150, 150, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 0 } })
        .extend({ top: 15, bottom: 15, left: 15, right: 15, background: { r: 255, g: 255, b: 255, alpha: 0 } })
        .flatten({ background: '#ffffff' }).removeAlpha().png().toBuffer(),
    ])
    return { hash: logoHash(master), master, icon32, icon180, width: out.info.width, height: out.info.height }
  } catch (e: any) {
    throw new LogoError(MSG_UNREADABLE)
  }
}

export function logoHash(master: Buffer): string {
  return crypto.createHash('sha256').update(master).digest('hex').slice(0, 32)
}

export { logoDir, logoFileUrl, parseManagedLogoUrl, logoIconUrl } from '@storehub/schemas'

// ─── "Quitar márgenes" ───────────────────────────────────────────────────────────────────────────

export const MSG_NO_LOGO_FOUND = 'No encontramos el logo en esta imagen.'
export const MSG_NO_MARGINS = 'Tu imagen ya no tiene márgenes que quitar.'
/** Tolerance of sharp's trim: JPEG noise makes a "white" border differ by a few levels. */
const TRIM_THRESHOLD = 25

/**
 * Rectangle that leaves out a white or transparent border (color of the top-left pixel, with
 * tolerance). Works on whatever image it is given (the browser sends a reduced copy) and answers
 * in that image's pixels, after EXIF rotation. Stores nothing.
 */
export async function findLogoBox(input: Buffer): Promise<CropRect> {
  const { width: w, height: h } = await inspectImage(input)
  // A flat image (all white, all transparent, one color) has nothing to find: sharp's trim would
  // just return it whole and the page would say "no margins".
  const stats = await sharp(input, { limitInputPixels: LOGO_MAX_INPUT_PIXELS }).stats().catch(() => null)
  if (stats && stats.channels.every((c) => c.stdev < 1)) throw new LogoError(MSG_NO_LOGO_FOUND)
  let info: sharp.OutputInfo
  try {
    ;({ info } = await sharp(input, { limitInputPixels: LOGO_MAX_INPUT_PIXELS })
      .rotate()
      .trim({ threshold: TRIM_THRESHOLD })
      .toBuffer({ resolveWithObject: true }))
  } catch {
    // sharp refuses to trim an image that is a single flat color: there is no logo to find.
    throw new LogoError(MSG_NO_LOGO_FOUND)
  }
  const x = -(info.trimOffsetLeft ?? 0)
  const y = -(info.trimOffsetTop ?? 0)
  if (info.width < 2 || info.height < 2) throw new LogoError(MSG_NO_LOGO_FOUND)
  if (x === 0 && y === 0 && info.width === w && info.height === h) throw new LogoError(MSG_NO_MARGINS)
  return { x, y, width: info.width, height: info.height }
}
