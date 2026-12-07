/**
 * Browser-facing URL of a file served by the API (`/api/public/storage/...`).
 * In production the web and the API share the host, so a relative path works; in Docker Compose
 * (and any setup where NEXT_PUBLIC_API_URL points elsewhere) the API origin must be prepended.
 * Absolute URLs (logos set by hand through the API) are returned as they are.
 */
export function assetUrl(url: string | null | undefined): string {
  if (!url) return ''
  if (/^(https?:\/\/|blob:|data:)/i.test(url)) return url // blob:/data: = a picture still in the browser (cropper preview)
  const base = process.env.NEXT_PUBLIC_API_URL ?? ''
  return `${base}${url.startsWith('/') ? '' : '/'}${url}`
}
