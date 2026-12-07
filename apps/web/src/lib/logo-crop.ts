/**
 * Crop arithmetic of the logo cropper. The cropper shows a REDUCED copy of the photo (a 40 MP photo
 * would crash a phone's browser); the server needs the rectangle in pixels of the ORIGINAL image
 * (after the EXIF rotation, which the browser has already applied to both sizes).
 */
export interface Area { x: number; y: number; width: number; height: number }
export interface Size { width: number; height: number }

/** Same minimum as the server (apps/api .../logo-image.ts LOGO_MIN_LONG_SIDE): long side of the zone. */
export const MIN_LONG_SIDE = 660
/** Rounding slack: a crop within this many pixels of the whole image is the whole image. */
export const FULL_TOLERANCE_PX = 2

/** Rectangle of the reduced copy -> rectangle of the original, integers, always inside the image. */
export function toOriginalCrop(area: Area, copy: Size, original: Size): Area {
  const fx = original.width / copy.width
  const fy = original.height / copy.height
  const x = Math.min(Math.max(0, Math.round(area.x * fx)), original.width - 1)
  const y = Math.min(Math.max(0, Math.round(area.y * fy)), original.height - 1)
  const width = Math.max(1, Math.min(Math.round(area.width * fx), original.width - x))
  const height = Math.max(1, Math.min(Math.round(area.height * fy), original.height - y))
  return { x, y, width, height }
}

export function isWholeImage(crop: Area, original: Size): boolean {
  return crop.x <= FULL_TOLERANCE_PX && crop.y <= FULL_TOLERANCE_PX
    && original.width - (crop.x + crop.width) <= FULL_TOLERANCE_PX
    && original.height - (crop.y + crop.height) <= FULL_TOLERANCE_PX
}

export function isTooSmall(crop: Area): boolean {
  return Math.max(crop.width, crop.height) < MIN_LONG_SIDE
}

export const MSG_CROP_NOT_APPLIED = 'No se pudo recortar. Intenta de nuevo en un minuto.'

/**
 * A server that does not know the crop (an older version during a deploy) ignores the extra fields,
 * stores the WHOLE image and does not answer `cropped: true`. That file must not be used as if it
 * were the zone the user chose.
 */
export function assertCropApplied(sentCrop: boolean, answer: { cropped?: boolean }): void {
  if (sentCrop && answer.cropped !== true) throw new Error(MSG_CROP_NOT_APPLIED)
}
