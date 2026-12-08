// Plain HTTP client for the e2e suite. Must not import 'vitest' (global-setup uses it too).
export const API_URL = process.env.E2E_API_URL ?? 'http://localhost:3001'
export const WEB_URL = process.env.E2E_WEB_URL ?? 'http://localhost:3000'

export interface Store {
  id: string
  slug: string
  adminToken: string
  cashierToken: string
  adminId: string
  cashierId: string
  categoryId: string
  /** Product costing 100.00, stock 50. Has the extra "Shot extra" (+5.00) assigned. */
  productId: string
  productPrice: number
  /** Product costing 40.00, stock 50, no extras. */
  plainProductId: string
  extraId: string
  extraPrice: number
}

export interface CallOptions {
  slug?: string
  token?: string
  body?: unknown
  headers?: Record<string, string>
}

export interface ApiResult<T = any> {
  status: number
  body: T
  headers: Headers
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
  return { status: res.status, body: parsed, headers: res.headers }
}

export interface World {
  a: Store
  b: Store
}
