/**
 * Server-side pieces of the loyalty card visuals:
 *  - member codes (short QR payload),
 *  - PNG rendering of the stamp grid (Apple strip image, Google hero image).
 * The geometry/state logic lives in @storehub/schemas so the admin preview draws the same.
 */
import crypto from 'node:crypto'
import sharp from 'sharp'
import {
  MEMBER_CODE_ALPHABET, MEMBER_CODE_LENGTH, buildStampsSvg, type StampColors,
} from '@storehub/schemas'

/** Random member code (8 chars of Crockford base32 → 32^8 ≈ 1.1e12 combinations). */
export function generateMemberCode(): string {
  const bytes = crypto.randomBytes(MEMBER_CODE_LENGTH)
  let out = ''
  for (let i = 0; i < MEMBER_CODE_LENGTH; i++) out += MEMBER_CODE_ALPHABET[bytes[i] % 32]
  return out
}

/**
 * Apple storeCard strip: 375x123 pt (Apple PassKit guide, "Images Fill Their Allotted
 * Space"), rendered at 1x/2x/3x. The primary fields are drawn ON TOP of the strip, so
 * passes with stamps leave primaryFields empty.
 */
export const APPLE_STRIP = { width: 375, height: 123 } as const

/**
 * Google hero image: full width under the pass data. Google recommends ~5:4 (1032x812)
 * and warns against "thin rectangular images"; the stamp grid is wide, so we use 2:1,
 * centered with top/bottom padding (Google: "Include 20dp padding on the top and bottom").
 */
export const GOOGLE_HERO = { width: 1032, height: 516 } as const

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
  const make = (k: number) => renderStampsPng({
    filled, total, colors, width: APPLE_STRIP.width * k, height: APPLE_STRIP.height * k, padY: 0.04,
  })
  const [x1, x2, x3] = await Promise.all([make(1), make(2), make(3)])
  return { 'strip.png': x1, 'strip@2x.png': x2, 'strip@3x.png': x3 }
}
