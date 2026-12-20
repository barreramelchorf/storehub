/**
 * Visual stamp counter for loyalty passes (Apple strip image, Google hero image and the
 * admin preview). Pure functions shared by the API (renders PNG with sharp) and the web
 * (renders the SVG inline), so every place draws the exact same card.
 */

import { getStampIcon } from './stamp-icons'
import { validHexColor } from './safe-values'

/** Programs with a reward threshold above this show only the number (no stamps). */
export const MAX_STAMPS = 10

export interface StampColors {
  /** Image background (defaults to the pass background color). */
  background: string
  /** Circle behind each stamp. */
  circle: string
  /** Earned stamp. */
  filled: string
  /** Not-yet-earned stamp. */
  empty: string
  /** Icon id (see STAMP_ICONS); unknown/empty = star. */
  icon?: string
}

export const DEFAULT_STAMP_COLORS: Omit<StampColors, 'background'> = {
  circle: '#FBE9CF',
  filled: '#F2B33D',
  empty: '#F3D9A8',
}

export type StampState =
  | { mode: 'number'; points: number }
  | {
      mode: 'stamps'
      /** Stamps lit in the current cycle (0..total-1). */
      filled: number
      /** Stamps per reward (= reward threshold, 1..MAX_STAMPS). */
      total: number
      /** Completed cycles not redeemed yet (each one is a reward ready to claim). */
      rewardsReady: number
      /** Stamps missing to complete the current cycle. */
      remaining: number
    }

/**
 * How the card shows the balance. Every point is a stamp; when the stamps reach the
 * threshold a reward is "ready" and the counter starts over (display only: the stored
 * balance is untouched, redeeming subtracts the threshold).
 */
export function stampState(points: number, threshold: number | null | undefined): StampState {
  const p = Math.max(0, Math.floor(points))
  if (!threshold || threshold <= 0 || threshold > MAX_STAMPS) return { mode: 'number', points: p }
  const total = Math.floor(threshold)
  const filled = p % total
  return { mode: 'stamps', filled, total, rewardsReady: Math.floor(p / total), remaining: total - filled }
}

/**
 * One rule for every card (stamps or number): progress toward the next prize and how many
 * prizes are waiting. Reaching the threshold adds a prize and the counter starts over.
 * Without a threshold there are no prizes (null).
 */
export function rewardProgress(points: number, threshold: number | null | undefined):
  { current: number; threshold: number; prizes: number } | null {
  if (!threshold || threshold <= 0) return null
  const p = Math.max(0, Math.floor(points))
  const t = Math.floor(threshold)
  return { current: p % t, threshold: t, prizes: Math.floor(p / t) }
}

/**
 * Whether a points movement (balance went from `before` to `after`) earned a new prize.
 * Used to notify "¡Ganaste un premio!" only on the scan that crosses the threshold
 * (never on a redemption or when the balance goes down).
 */
export function earnedPrizeNow(before: number, after: number, threshold: number | null | undefined): boolean {
  const a = rewardProgress(after, threshold)
  const b = rewardProgress(before, threshold)
  return !!a && !!b && after > before && a.prizes > b.prizes
}

/** Pass background when nothing valid is set (same neutral slate as the API's DEFAULT_BRANDING.bgColor). */
const DEFAULT_PASS_BACKGROUND = '#1f2937'
function color(value: string | undefined, fallback: string): string {
  return validHexColor(value) ?? fallback
}

export function resolveStampColors(
  branding: { stampBgColor?: string; stampCircleColor?: string; stampFilledColor?: string; stampEmptyColor?: string; stampIcon?: string; bgColor?: string },
  passBackground: string,
): StampColors {
  return {
    // `passBackground` is the fallback of a chain that ends in SVG/PNG: it is checked too, never trusted.
    background: color(branding.stampBgColor, color(branding.bgColor, color(passBackground, DEFAULT_PASS_BACKGROUND))),
    circle: color(branding.stampCircleColor, DEFAULT_STAMP_COLORS.circle),
    filled: color(branding.stampFilledColor, DEFAULT_STAMP_COLORS.filled),
    empty: color(branding.stampEmptyColor, DEFAULT_STAMP_COLORS.empty),
    icon: getStampIcon(branding.stampIcon).id,
  }
}

/** Rows x columns: up to 5 per row, two rows for 6..10 (like a paper stamp card). */
export function stampGrid(total: number): { rows: number; cols: number } {
  if (total <= 5) return { rows: 1, cols: total }
  return { rows: 2, cols: Math.ceil(total / 2) }
}

/**
 * SVG of the stamp grid, sized width x height, stamps centered with padding. `filled`
 * stamps are drawn first (left to right, top to bottom).
 */
export function buildStampsSvg(opts: {
  filled: number
  total: number
  width: number
  height: number
  colors: StampColors
  /** Vertical padding as a fraction of the height (Google asks for breathing room). */
  padY?: number
  /** Horizontal padding as a fraction of the width (safety margin if the wallet crops the sides). */
  padX?: number
}): string {
  const { width: W, height: H, colors } = opts
  const total = Math.max(1, Math.min(MAX_STAMPS, Math.floor(opts.total)))
  const filled = Math.max(0, Math.min(total, Math.floor(opts.filled)))
  const { rows, cols } = stampGrid(total)
  const icon = getStampIcon(colors.icon)
  // Columns spread over the full width and rows over the full height (independently), like a
  // paper stamp card: with 2 rows the circles stay big instead of shrinking to square cells.
  const padY = H * (opts.padY ?? 0.04)
  const padX = W * (opts.padX ?? 0.03)
  const cellW = (W - 2 * padX) / cols
  const cellH = (H - 2 * padY) / rows
  const radius = Math.min(cellW, cellH) * 0.47
  const x0 = padX
  const y0 = padY
  const parts: string[] = []
  for (let i = 0; i < total; i++) {
    const row = Math.floor(i / cols)
    const col = i % cols
    // Center a shorter last row (e.g. 7 stamps = 4 + 3).
    const inRow = row === rows - 1 ? total - cols * (rows - 1) : cols
    const rowOffset = ((cols - inRow) * cellW) / 2
    const cx = x0 + rowOffset + col * cellW + cellW / 2
    const cy = y0 + row * cellH + cellH / 2
    parts.push(`<circle cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="${radius.toFixed(2)}" fill="${colors.circle}"/>`)
    const tone = i < filled ? colors.filled : colors.empty
    const size = radius * 1.25
    const k = size / icon.viewBox
    const paint = icon.stroke
      ? `fill="none" stroke="${tone}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"`
      : `fill="${tone}"`
    parts.push(`<g transform="translate(${(cx - size / 2).toFixed(2)} ${(cy - size / 2).toFixed(2)}) scale(${k.toFixed(5)})" ${paint}>${icon.body}</g>`)
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
    `<rect width="${W}" height="${H}" fill="${colors.background}"/>${parts.join('')}</svg>`
}

/**
 * Fallback logo/icon when the program has no logo: one pending stamp, i.e. the stamp circle
 * with the icon in the "empty" color. As the pass icon it sits on a square of the stamp
 * background (iOS rounds the corners); as the card logo it has a transparent background.
 */
export function buildPassIconSvg(colors: StampColors, size: number, opts: { transparent?: boolean } = {}): string {
  const icon = getStampIcon(colors.icon)
  const r = size * 0.44
  const inner = r * 1.25
  const k = inner / icon.viewBox
  const off = ((size - inner) / 2).toFixed(2)
  const c = (size / 2).toFixed(2)
  const paint = icon.stroke
    ? `fill="none" stroke="${colors.empty}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"`
    : `fill="${colors.empty}"`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
    (opts.transparent ? '' : `<rect width="${size}" height="${size}" fill="${colors.background}"/>`) +
    `<circle cx="${c}" cy="${c}" r="${r.toFixed(2)}" fill="${colors.circle}"/>` +
    `<g transform="translate(${off} ${off}) scale(${k.toFixed(5)})" ${paint}>${icon.body}</g></svg>`
}

/**
 * Bump when buildStampsSvg's geometry changes: the image URL changes, so Google Wallet
 * downloads the new picture instead of serving its cached copy.
 * v2 (2026-12-01): columns/rows spread over the full width/height (bigger circles).
 * v3 (2026-12-01): Apple strip 375x144 pt (what current iPhones show) + side margin.
 */
export const STAMP_LAYOUT_VERSION = 3

/** Short stable hash of the inputs that change the picture (for cache-busting URLs). */
export function stampImageVersion(total: number, colors: StampColors): string {
  const s = `L${STAMP_LAYOUT_VERSION}|${total}|${colors.background}|${colors.circle}|${colors.filled}|${colors.empty}|${colors.icon ?? ''}`.toLowerCase()
  let h = 2166136261
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
  return (h >>> 0).toString(36)
}

// ─── Member code (QR payload) ────────────────────────────────────────────────

/** Crockford base32 alphabet: no I, L, O, U (avoids 1/I/L and 0/O confusion). */
export const MEMBER_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export const MEMBER_CODE_LENGTH = 8

/**
 * Normalize what a scanner or a cashier typed into a member code: uppercase, drop spaces
 * and hyphens, map the look-alikes (O→0, I/L→1). Returns null if it is not a valid code.
 */
export function normalizeMemberCode(input: string): string | null {
  const s = input.trim().toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  if (s.length !== MEMBER_CODE_LENGTH) return null
  for (const ch of s) if (!MEMBER_CODE_ALPHABET.includes(ch)) return null
  return s
}
