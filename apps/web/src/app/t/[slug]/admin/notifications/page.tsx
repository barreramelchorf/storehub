'use client'
import { useState, useMemo } from 'react'
import Link from 'next/link'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useParams } from 'next/navigation'
import { api } from '@/lib/api'
import { getAuthStore } from '@/lib/store'
import { PageHeader } from '@/components/admin/PageHeader'
import { Tabs } from '@/components/admin/Tabs'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { DatePicker } from '@/components/DatePicker'
import { ApprovalsGroup } from './ApprovalsGroup'

type GroupKey = 'approvals' | 'alerts' | 'discounts'
type State = 'unseen' | 'seen' | 'all'

interface NotificationItem {
  id: string; createdAt: string; seen: boolean; severity: 'high' | 'normal'
  text?: string; who: string | null; canRegister?: boolean
  amount?: number; percent?: number | null; limited?: boolean
  sale: { id: string; total: number; createdAt: string } | null
}

const PAGE_SIZE = 20
const money = (n: number) => n.toLocaleString('es-MX', { style: 'currency', currency: 'MXN' })
const when = (iso: string) => new Date(iso).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' })

// The date filter is picked in the browser's day; the API gets exact moments (start of "from", start of the day after "to").
const startOfDay = (ymd: string) => new Date(`${ymd}T00:00:00`).toISOString()
const startOfNextDay = (ymd: string) => { const d = new Date(`${ymd}T00:00:00`); d.setDate(d.getDate() + 1); return d.toISOString() }

export default function NotificationsPage() {
  const { slug } = useParams() as { slug: string }
  const token = getAuthStore(slug)(s => s.token)!
  const [group, setGroup] = useState<GroupKey>('approvals')

  const { data: summary } = useQuery({
    queryKey: ['nav-notifications-summary'],
    queryFn: () => api('/api/admin/notifications/summary', { token }),
    refetchInterval: 60000,
  })
  // Pending approvals share their cache with the menu counter (same keys as the layout).
  const { data: pa } = useQuery({ queryKey: ['nav-pending-approval'], queryFn: () => api('/api/admin/sales?status=pending_approval', { token }), refetchInterval: 60000 })
  const { data: pd } = useQuery({ queryKey: ['nav-pending-delete'], queryFn: () => api('/api/admin/sales?status=pending_delete', { token }), refetchInterval: 60000 })
  const { data: pc } = useQuery({ queryKey: ['nav-loyalty-card-requests'], queryFn: () => api('/api/admin/sales/loyalty-requests', { token }), refetchInterval: 60000, retry: false })
  const approvalsCount = (pa?.items?.length ?? 0) + (pd?.items?.length ?? 0) + (pc?.items?.length ?? 0)

  const withCount = (label: string, n: number) => (n > 0 ? `${label} (${n > 99 ? '99+' : n})` : label)
  const tabs = [
    { key: 'approvals' as const, label: withCount('Por aprobar', approvalsCount), icon: '✅' },
    { key: 'alerts' as const, label: withCount('Cobros anormales', summary?.alerts ?? 0), icon: '⚠️' },
    { key: 'discounts' as const, label: withCount('Descuentos de cajeros', summary?.discounts ?? 0), icon: '🏷' },
  ]

  return (
    <div>
      <PageHeader title="Notificaciones" subtitle="Lo que necesita tu atención en la tienda." actions={<Tabs items={tabs} value={group} onChange={setGroup} label="Tipo de aviso" wrap />} />
      {group === 'approvals' ? <ApprovalsGroup /> : <FeedGroup key={group} group={group} slug={slug} token={token} />}
    </div>
  )
}

function FeedGroup({ group, slug, token }: { group: 'alerts' | 'discounts'; slug: string; token: string }) {
  const queryClient = useQueryClient()
  const [state, setState] = useState<State>('unseen')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [page, setPage] = useState(1)
  const [confirmAll, setConfirmAll] = useState(false)

  const isCustomDomain = typeof window !== 'undefined' && !window.location.pathname.startsWith('/t/')
  const base = isCustomDomain ? '/admin' : `/t/${slug}/admin`

  const range = useMemo(() => ({ from: from ? startOfDay(from) : '', to: to ? startOfNextDay(to) : '' }), [from, to])
  const qs = new URLSearchParams({ group, state, page: String(page), pageSize: String(PAGE_SIZE) })
  if (range.from) qs.set('from', range.from)
  if (range.to) qs.set('to', range.to)

  const { data, isLoading, isError } = useQuery({
    queryKey: ['notifications', group, state, range.from, range.to, page],
    queryFn: () => api(`/api/admin/notifications?${qs}`, { token }),
    placeholderData: (prev: any) => prev,
  })
  const items: NotificationItem[] = data?.items ?? []
  const total: number = data?.total ?? 0
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['notifications'] })
    queryClient.invalidateQueries({ queryKey: ['nav-notifications-summary'] })
  }
  const markSeen = useMutation({
    mutationFn: (ids: string[]) => api('/api/admin/notifications/seen', { method: 'POST', body: JSON.stringify({ ids }), token }),
    onSuccess: refresh,
  })
  const markAll = useMutation({
    mutationFn: () => api('/api/admin/notifications/seen-all', { method: 'POST', body: JSON.stringify({ group, from: range.from || undefined, to: range.to || undefined }), token }),
    onSuccess: () => { setConfirmAll(false); setPage(1); refresh() },
  })

  // "Registrar venta": the row keeps showing "Ver venta" after it is registered (the server marks it as seen, so a refetch
  // would take it out of the "Sin ver" list under the administrator's eyes). Only the bell and the counters refresh.
  const [registered, setRegistered] = useState<Record<string, string>>({})
  const [registerError, setRegisterError] = useState<Record<string, string>>({})
  const registerSale = useMutation({
    mutationFn: (n: NotificationItem) => api(`/api/admin/notifications/${n.id}/register-sale`, { method: 'POST', token }),
    onMutate: (n) => setRegisterError((e) => { const { [n.id]: _, ...rest } = e; return rest }),
    onSuccess: (res: { saleId: string }, n) => {
      setRegistered((r) => ({ ...r, [n.id]: res.saleId }))
      queryClient.invalidateQueries({ queryKey: ['nav-notifications-summary'] })
    },
    onError: (e: any, n) => setRegisterError((r) => ({ ...r, [n.id]: e?.message ?? 'No pudimos registrar la venta. Inténtalo de nuevo.' })),
  })
  const setFilter = (fn: () => void) => { fn(); setPage(1) }
  const saleLink = (n: NotificationItem) => {
    const s = n.sale
    const done = registered[n.id]
    if (done) return <Link href={`${base}/sales?sale=${done}`} className="text-[var(--color-primary)] hover:underline whitespace-nowrap">Ver venta</Link>
    return s && (
      <Link href={`${base}/sales?sale=${s.id}`} className="text-[var(--color-primary)] hover:underline whitespace-nowrap">
        Ver venta de {money(s.total)}
      </Link>
    )
  }
  const shownText = (n: NotificationItem) => (registered[n.id] ? 'La venta de este cobro ya quedó registrada.' : n.text)
  const registerButton = (n: NotificationItem) => n.canRegister && !n.seen && !registered[n.id] && (
    <button onClick={() => registerSale.mutate(n)} disabled={registerSale.isPending}
      className="min-h-[40px] px-3 rounded-lg bg-[var(--color-primary)] text-white text-xs font-medium disabled:opacity-50">
      {registerSale.isPending && registerSale.variables?.id === n.id ? 'Registrando…' : 'Registrar venta'}
    </button>
  )
  const registerProblem = (n: NotificationItem) => registerError[n.id] && <p role="alert" className="mt-2 text-xs text-red-600">{registerError[n.id]}</p>
  const seenButton = (n: NotificationItem) => (n.seen || registered[n.id])
    ? <span className="text-xs text-[var(--color-text)]">Visto</span>
    : <button onClick={() => markSeen.mutate([n.id])} disabled={markSeen.isPending} className="min-h-[40px] px-3 rounded-lg border border-[var(--color-border)] text-xs font-medium hover:bg-[var(--color-surface)] disabled:opacity-50">Marcar como visto</button>

  const emptyText = group === 'alerts' ? 'No hay cobros anormales.' : 'No hay descuentos de cajeros.'
  const hasFilters = state !== 'unseen' || !!from || !!to

  return (
    <div>
      <div className="card p-4 mb-4 flex flex-col gap-3 md:flex-row md:items-end">
        <div className="md:w-44">
          <label className="label" htmlFor="notif-state">Mostrar</label>
          <select id="notif-state" className="input" value={state} onChange={(e) => setFilter(() => setState(e.target.value as State))}>
            <option value="unseen">Sin ver</option>
            <option value="seen">Vistos</option>
            <option value="all">Todos</option>
          </select>
        </div>
        <div className="md:w-44"><span className="label">Desde</span><DatePicker value={from} onChange={(v) => setFilter(() => setFrom(v))} /></div>
        <div className="md:w-44"><span className="label">Hasta</span><DatePicker value={to} onChange={(v) => setFilter(() => setTo(v))} /></div>
        {(from || to) && <button className="text-xs text-[var(--color-primary)] hover:underline text-left md:pb-2" onClick={() => setFilter(() => { setFrom(''); setTo('') })}>Quitar fechas</button>}
        <div className="md:ml-auto">
          <button className="btn-secondary w-full md:w-auto min-h-[40px]" disabled={total === 0 || state === 'seen' || markAll.isPending} onClick={() => setConfirmAll(true)}>Marcar todo como visto</button>
        </div>
      </div>

      {isLoading && <p className="text-sm text-[var(--color-text)]">Cargando…</p>}
      {isError && <div className="card p-6 text-center text-sm text-red-600">No pudimos cargar los avisos. Inténtalo de nuevo.</div>}

      {!isLoading && !isError && items.length === 0 && (
        <div className="card p-8 text-center text-[var(--color-text)]">
          <p className="text-3xl mb-2">✅</p>
          <p>{hasFilters ? 'No hay avisos con estos filtros.' : emptyText}</p>
        </div>
      )}

      {items.length > 0 && (
        <>
          {/* Desktop table */}
          <div className="hidden md:block card overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-[var(--color-border)] bg-[var(--color-surface)]">
                  <th className="p-3 text-left table-header">Cuándo</th>
                  {group === 'alerts'
                    ? <th className="p-3 text-left table-header">Qué pasó</th>
                    : <><th className="p-3 text-left table-header">Cajero</th><th className="p-3 text-right table-header">Descuento</th><th className="p-3 text-right table-header">% de la venta</th></>}
                  <th className="p-3 text-left table-header">Venta</th>
                  <th className="p-3 text-right table-header"></th>
                </tr>
              </thead>
              <tbody>
                {items.map((n) => (
                  <tr key={n.id} className={`border-b border-[var(--color-border)] ${n.seen ? 'opacity-60' : ''}`}>
                    <td className="p-3 whitespace-nowrap text-xs">{when(n.createdAt)}</td>
                    {group === 'alerts'
                      ? <td className="p-3">
                          {n.severity === 'high' && <span className="mr-2 text-xs px-2 py-0.5 rounded-full bg-red-50 text-red-600">Importante</span>}
                          {shownText(n)}{n.who ? <span className="text-xs text-[var(--color-text)]"> · {n.who}</span> : null}
                        </td>
                      : <><td className="p-3">{n.who ?? '—'}</td>
                          <td className="p-3 text-right font-medium">{money(n.amount ?? 0)}</td>
                          <td className="p-3 text-right">{n.percent != null ? `${n.percent}%` : '—'}{n.limited ? <span className="block text-xs text-[var(--color-text)]">Se ajustó al máximo</span> : null}</td></>}
                    <td className="p-3">{saleLink(n) || <span className="text-xs text-[var(--color-text)]">—</span>}</td>
                    <td className="p-3 text-right"><div className="flex items-center justify-end gap-2">{registerButton(n)}{seenButton(n)}</div>{registerProblem(n)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile cards */}
          <div className="md:hidden space-y-3">
            {items.map((n) => (
              <div key={n.id} className={`card p-4 ${n.seen ? 'opacity-60' : ''}`}>
                <div className="flex justify-between items-start gap-2 mb-1">
                  <p className="text-xs text-[var(--color-text)]">{when(n.createdAt)}</p>
                  {group === 'alerts'
                    ? (n.severity === 'high' ? <span className="text-xs px-2 py-0.5 rounded-full bg-red-50 text-red-600">Importante</span> : null)
                    : <p className="font-bold text-[var(--color-text-dark)]">{money(n.amount ?? 0)}{n.percent != null ? ` · ${n.percent}%` : ''}</p>}
                </div>
                {group === 'alerts'
                  ? <p className="text-sm text-[var(--color-text-dark)]">{shownText(n)}{n.who ? <span className="text-xs text-[var(--color-text)]"> · {n.who}</span> : null}</p>
                  : <p className="text-sm text-[var(--color-text-dark)]">{n.who ?? '—'} dio un descuento{n.limited ? ' (se ajustó al máximo)' : ''}</p>}
                <div className="mt-3 flex items-center justify-between gap-2 text-sm">
                  <span>{saleLink(n)}</span>
                  <div className="flex items-center gap-2">{registerButton(n)}{seenButton(n)}</div>
                </div>
                {registerProblem(n)}
              </div>
            ))}
          </div>

          <div className="mt-4 flex items-center justify-between gap-2 text-sm">
            <button className="btn-secondary min-h-[40px]" disabled={page <= 1} onClick={() => setPage(page - 1)}>Anterior</button>
            <span className="text-[var(--color-text)]">Página {page} de {pages}</span>
            <button className="btn-secondary min-h-[40px]" disabled={page >= pages} onClick={() => setPage(page + 1)}>Siguiente</button>
          </div>
        </>
      )}

      <ConfirmDialog
        open={confirmAll}
        title="Marcar todo como visto"
        message={`Se marcarán como vistos todos los avisos sin ver de este grupo${from || to ? ' dentro de las fechas elegidas' : ''}.`}
        confirmLabel="Marcar como visto"
        danger={false}
        loading={markAll.isPending}
        onConfirm={() => markAll.mutate()}
        onCancel={() => setConfirmAll(false)}
      />
    </div>
  )
}
