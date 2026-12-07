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

/** Validate and re-encode an uploaded image. Throws LogoError (user-facing) when it cannot be a logo. */
export async function normalizeLogo(input: Buffer): Promise<NormalizedLogo> {
  if (input.length === 0) {
    throw new LogoError('La imagen llegó vacía (0 bytes). Si viene de iCloud, descárgala primero e intenta de nuevo.')
  }
  if (input.length > LOGO_MAX_UPLOAD_BYTES) {
    throw new LogoError('La imagen pesa más de 10 MB. Elige una más ligera.')
  }
  let meta: sharp.Metadata
  try {
    meta = await sharp(input, { limitInputPixels: LOGO_MAX_INPUT_PIXELS }).metadata()
  } catch (e: any) {
    if (/pixel limit/i.test(e?.message ?? '')) throw new LogoError('La imagen tiene demasiados píxeles. Usa una de máximo 40 megapíxeles.')
    throw new LogoError('No se pudo leer la imagen. Sube un archivo PNG, JPG o WebP.')
  }
  // The decoder decides, not the file name or the Content-Type header sent by the browser.
  if (meta.format !== 'png' && meta.format !== 'jpeg' && meta.format !== 'webp') {
    throw new LogoError('Formato no permitido. Sube un archivo PNG, JPG o WebP (no SVG ni GIF).')
  }
  // EXIF orientations 5-8 swap width and height.
  const swapped = (meta.orientation ?? 1) >= 5
  const w = (swapped ? meta.height : meta.width) ?? 0
  const h = (swapped ? meta.width : meta.height) ?? 0
  if (Math.max(w, h) < LOGO_MIN_LONG_SIDE) {
    throw new LogoError(`La imagen es muy pequeña (${w}×${h}). Debe medir al menos ${LOGO_MIN_LONG_SIDE} px por el lado más largo para verse bien en las tarjetas.`)
  }

  try {
    let side = LOGO_MASTER_MAX_PX
    let out: { data: Buffer; info: sharp.OutputInfo }
    for (;;) {
      out = await sharp(input, { limitInputPixels: LOGO_MAX_INPUT_PIXELS })
        .rotate() // EXIF orientation; first frame only for animated WebP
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
    throw new LogoError('No se pudo procesar la imagen. Prueba con otro archivo PNG, JPG o WebP.')
  }
}

export function logoHash(master: Buffer): string {
  return crypto.createHash('sha256').update(master).digest('hex').slice(0, 32)
}

export { logoDir, logoFileUrl, parseManagedLogoUrl, logoIconUrl } from '@storehub/schemas'
