'use client'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '@/lib/api'
import { getAuthStore } from '@/lib/store'
import { useParams } from 'next/navigation'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { formatMoney } from '@storehub/schemas/money'
import {
  CASH_MOVEMENT_CATEGORY_LABELS, CASH_MOVEMENT_REASON_MAX, CASH_MOVEMENT_REASON_MIN,
} from '@storehub/schemas/cash-movements'
import { CashTabs } from '../CashTabs'
import { MovementCard, when } from '../MovementRows'
import { PageHeader } from '@/components/admin/PageHeader'

const ALL_CATEGORIES = ['supplies', 'staff_pay', 'services', 'cash_withdrawal', 'extra_float', 'other']
const PAGE_SIZE = 25
const EMPTY = { from: '', to: '', direction: '', category: '', userId: '', sessionId: '', status: 'all' }

// Caja → Movimientos (cash.view): every cash entry/exit with filters, totals per category and for the period.
export default function CashMovementsPage() {
  const params = useParams(); const token = getAuthStore(params.slug as string)(s => s.token)!
  const queryClient = useQueryClient()
  const [f, setF] = useState(EMPTY)
  const [page, setPage] = useState(1)
  const [voidTarget, setVoidTarget] = useState<any>(null)
  const [voidReason, setVoidReason] = useState('')

  const qs = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) })
  for (const [k, v] of Object.entries(f)) if (v && !(k === 'status' && v === 'all')) qs.set(k, v)
  const { data, isLoading, isError } = useQuery({ queryKey: ['cash-movements', qs.toString()], queryFn: () => api(`/api/admin/cash-movements?${qs}`, { token }) })
  const { data: sessions } = useQuery({ queryKey: ['cash-sessions'], queryFn: () => api('/api/admin/cash-sessions?pageSize=60', { token }) })

  const set = (k: keyof typeof EMPTY, v: string) => { setF(p => ({ ...p, [k]: v })); setPage(1) }
  const voidMutation = useMutation({
    mutationFn: (v: { id: string; reason: string }) => api(`/api/admin/cash-movements/${v.id}/void`, { method: 'POST', token, body: JSON.stringify({ reason: v.reason }) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['cash-movements'] })
      queryClient.invalidateQueries({ queryKey: ['cash-sessions'] })
      queryClient.invalidateQueries({ queryKey: ['cash-session-movements'] })
      setVoidTarget(null); setVoidReason('')
    },
  })
  const reasonLen = voidReason.trim().length
  const reasonOk = reasonLen >= CASH_MOVEMENT_REASON_MIN && reasonLen <= CASH_MOVEMENT_REASON_MAX

  const totals = data?.totals
  const items: any[] = data?.items ?? []
  const hasNext = items.length === PAGE_SIZE

  const voidBtn = (m: any) => !m.voidedAt && (m.sessionStatus === 'open'
    ? <button onClick={() => { voidMutation.reset(); setVoidReason(''); setVoidTarget(m) }} data-testid="void-movement"
        className="mt-2 min-h-[40px] px-3 text-xs rounded-lg bg-red-50 text-red-600 hover:bg-red-100 font-medium">Anular</button>
    : <p className="text-[10px] text-[var(--color-text)] mt-1">Caja cerrada: reábrela para anular.</p>)

  return (
    <div>
      <PageHeader title="Caja" actions={<CashTabs />} />

      <div className="card p-4 mb-4 grid grid-cols-2 md:grid-cols-4 gap-3" data-testid="movement-filters">
        <div><label className="label">Desde</label><input type="date" value={f.from} onChange={e => set('from', e.target.value)} className="input w-full min-h-[40px]" aria-label="Desde" /></div>
        <div><label className="label">Hasta</label><input type="date" value={f.to} onChange={e => set('to', e.target.value)} className="input w-full min-h-[40px]" aria-label="Hasta" /></div>
        <div><label className="label">Tipo</label>
          <select value={f.direction} onChange={e => set('direction', e.target.value)} className="input w-full min-h-[40px]" aria-label="Tipo">
            <option value="">Entradas y salidas</option><option value="in">Entradas</option><option value="out">Salidas</option>
          </select></div>
        <div><label className="label">Categoría</label>
          <select value={f.category} onChange={e => set('category', e.target.value)} className="input w-full min-h-[40px]" aria-label="Categoría">
            <option value="">Todas</option>{ALL_CATEGORIES.map(c => <option key={c} value={c}>{CASH_MOVEMENT_CATEGORY_LABELS[c]}</option>)}
          </select></div>
        <div><label className="label">Usuario</label>
          <select value={f.userId} onChange={e => set('userId', e.target.value)} className="input w-full min-h-[40px]" aria-label="Usuario">
            <option value="">Todos</option>{(data?.users ?? []).map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select></div>
        <div><label className="label">Sesión de caja</label>
          <select value={f.sessionId} onChange={e => set('sessionId', e.target.value)} className="input w-full min-h-[40px]" aria-label="Sesión de caja">
            <option value="">Todas</option>{(sessions?.items ?? []).map((s: any) => <option key={s.id} value={s.id}>{s.businessDate}{s.status === 'open' ? ' (abierta)' : ''}</option>)}
          </select></div>
        <div><label className="label">Estado</label>
          <select value={f.status} onChange={e => set('status', e.target.value)} className="input w-full min-h-[40px]" aria-label="Estado">
            <option value="all">Vigentes y anulados</option><option value="active">Solo vigentes</option><option value="voided">Solo anulados</option>
          </select></div>
        <div className="flex items-end"><button onClick={() => { setF(EMPTY); setPage(1) }} className="min-h-[40px] w-full rounded-lg border border-[var(--color-border)] text-sm text-[var(--color-text-dark)] hover:bg-[var(--color-surface)]">Limpiar filtros</button></div>
      </div>

      {isError && <p className="text-red-500 text-sm mb-3">No se pudieron cargar los movimientos.</p>}

      {totals && (
        <div className="mb-4" data-testid="movement-totals">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
            <div className="card p-3"><p className="text-xs text-[var(--color-text)]">Entradas</p><p className="text-lg font-bold text-green-600" data-testid="total-in">{formatMoney(totals.inCents)}</p></div>
            <div className="card p-3"><p className="text-xs text-[var(--color-text)]">Salidas</p><p className="text-lg font-bold text-red-600" data-testid="total-out">{formatMoney(totals.outCents)}</p></div>
            <div className="card p-3"><p className="text-xs text-[var(--color-text)]">Neto del periodo</p><p className="text-lg font-bold text-[var(--color-text-dark)]" data-testid="total-net">{formatMoney(totals.netCents)}</p></div>
            <div className="card p-3"><p className="text-xs text-[var(--color-text)]">Anulados (no suman)</p><p className="text-lg font-bold text-amber-600" data-testid="total-voided">{totals.voidedCount}</p></div>
          </div>
          {totals.byCategory.length > 0 && (
            <div className="card p-3 text-sm">
              <p className="text-xs font-medium text-[var(--color-text-dark)] mb-1">Por categoría</p>
              {totals.byCategory.map((c: any) => (
                <div key={`${c.direction}-${c.category}`} className="flex justify-between py-0.5" data-testid="category-total">
                  <span>{c.direction === 'out' ? 'Salida' : 'Entrada'} · {CASH_MOVEMENT_CATEGORY_LABELS[c.category] ?? c.category} <span className="text-xs text-[var(--color-text)]">({c.count})</span></span>
                  <span className={c.direction === 'out' ? 'text-red-600' : 'text-green-600'}>{c.direction === 'out' ? '−' : '+'}{formatMoney(c.totalCents)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {!isLoading && items.length === 0 && (
        <div className="card p-8 text-center text-[var(--color-text)]"><p className="text-3xl mb-2">💵</p><p>No hay movimientos con estos filtros</p></div>
      )}

      {items.length > 0 && (
        <>
          <div className="hidden md:block card overflow-x-auto">
            <table className="w-full text-sm min-w-[820px]">
              <thead><tr className="border-b border-[var(--color-border)] bg-[var(--color-surface)]">
                <th className="p-3 text-left table-header">Fecha</th><th className="p-3 table-header">Caja</th><th className="p-3 table-header">Tipo</th>
                <th className="p-3 table-header">Categoría</th><th className="p-3 text-left table-header">Motivo</th><th className="p-3 table-header">Monto</th>
                <th className="p-3 table-header">Registró</th><th className="p-3 table-header"></th>
              </tr></thead>
              <tbody>
                {items.map(m => {
                  const v = !!m.voidedAt
                  const strike = v ? 'line-through text-gray-400' : ''
                  return (
                    <tr key={m.id} className="border-b border-[var(--color-border)] align-top" data-testid="movement-row" data-voided={v ? 'true' : 'false'}>
                      <td className={`p-3 text-xs ${strike}`}>{when(m.createdAt)}</td>
                      <td className="p-3 text-center text-xs">{m.businessDate}</td>
                      <td className={`p-3 text-center ${strike}`}>{m.direction === 'out' ? 'Salida' : 'Entrada'}</td>
                      <td className={`p-3 text-center ${strike}`}>{CASH_MOVEMENT_CATEGORY_LABELS[m.category] ?? m.category}</td>
                      <td className="p-3">
                        <span className={strike}>{m.reason}</span>
                        {v && <p className="text-[11px] text-amber-700 mt-1"><span className="bg-amber-50 px-1.5 py-0.5 rounded-full mr-1">Anulado</span>{m.voidReason} · {m.voidedByName} · {when(m.voidedAt)}</p>}
                      </td>
                      <td className={`p-3 text-center font-medium ${v ? 'line-through text-gray-400' : m.direction === 'out' ? 'text-red-600' : 'text-green-600'}`}>{m.direction === 'out' ? '−' : '+'}{formatMoney(m.amountCents)}</td>
                      <td className="p-3 text-center text-xs">{m.createdByName}</td>
                      <td className="p-3 text-center">{voidBtn(m)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <div className="md:hidden space-y-3">
            {items.map(m => <MovementCard key={m.id} m={m} action={voidBtn(m)} />)}
          </div>
          <div className="flex justify-between items-center mt-4">
            <button disabled={page === 1} onClick={() => setPage(p => p - 1)} className="min-h-[40px] px-4 rounded-lg border border-[var(--color-border)] text-sm disabled:opacity-40">← Anterior</button>
            <span className="text-xs text-[var(--color-text)]">Página {page}</span>
            <button disabled={!hasNext} onClick={() => setPage(p => p + 1)} className="min-h-[40px] px-4 rounded-lg border border-[var(--color-border)] text-sm disabled:opacity-40">Siguiente →</button>
          </div>
        </>
      )}

      <ConfirmDialog
        open={!!voidTarget} title="Anular movimiento"
        message={voidTarget ? `${voidTarget.direction === 'out' ? 'Salida' : 'Entrada'} de ${formatMoney(voidTarget.amountCents)} (${CASH_MOVEMENT_CATEGORY_LABELS[voidTarget.category] ?? voidTarget.category}). Ya no contará en el cierre. No se borra: queda marcado como anulado.` : ''}
        confirmLabel="Anular movimiento" danger loading={voidMutation.isPending} confirmDisabled={!reasonOk}
        onConfirm={() => voidMutation.mutate({ id: voidTarget.id, reason: voidReason.trim() })}
        onCancel={() => { if (!voidMutation.isPending) setVoidTarget(null) }}
      >
        <div className="mb-4">
          <label className="label" htmlFor="void-reason">Motivo de la anulación</label>
          <input id="void-reason" value={voidReason} maxLength={CASH_MOVEMENT_REASON_MAX} onChange={e => setVoidReason(e.target.value)} className="input w-full min-h-[44px]" placeholder="Ej. Monto equivocado" />
          {voidMutation.isError && <p className="text-red-500 text-xs mt-2" role="alert">{(voidMutation.error as Error).message}</p>}
        </div>
      </ConfirmDialog>
    </div>
  )
}
