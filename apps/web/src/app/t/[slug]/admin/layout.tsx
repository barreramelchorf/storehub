'use client'
import { hexColorOr } from '@storehub/schemas/safe-values'
import { useHydrated, getAuthStore } from '@/lib/store'
import { useRouter, usePathname, useParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { startProactiveRefresh } from '@/lib/auth'
import { setAuthCallbacks } from '@/lib/api'
import { api } from '@/lib/api'
import Link from 'next/link'
import { storeProductsOf } from '@storehub/schemas'
import { canAccessNav } from '@/lib/admin-nav'

export default function TenantAdminLayout({ children }: { children: React.ReactNode }) {
  const params = useParams()
  const slug = params.slug as string
  const store = getAuthStore(slug)
  const queryClient = useQueryClient()
  const token = store(s => s.token)
  const setToken = store(s => s.setToken)
  const router = useRouter()
  const pathname = usePathname()
  const hydrated = useHydrated()
  const [menuOpen, setMenuOpen] = useState(false)

  const tokenUserId = (() => {
    if (!token) return null
    try {
      const payload = token.split('.')[1]
      const padded = payload + '='.repeat((4 - payload.length % 4) % 4)
      return JSON.parse(atob(padded)).userId as string
    } catch { return null }
  })()
  // Pending forced password change (the server enforces it too: every other route answers 403 must_change_password).
  const mustChangePassword = (() => {
    if (!token) return false
    try {
      const payload = token.split('.')[1]
      return JSON.parse(atob(payload + '='.repeat((4 - payload.length % 4) % 4))).mustChangePassword ?? false
    } catch { return false }
  })()
  const cacheIdentity = token ? `${slug}:${tokenUserId ?? 'unknown'}` : null
  const previousCacheIdentity = useRef<string | null>(cacheIdentity)

  // Clear the cache only when a previous identity ends (logout or a different user), so one user's data
  // never shows for another (SEC-001). Do NOT clear when the token first appears (null → user): on a page
  // reload the token arrives right after the first render, when the page has already started its queries,
  // and clearing then orphans them (the dashboard stayed in "Cargando..." forever). Logout already passes
  // through null, which clears, so a later login starts with an empty cache.
  useEffect(() => {
    const previous = previousCacheIdentity.current
    if (previous !== null && previous !== cacheIdentity) queryClient.clear()
    previousCacheIdentity.current = cacheIdentity
  }, [cacheIdentity, queryClient])

  // On custom domains, URLs are /admin/* not /t/:slug/admin/*
  const isCustomDomain = typeof window !== 'undefined' && !window.location.pathname.startsWith('/t/')
  const base = isCustomDomain ? '/admin' : `/t/${slug}/admin`
  const isLoginPage = pathname.endsWith('/admin/login')

  // Extract permissions from token
  const userPermissions: string[] = (() => {
    if (!token) return []
    try {
      const payload = token.split('.')[1]
      const padded = payload + '='.repeat((4 - payload.length % 4) % 4)
      return JSON.parse(atob(padded)).permissions ?? []
    } catch { return [] }
  })()

  // Load tenant config for branding (uses public endpoint, no permissions needed)
  const { data: tenantConfig, isError: tenantConfigError } = useQuery({
    queryKey: ['tenant-config'],
    queryFn: () => api('/api/public/info', { token: token! }),
    enabled: !!token,
  })

  // `pos: true` items belong to the POS product: a Loyalty-only store (config.modules.pos === false) never shows them,
  // whatever the role's permissions. The tenant config is loaded below; until it arrives POS counts as on.
  const allNav: { href: string; label: string; icon: string; permission: string; alsoPermissions?: string[]; module?: string; pos?: boolean }[] = [
    { href: base, label: 'Dashboard', icon: '📊', permission: 'analytics.view', pos: true },
    { href: `${base}/pos`, label: 'Punto de Venta', icon: '🛒', permission: 'sales.create', pos: true },
    { href: `${base}/sales`, label: 'Ventas', icon: '💰', permission: 'sales.delete', pos: true },
    { href: `${base}/cash`, label: 'Caja', icon: '🧰', permission: 'cash.view', pos: true, module: 'cashSessions' },
    { href: `${base}/inventory`, label: 'Inventario', icon: '📦', permission: 'inventory.view', pos: true },
    { href: `${base}/campaigns`, label: 'Campañas', icon: '🎁', permission: 'inventory.manage', pos: true },
    // Cashiers (loyalty.scan) see Lealtad too, with only the scanner tab.
    { href: `${base}/loyalty`, label: 'Lealtad', icon: '🎟️', permission: 'loyalty.manage', alsoPermissions: ['loyalty.scan'], module: 'loyalty' },
    { href: `${base}/analytics`, label: 'Analytics', icon: '📈', permission: 'analytics.view', pos: true },
    { href: `${base}/notifications`, label: 'Notificaciones', icon: '🔔', permission: 'users.manage', pos: true },
    { href: `${base}/documents`, label: 'Documentos', icon: '📄', permission: 'documents.manage', pos: true },
    { href: `${base}/users`, label: 'Usuarios', icon: '👤', permission: 'users.manage' },
    { href: `${base}/audit`, label: 'Auditoría', icon: '🔍', permission: 'audit.view' },
    { href: `${base}/settings`, label: 'Configuración', icon: '⚙️', permission: 'settings.manage' },
  ]

  // A store whose Loyalty is off but that HAS loyalty data opens the section read-only. The server decides (it knows whether the
  // store has programs); only asked when the store's config says Loyalty is off and the user could use the section.
  const posOn = storeProductsOf(tenantConfig?.config).pos
  const canUseLoyalty = userPermissions.includes('loyalty.manage') || userPermissions.includes('loyalty.scan')
  const loyaltyOffInConfig = !!tenantConfig && !storeProductsOf(tenantConfig.config).loyalty
  const { data: loyaltyAccess, isLoading: loyaltyAccessLoading } = useQuery({
    queryKey: ['loyalty-access'],
    queryFn: () => api('/api/admin/loyalty/access', { token: token! }),
    enabled: !!token && !mustChangePassword && loyaltyOffInConfig && canUseLoyalty,
  })
  const loyaltyReadOnly = loyaltyAccess?.loyaltyReadOnly === true
  // The answer has not arrived: do not bounce someone who reloads /admin/loyalty (the menu keeps hiding the section meanwhile).
  const loyaltyAccessPending = loyaltyOffInConfig && canUseLoyalty && loyaltyAccessLoading
  // Same rule for the menu and for the redirect below: permission (or an alternative one), POS and the section's module.
  const canAccess = (n: { permission: string; alsoPermissions?: string[]; pos?: boolean; module?: string }) =>
    canAccessNav(n, userPermissions, tenantConfig?.config, !!tenantConfig, loyaltyReadOnly)
  const nav = allNav.filter(n => canAccess(n))

  // Redirect to first allowed section if user is on a page they can't access
  const isProfilePage = pathname.endsWith('/profile')
  const currentNavItem = allNav.find(n => pathname === n.href || (n.href !== base && pathname.startsWith(n.href)))
  const isOnDashboard = pathname === base || pathname === base + '/'

  useEffect(() => {
    if (!token || !hydrated || isLoginPage || isChangePasswordPage || isProfilePage) return
    if (userPermissions.length === 0) return // Token not parsed yet
    if (nav.length === 0) return // Safety: don't redirect if no nav items computed yet
    if (loyaltyAccessPending && currentNavItem?.module === 'loyalty') return // wait for the server's answer on /admin/loyalty

    // /bulk (product import) is a POS page that is not in the menu.
    const onUnauthorizedPage = (isOnDashboard && !canAccess(allNav[0])) || (!posOn && pathname.startsWith(`${base}/bulk`)) ||
      (currentNavItem && !canAccess(currentNavItem))
    if (onUnauthorizedPage) {
      router.push(nav[0].href)
    }
  }, [pathname, token, hydrated, posOn, tenantConfig, loyaltyAccessPending, loyaltyReadOnly])

  useEffect(() => {
    if (hydrated && !token && !isLoginPage) router.push(`${base}/login`)
  }, [token, isLoginPage, router, hydrated, base])

  // Proactive token refresh (checks every 60s, refreshes if expiring in <2min)
  useEffect(() => {
    if (token) {
      // Register auth callbacks for the api interceptor
      setAuthCallbacks({
        onRefreshed: (t) => setToken(t),
        onExpired: () => { setToken(null); router.push(`${base}/login?expired=1`) },
        getToken: () => store.getState().token,
        onMustChangePassword: () => router.push(`${base}/change-password`),
      })
      return startProactiveRefresh()
    }
  }, [token, base, router, setToken])

  useEffect(() => { setMenuOpen(false) }, [pathname])

  const primaryColor = hexColorOr(tenantConfig?.config?.branding?.primaryColor, '#635BFF')
  const secondaryColor = hexColorOr(tenantConfig?.config?.branding?.secondaryColor, '#0A2540')
  const tenantName = tenantConfig?.config?.meta?.title || tenantConfig?.name || slug

  // Pending approvals badge (only for admin/manager). Polls periodically.
  const canApprove = userPermissions.includes('users.manage')
  const { data: pendingApprovalData } = useQuery({
    queryKey: ['nav-pending-approval'],
    queryFn: () => api('/api/admin/sales?status=pending_approval', { token: token! }),
    enabled: !!token && !mustChangePassword && canApprove && !!tenantConfig && posOn,
    refetchInterval: 60000,
  })
  const { data: pendingDeleteData } = useQuery({
    queryKey: ['nav-pending-delete'],
    queryFn: () => api('/api/admin/sales?status=pending_delete', { token: token! }),
    enabled: !!token && !mustChangePassword && canApprove && !!tenantConfig && posOn,
    refetchInterval: 60000,
  })
  const loyaltyOnForNav = tenantConfig?.config?.modules?.loyalty === true
  const { data: cardRequestsData } = useQuery({
    queryKey: ['nav-loyalty-card-requests'],
    queryFn: () => api('/api/admin/sales/loyalty-requests', { token: token! }),
    enabled: !!token && !mustChangePassword && canApprove && !!tenantConfig && posOn && loyaltyOnForNav,
    refetchInterval: 60000,
  })
  const pendingCount = !posOn ? 0 : (pendingApprovalData?.items?.length ?? 0) + (pendingDeleteData?.items?.length ?? 0) + (cardRequestsData?.items?.length ?? 0)
  // Point alerts nobody has marked as seen yet (they need action, so they join the bell and the badge; cashier discounts do not).
  const { data: notifSummary } = useQuery({
    queryKey: ['nav-notifications-summary'],
    queryFn: () => api('/api/admin/notifications/summary', { token: token! }),
    enabled: !!token && !mustChangePassword && canApprove && !!tenantConfig && posOn,
    refetchInterval: 60000,
  })
  const unreadCount = pendingCount + (!posOn ? 0 : (notifSummary?.alerts ?? 0))

  // Dynamic page title - update on every navigation
  useEffect(() => {
    if (tenantName) document.title = `${tenantName} — Admin`
  }, [tenantName, pathname])

  // Preload every menu section in the background once the panel is idle, so the first visit to each one
  // does not wait for its code (Next only prefetches links visible on screen, and the mobile menu is
  // hidden until opened). Runs before the early returns below (hooks must run on every render).
  const navKey = nav.map(n => n.href).join('|')
  useEffect(() => {
    if (!token || !hydrated || isLoginPage || pathname.endsWith('/change-password') || nav.length === 0) return
    const run = () => nav.forEach(n => router.prefetch(n.href))
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void }
    if (w.requestIdleCallback) { const id = w.requestIdleCallback(run, { timeout: 3000 }); return () => w.cancelIdleCallback?.(id) }
    const t = setTimeout(run, 1500); return () => clearTimeout(t)
  }, [navKey, token, hydrated, isLoginPage, pathname, router])

  if (isLoginPage) return <>{children}</>
  if (!hydrated || !token) return null

  // Check if user must change password
  const isChangePasswordPage = pathname.endsWith('/change-password')

  if (mustChangePassword && !isChangePasswordPage) {
    router.push(`${base}/change-password`)
    return null
  }
  if (isChangePasswordPage) return <>{children}</>

  const cssVars = { '--color-primary': primaryColor, '--color-secondary': secondaryColor, '--color-text-dark': secondaryColor } as React.CSSProperties
  const ready = !!tenantConfig || tenantConfigError

  return (
    <div className={`min-h-screen flex bg-[var(--color-surface)] transition-opacity duration-150 ${ready ? 'opacity-100' : 'opacity-0'}`} style={cssVars}>
      {/* Notifications bell (admin/manager only, hidden when there is nothing unread) */}
      {canApprove && posOn && unreadCount > 0 && (
        <Link
          href={`${base}/notifications`}
          title={`${unreadCount} notificación(es) sin ver`}
          className="fixed top-3 right-3 md:top-4 md:right-4 z-[45] w-10 h-10 rounded-full bg-white shadow-lg border border-[var(--color-border)] flex items-center justify-center hover:scale-105 transition-transform"
        >
          <span className="text-lg">🔔</span>
          <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-red-500 text-white text-[10px] font-bold flex items-center justify-center">
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        </Link>
      )}
      <div className="fixed top-0 left-0 right-0 h-14 bg-[var(--color-secondary)] flex items-center px-4 z-40 md:hidden">
        <button onClick={() => setMenuOpen(!menuOpen)} aria-label={menuOpen ? 'Cerrar menú' : 'Abrir menú'} aria-expanded={menuOpen}
          className="-ml-2 inline-flex h-11 w-11 items-center justify-center rounded-lg text-2xl text-white hover:bg-white/10">☰</button>
        <span className="text-white font-bold ml-3">{tenantName}</span>
      </div>
      {menuOpen && <div className="fixed inset-0 bg-black/40 z-40 md:hidden" onClick={() => setMenuOpen(false)} />}
      <aside className={`fixed md:sticky md:top-0 top-0 left-0 h-full md:h-screen w-60 bg-[var(--color-secondary)] text-white p-5 flex flex-col z-50 transition-transform md:translate-x-0 ${menuOpen ? 'translate-x-0' : '-translate-x-full'}`}>
        <h2 className="text-lg font-bold mb-8 tracking-tight">{tenantName}</h2>
        <nav className="flex-1 space-y-1">
          {nav.filter((n: any) => !n.module || !!tenantConfig).map(n => (
            <Link key={n.href} href={n.href}
              className={`flex items-center gap-3 py-2.5 px-3 rounded-lg text-sm transition-colors ${(pathname === n.href || pathname === n.href.replace('/admin', `/t/${slug}/admin`)) ? 'bg-white/10 text-white' : 'text-white/60 hover:text-white hover:bg-white/5'}`}>
              <span>{n.icon}</span>{n.label}
              {n.href === `${base}/notifications` && unreadCount > 0 && (
                <span aria-label={`${unreadCount} sin ver`} className="ml-auto min-w-[20px] h-5 px-1.5 rounded-full bg-red-500 text-white text-[11px] font-bold flex items-center justify-center">{unreadCount > 99 ? '99+' : unreadCount}</span>
              )}
            </Link>
          ))}
        </nav>
        <Link href={`${base}/profile`} className="flex items-center gap-3 py-2.5 px-3 rounded-lg text-sm text-white/40 hover:text-white hover:bg-white/5 transition-colors mt-4">
          👤 Mi perfil
        </Link>
        <button onClick={() => { api('/api/auth/logout', { method: 'POST' }).catch(() => {}); setToken(null); router.push(`${base}/login`) }} className="flex items-center gap-3 py-2.5 px-3 rounded-lg text-sm text-white/40 hover:text-white hover:bg-white/5 transition-colors">
          🚪 Cerrar sesión
        </button>
      </aside>
      <main className="flex-1 min-w-0 p-6 md:p-8 overflow-x-clip pt-20 md:pt-8">{children}</main>
    </div>
  )
}
