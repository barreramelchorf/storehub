'use client'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { getAuthStore } from '@/lib/store'
import { useParams } from 'next/navigation'

/** Group 1 of Notificaciones: what the old "Aprobaciones" page showed, unchanged in behaviour and permissions. */
export function ApprovalsGroup() {
  const params = useParams(); const token = getAuthStore(params.slug as string)(s => s.token)!
  const queryClient = useQueryClient()

  const { data: pendingApproval } = useQuery({ queryKey: ['pending-approval'], queryFn: () => api('/api/admin/sales?status=pending_approval', { token }) })
  const { data: pendingDelete } = useQuery({ queryKey: ['pending-delete'], queryFn: () => api('/api/admin/sales?status=pending_delete', { token }) })

  const approveMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) => api(`/api/admin/sales/${id}/approve`, { method: 'POST', body: JSON.stringify({ status }), token }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['pending-approval'] })
      queryClient.invalidateQueries({ queryKey: ['pending-delete'] })
      queryClient.invalidateQueries({ queryKey: ['nav-pending-approval'] })
      queryClient.invalidateQueries({ queryKey: ['nav-pending-delete'] })
    },
  })

  // Loyalty cards added to a sale more than 3 h later (or to another cashier's sale): stamp only if approved.
  const { data: cardRequests } = useQuery({ queryKey: ['loyalty-card-requests'], queryFn: () => api('/api/admin/sales/loyalty-requests', { token }) })
  const decideCard = useMutation({
    mutationFn: ({ id, approve }: { id: string; approve: boolean }) => api(`/api/admin/sales/loyalty-requests/${id}`, { method: 'POST', body: JSON.stringify({ approve }), token }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['loyalty-card-requests'] })
      queryClient.invalidateQueries({ queryKey: ['nav-loyalty-card-requests'] })
    },
  })
  const cardItems: any[] = cardRequests?.items ?? []

  const allPending = [
    ...(pendingApproval?.items?.map((s: any) => ({ ...s, _type: 'backdate' })) ?? []),
    ...(pendingDelete?.items?.map((s: any) => ({ ...s, _type: 'delete' })) ?? []),
  ]

  return (
    <div>
      {cardItems.length > 0 && (
        <div className="card p-4 mb-6">
          <h2 className="font-semibold text-[var(--color-text-dark)] mb-1">🎟️ Tarjetas de lealtad agregadas después</h2>
          <p className="text-xs text-[var(--color-text)] mb-3">Se agregaron a una venta más de 3 horas después, o a la venta de otro cajero. Si apruebas, se suma el sello del día de la venta.</p>
          <div className="space-y-2">
            {cardItems.map((r) => (
              <div key={r.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border border-[var(--color-border)] rounded-lg p-3">
                <div className="text-sm">
                  <p className="font-medium text-[var(--color-text-dark)]">{r.customerName}{r.scannedVia === 'phone' ? <span className="text-xs text-[var(--color-text)]"> · por celular</span> : null}</p>
                  <p className="text-xs text-[var(--color-text)]">
                    Venta de ${Number(r.sale?.total ?? 0).toFixed(2)} del {r.sale ? new Date(r.sale.createdAt).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' }) : '—'}
                    {' · '}pidió {r.requestedBy ?? '—'} el {new Date(r.requestedAt).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' })}
                  </p>
                </div>
                <div className="flex gap-2">
                  <button onClick={() => decideCard.mutate({ id: r.id, approve: true })} disabled={decideCard.isPending}
                    className="min-h-[40px] px-4 rounded-lg bg-green-600 text-white text-sm font-medium hover:bg-green-700 disabled:opacity-50">Aprobar</button>
                  <button onClick={() => decideCard.mutate({ id: r.id, approve: false })} disabled={decideCard.isPending}
                    className="min-h-[40px] px-4 rounded-lg border border-[var(--color-border)] text-sm hover:bg-[var(--color-surface)] disabled:opacity-50">Rechazar</button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {allPending.length === 0 && cardItems.length === 0 && (
        <div className="card p-8 text-center text-[var(--color-text)]">
          <p className="text-3xl mb-2">✅</p>
          <p>No hay solicitudes pendientes</p>
        </div>
      )}

      {/* Desktop table */}
      {allPending.length > 0 && (
        <>
          <div className="hidden md:block card overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-[var(--color-border)] bg-[var(--color-surface)]">
                  <th className="p-3 text-left table-header">Tipo</th>
                  <th className="p-3 text-left table-header">Fecha de venta</th>
                  <th className="p-3 table-header">Total</th>
                  <th className="p-3 table-header">Registrado</th>
                  <th className="p-3 table-header">Acciones</th>
                </tr>
              </thead>
              <tbody>
                {allPending.map((s: any) => (
                  <tr key={s.id} className="border-b border-[var(--color-border)]">
                    <td className="p-3">
                      <span className={`text-xs px-2 py-0.5 rounded-full ${s._type === 'delete' ? 'bg-red-50 text-red-600' : 'bg-amber-50 text-amber-600'}`}>
                        {s._type === 'delete' ? '🗑️ Eliminación' : '📅 Venta con fecha anterior'}
                      </span>
                    </td>
                    <td className="p-3">{new Date(s.saleDate).toLocaleDateString('es-MX')}</td>
                    <td className="p-3 text-center font-medium">${Number(s.total).toFixed(2)}</td>
                    <td className="p-3 text-center text-xs text-[var(--color-text)]">{new Date(s.createdAt).toLocaleString('es-MX')}</td>
                    <td className="p-3 text-center space-x-2">
                      <button onClick={() => approveMutation.mutate({ id: s.id, status: 'approved' })} disabled={approveMutation.isPending} className="btn-primary text-xs px-2 py-1">Aprobar</button>
                      <button onClick={() => approveMutation.mutate({ id: s.id, status: 'rejected' })} disabled={approveMutation.isPending} className="btn-danger">Rechazar</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile cards */}
          <div className="md:hidden space-y-3">
            {allPending.map((s: any) => (
              <div key={s.id} className="card p-4">
                <div className="flex justify-between items-start mb-2">
                  <span className={`text-xs px-2 py-0.5 rounded-full ${s._type === 'delete' ? 'bg-red-50 text-red-600' : 'bg-amber-50 text-amber-600'}`}>
                    {s._type === 'delete' ? '🗑️ Eliminación' : '📅 Fecha anterior'}
                  </span>
                  <p className="font-bold text-[var(--color-text-dark)]">${Number(s.total).toFixed(2)}</p>
                </div>
                <p className="text-xs text-[var(--color-text)] mb-3">
                  Venta del {new Date(s.saleDate).toLocaleDateString('es-MX')} · Registrada {new Date(s.createdAt).toLocaleString('es-MX')}
                </p>
                <div className="flex gap-2">
                  <button onClick={() => approveMutation.mutate({ id: s.id, status: 'approved' })} disabled={approveMutation.isPending}
                    className="flex-1 py-2 rounded-lg bg-[var(--color-primary)] text-white text-xs font-medium">Aprobar</button>
                  <button onClick={() => approveMutation.mutate({ id: s.id, status: 'rejected' })} disabled={approveMutation.isPending}
                    className="flex-1 py-2 rounded-lg bg-red-50 text-red-600 text-xs font-medium">Rechazar</button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
