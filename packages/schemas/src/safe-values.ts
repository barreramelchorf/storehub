/**
 * Values that end up in a link or in CSS must be checked in ONE place, both when they are saved and when they
 * are drawn (a value saved before the check existed is still in the database).
 * No dependencies: the API, the web app and the schemas all import this file.
 */

const HEX6 = /^#[0-9a-f]{6}$/

/**
 * `#RRGGBB` in lowercase, or null. Also accepts what is safe to read as a hex color: `#abc`, `ABC123` (no `#`).
 * Names, `rgb()`, `url(...)`, anything with extra characters: null.
 */
export function normalizeHexColor(value: unknown): string | null {
  if (typeof value !== 'string') return null
  let v = value.trim().toLowerCase()
  if (v.startsWith('#')) v = v.slice(1)
  if (/^[0-9a-f]{3}$/.test(v)) v = v.split('').map((c) => c + c).join('')
  v = '#' + v
  return HEX6.test(v) ? v : null
}

/**
 * Same check for colors already stored: a valid `#RRGGBB` is returned exactly as stored (its case feeds the pass image
 * versions, so it must not change), anything else goes through normalizeHexColor.
 */
export function validHexColor(value: unknown): string | null {
  if (typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.trim())) return value.trim()
  return normalizeHexColor(value)
}

/** Color to draw: the value when it is a valid hex color, else `fallback`. */
export function hexColorOr<F extends string | undefined>(value: unknown, fallback: F): string | F {
  return validHexColor(value) ?? fallback
}

/**
 * A link that is safe to put in `href`, or null. Only https (http is upgraded to https). A bare domain such as
 * `facebook.com/xalli` gets `https://`. `javascript:`, `data:`, `vbscript:`, `file:`, `//host`, links with
 * credentials, spaces or control characters, and hosts without a dot are refused.
 */
export function normalizeHref(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const s = value.trim()
  // Browsers ignore tabs and line breaks inside a scheme ("java\nscript:"): any whitespace or control character is refused.
  if (!s || s.length > 2048 || /[\u0000-\u0020\u007f-\u009f<>"'`\\]/.test(s)) return null
  let candidate: string
  if (s.startsWith('//')) candidate = 'https:' + s
  else if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[a-z0-9.-]+:\d+(?:[/?#]|$)/i.test(s)) {
    // Has a scheme (and is not "host:port"): only http(s) passes.
    if (!/^https?:\/\//i.test(s)) return null
    candidate = s
  } else candidate = 'https://' + s
  let url: URL
  try { url = new URL(candidate) } catch { return null }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username || url.password) return null
  if (!url.hostname.includes('.') || !/^[a-z0-9.-]+$/.test(url.hostname)) return null
  url.protocol = 'https:'
  return url.href
}

/** `href` to render: the normalized https link, or undefined (render no link). */
export function safeHref(value: unknown): string | undefined {
  return normalizeHref(value) ?? undefined
}
