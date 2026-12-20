const SERVER_API_URL = process.env.API_URL ?? 'http://localhost:3001'
const CLIENT_API_URL = process.env.NEXT_PUBLIC_API_URL ?? ''

type FetchOptions = RequestInit & { token?: string; host?: string; _retry?: boolean }

// Token management callbacks (set by client-side layout)
let onTokenRefreshed: ((token: string) => void) | null = null
let onSessionExpired: (() => void) | null = null
let getToken: (() => string | null) | null = null
let onMustChangePassword: (() => void) | null = null

export function setAuthCallbacks(callbacks: { onRefreshed: (t: string) => void; onExpired: () => void; getToken: () => string | null; onMustChangePassword?: () => void }) {
  onTokenRefreshed = callbacks.onRefreshed
  onSessionExpired = callbacks.onExpired
  getToken = callbacks.getToken
  onMustChangePassword = callbacks.onMustChangePassword ?? null
}

let refreshPromise: Promise<string | null> | null = null

async function refreshAccessToken(): Promise<string | null> {
  if (refreshPromise) return refreshPromise
  refreshPromise = (async () => {
    try {
      const res = await fetch(`${CLIENT_API_URL}/api/auth/refresh`, { method: 'POST', credentials: 'include' })
      if (!res.ok) return null
      const { accessToken } = await res.json()
      onTokenRefreshed?.(accessToken)
      return accessToken
    } catch { return null }
    finally { refreshPromise = null }
  })()
  return refreshPromise
}

export async function api<T = any>(path: string, opts: FetchOptions = {}): Promise<T> {
  const { token, headers, host, _retry, ...rest } = opts
  const isServer = typeof window === 'undefined'
  const url = isServer ? `${SERVER_API_URL}${path}` : `${CLIENT_API_URL}${path}`

  const resolveSlug = (h: string) => {
    const hostname = h.split(':')[0]
    const parts = hostname.split('.')
    if (parts.length > 1 && parts[0] !== 'www') return parts[0]
    return process.env.NEXT_PUBLIC_DEFAULT_TENANT ?? 'demo-cafe'
  }

  const res = await fetch(url, {
    headers: {
      // FormData sets its own multipart Content-Type (with the boundary).
      ...((rest as any).body != null && !((rest as any).body instanceof FormData) && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(isServer && host && { 'x-forwarded-host': host }),
      ...(isServer && host && { 'x-tenant-slug': resolveSlug(host) }),
      ...(!isServer && (() => {
        // Check URL path for /t/:slug/ pattern
        const pathMatch = window.location.pathname.match(/^\/t\/([a-z0-9-]+)/)
        if (pathMatch) return { 'x-tenant-slug': pathMatch[1] }
        // Check hostname for subdomain
        const parts = window.location.hostname.split('.')
        const slug = parts.length > 2 && !['storehub', 'www'].includes(parts[0]) ? parts[0] : undefined
        return slug ? { 'x-tenant-slug': slug } : {}
      })()),
      ...headers,
    },
    credentials: 'include',
    ...(isServer && { cache: 'no-store' as RequestCache }),
    ...rest,
  })

  // 401 interceptor (client-side only)
  if (res.status === 401 && !isServer && !_retry && token) {
    const newToken = await refreshAccessToken()
    if (newToken) {
      return api(path, { ...opts, token: newToken, _retry: true })
    }
    onSessionExpired?.()
    throw Object.assign(new Error('Session expired'), { status: 401 })
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }))
    // The server enforces the forced password change (SEC-022): send the user to the change screen.
    if (res.status === 403 && body.code === 'must_change_password' && !isServer) onMustChangePassword?.()
    // status/code let callers distinguish transient failures (retry) from
    // definitive rejections (show the server message and stop).
    throw Object.assign(new Error(body.error ?? 'Request failed'), { status: res.status, code: body.code, ...(typeof body.serverTotal === 'number' ? { serverTotal: body.serverTotal } : {}) })
  }
  return res.json()
}
