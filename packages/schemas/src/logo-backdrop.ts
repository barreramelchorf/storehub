/**
 * Color behind a logo inside Google Wallet's circle (and behind the Apple notification icon): the pass color when the logo
 * has any transparency, otherwise the color of its top-left corner, so a JPEG with a white background shows a white circle
 * instead of a white square on the card color.
 *
 * One rule for the server (apps/api .../logo-images.ts, pixels from sharp) and the panel preview (PassPreview, pixels from
 * a canvas). `rgba` is the image as RGBA bytes, row by row from the top-left corner. No Zod: the landing imports it.
 */
export function logoBackdropHex(rgba: ArrayLike<number>, passBgHex: string): string {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return passBgHex
  if (rgba.length < 3) return passBgHex
  const h = (n: number) => n.toString(16).padStart(2, '0')
  return `#${h(rgba[0])}${h(rgba[1])}${h(rgba[2])}`
}
