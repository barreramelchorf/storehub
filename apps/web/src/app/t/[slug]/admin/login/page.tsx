'use client'
import { useState } from 'react'
import { useRouter, useParams } from 'next/navigation'
import { getAuthStore } from '@/lib/store'
import { storeProductsOf } from '@storehub/schemas'

export default function LoginPage() {
  const [identifier, setIdentifier] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const router = useRouter()
  const params = useParams()
  const searchParams = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '')
  const expired = searchParams.get('expired') === '1'
  const slug = params.slug as string
  const setToken = getAuthStore(slug)(s => s.setToken)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    setLoading(true)
    try {
      const isEmail = identifier.includes('@')
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-tenant-slug': slug },
        body: JSON.stringify({ ...(isEmail ? { email: identifier } : { username: identifier }), password }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? 'No se pudo iniciar sesión. Intenta de nuevo.')
      setToken(data.accessToken)
      const isCustomDomain = !window.location.pathname.startsWith('/t/')
      const base = isCustomDomain ? '/admin' : `/t/${slug}/admin`
      if (data.mustChangePassword) {
        router.push(`${base}/change-password`)
      } else {
        // Redirect to first allowed page based on permissions
        const perms: string[] = (() => {
          try {
            const payload = data.accessToken.split('.')[1]
            const padded = payload + '='.repeat((4 - payload.length % 4) % 4)
            return JSON.parse(atob(padded)).permissions ?? []
          } catch { return [] }
        })()
        // A Loyalty-only store has no dashboard, POS, sales or inventory: go straight to Lealtad. If the store info
        // cannot be read, fall through to the permission rules (the layout redirects anyway once it loads).
        const info = await fetch('/api/public/info', { headers: { 'x-tenant-slug': slug } }).then(r => (r.ok ? r.json() : null)).catch(() => null)
        const posOn = storeProductsOf(info?.config).pos
        const routes = posOn ? [
          { path: '', perm: 'analytics.view' },
          { path: '/pos', perm: 'sales.create' },
          { path: '/sales', perm: 'sales.view' },
          { path: '/inventory', perm: 'inventory.view' },
        ] : [
          { path: '/loyalty', perm: 'loyalty.manage' },
          { path: '/loyalty', perm: 'loyalty.scan' },
        ]
        const first = routes.find(r => perms.includes(r.perm))
        router.push(`${base}${first?.path ?? ''}`)
      }
    } catch (err: any) { setError(err.message) }
    finally { setLoading(false) }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-[var(--color-surface)]">
      <div className="w-full max-w-sm">
        <h1 className="text-2xl font-bold text-[var(--color-text-dark)] text-center mb-2">{slug}</h1>
        <p className="text-sm text-[var(--color-text)] text-center mb-8">Inicia sesión en tu panel</p>
        <form onSubmit={handleSubmit} className="card p-8 space-y-4">
          {expired && <p className="text-amber-600 text-sm text-center bg-amber-50 rounded-lg py-2">Tu sesión ha expirado. Inicia sesión de nuevo.</p>}
          {error && <p className="text-red-500 text-sm text-center bg-red-50 rounded-lg py-2">{error}</p>}
          <div><label className="label">Usuario o Email</label><input type="text" value={identifier} onChange={e => setIdentifier(e.target.value)} className="input" required /></div>
          <div><label className="label">Contraseña</label><div className="relative"><input type={showPassword ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)} className="input pr-10" required /><button type="button" onClick={() => setShowPassword(v => !v)} aria-label="Mostrar u ocultar contraseña" className="absolute right-0 top-1/2 inline-flex h-11 w-11 -translate-y-1/2 items-center justify-center text-[var(--color-text)] hover:text-[var(--color-text-dark)]">{showPassword ? <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg> : <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>}</button></div></div>
          <button type="submit" disabled={loading} className="btn-primary w-full">{loading ? 'Entrando...' : 'Entrar'}</button>
        </form>
      </div>
    </div>
  )
}
