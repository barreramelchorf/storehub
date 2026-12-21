// Plain HTTP client for setup-time and verification calls (no browser involved).
import { API_URL, PLATFORM_KEY } from './env'

export interface CallOptions {
  slug?: string
  token?: string
  body?: unknown
  headers?: Record<string, string>
}

export interface ApiResult<T = any> {
  status: number
  body: T
}

export async function call<T = any>(method: string, path: string, opts: CallOptions = {}): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) }
  if (opts.slug) headers['x-tenant-slug'] = opts.slug
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  let body: string | undefined
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  const res = await fetch(`${API_URL}${path}`, { method, headers, body })
  const text = await res.text()
  let parsed: any = text
  try { parsed = text ? JSON.parse(text) : null } catch { /* keep text */ }
  return { status: res.status, body: parsed }
}

export const platform = (method: string, path: string, body?: unknown) =>
  call(method, path, { headers: { 'x-platform-key': PLATFORM_KEY }, body })

export async function must<T = any>(label: string, p: Promise<ApiResult<T>>, expected = [200, 201]): Promise<T> {
  const res = await p
  if (!expected.includes(res.status)) {
    throw new Error(`Browser e2e setup failed at "${label}": HTTP ${res.status} ${JSON.stringify(res.body)}`)
  }
  return res.body
}
