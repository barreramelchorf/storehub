'use client'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useState, useEffect } from 'react'
import { api } from '@/lib/api'
import { getAuthStore } from '@/lib/store'
import { useParams } from 'next/navigation'
import { DatePicker } from '@/components/DatePicker'
import { PosLoyaltyModal, type PosCard } from '../pos/PosLoyaltyModal'
import { PageHeader } from '@/components/admin/PageHeader'

export default function SalesPage() {
  const params = useParams(); const token = getAuthStore(params.slug as string)(s => s.token)!
  const queryClient = useQueryClient()
  const [page, setPage] = useState(1)
  const [statusFilter, setStatusFilter] = useState('')
  const [notesFilter, setNotesFilter] = useState(false)
  const [selectedSale, setSelectedSale] = useState<any>(null)
  const [deleteReason, setDeleteReason] = useState('')
  const [showDeleteConfirm, setShowDeleteConfirm] = useState<string | null>(null)
  const [reprinting, setReprinting] = useState(false)
  const [reprintDone, setReprintDone] = useState(false)
  const [reprintError, setReprintError] = useState('')
  const [editMode, setEditMode] = useState(false)
  const [editForm, setEditForm] = useState<{ tip: string; paymentMethod: string; userId: string; saleDate: string }>({ tip: '', paymentMethod: '', userId: '', saleDate: '' })

  // Get user permissions from token
  const permissions: string[] = (() => {
    try {
      const payload = token.split('.')[1]
      const padded = payload + '='.repeat((4 - payload.length % 4) % 4)
      return JSON.parse(atob(padded)).permissions ?? []
    } catch { return [] }
  })()
  const isAdminOrManager = permissions.includes('users.manage')
  // Loyalty card added after the sale (same scanner as the POS; .kiro/specs/loyalty-pos.md part 4).
  const [addCardOpen, setAddCardOpen] = useState(false)
  const [addCardMsg, setAddCardMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const attachMutation = useMutation({
    mutationFn: (card: PosCard) => api(`/api/admin/sales/${selectedSale.id}/loyalty`, { method: 'POST', body: JSON.stringify({ token: card.token }), token }),
    onSuccess: (res: any) => {
      const name = (res.customerName ?? 'La tarjeta').split(' ')[0]
      const label: Record<string, string> = { stamped: 'sello sumado', daily_limit: 'ya tenía su sello de ese día', inactive: 'tarjeta inactiva, sin sello', pending: 'el sello se dará al aprobarse la venta', requested: 'se envió a Notificaciones' }
      setAddCardMsg({ ok: true, text: `🎟️ ${name}: ${label[res.status] ?? 'agregada'}` })
      queryClient.invalidateQueries({ queryKey: ['sale-detail'] })
      setAddCardOpen(false)
    },
    onError: (e: Error) => { setAddCardMsg({ ok: false, text: e.message }); setAddCardOpen(false) },
  })

  const { data } = useQuery({
    queryKey: ['sales', page, statusFilter, notesFilter],
    queryFn: () => api(`/api/admin/sales?page=${page}&pageSize=20${statusFilter ? `&status=${statusFilter}` : ''}${notesFilter ? '&hasNotes=true' : ''}`, { token }),
  })

  // Link from Notificaciones (?sale=<id>): open that sale's detail, whatever page of the list it is on.
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('sale')
    if (!id) return
    api(`/api/admin/sales/${encodeURIComponent(id)}`, { token }).then((s) => setSelectedSale(s)).catch(() => {})
  }, [token])

  const { data: saleDetail } = useQuery({
    queryKey: ['sale-detail', selectedSale?.id],
    queryFn: () => api(`/api/admin/sales/${selectedSale.id}`, { token }),
    enabled: !!selectedSale,
  })

  // Terminal availability for reprint (real terminal or staging simulator)
  const { data: tenantConfig } = useQuery({ queryKey: ['tenant-config'], queryFn: () => api('/api/public/info', { token }), enabled: !!token })
  const loyaltyOn = tenantConfig?.config?.modules?.loyalty === true && permissions.includes('loyalty.scan') && permissions.includes('sales.create')
  const { data: pointMock } = useQuery({ queryKey: ['point-mock-status'], queryFn: () => api('/api/admin/point/mock-status', { token }), enabled: !!token })
  const terminalAvailable = !!tenantConfig?.config?.payments?.pointEnabled || (pointMock?.mockEnabled ?? false)

  // Cashiers list (for the edit "cajero" dropdown) — admin/manager only
  const { data: cashiers } = useQuery({ queryKey: ['cashiers'], queryFn: () => api('/api/admin/users/cashiers', { token }), enabled: !!token && isAdminOrManager })

  const editMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: any }) => api(`/api/admin/sales/${id}`, { method: 'PATCH', body: JSON.stringify(body), token }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['sales'] })
      queryClient.invalidateQueries({ queryKey: ['sale-detail'] })
      setEditMode(false); setSelectedSale(null)
    },
  })

  // Reset reprint + edit state when opening a different sale
  useEffect(() => { setReprinting(false); setReprintDone(false); setReprintError('') ; setEditMode(false); setAddCardMsg(null) }, [selectedSale?.id])

  const openEdit = () => {
    const d = new Date(selectedSale.saleDate)
    const yyyy = d.getUTCFullYear(); const mm = String(d.getUTCMonth() + 1).padStart(2, '0'); const dd = String(d.getUTCDate()).padStart(2, '0')
    setEditForm({
      tip: String(Number(selectedSale.tip) || 0),
      paymentMethod: selectedSale.paymentMethod,
      userId: saleDetail?.user?.id ?? '',
      saleDate: `${yyyy}-${mm}-${dd}`,
    })
    setEditMode(true)
  }

  const submitEdit = () => {
    const body: any = {}
    if (Number(editForm.tip) !== Number(selectedSale.tip)) body.tip = Number(editForm.tip)
    if (editForm.paymentMethod !== selectedSale.paymentMethod) body.paymentMethod = editForm.paymentMethod
    if (editForm.userId && editForm.userId !== (saleDetail?.user?.id ?? '')) body.userId = editForm.userId
    const origDate = (() => { const d = new Date(selectedSale.saleDate); return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}` })()
    if (editForm.saleDate && editForm.saleDate !== origDate) body.saleDate = new Date(editForm.saleDate + 'T00:00:00.000Z').toISOString()
    if (Object.keys(body).length === 0) { setEditMode(false); return }
    editMutation.mutate({ id: selectedSale.id, body })
  }

  const handleReprint = async () => {
    if (!saleDetail?.items) return
    setReprinting(true); setReprintError('')
    try {
      await api('/api/admin/point/print-ticket', {
        method: 'POST', token,
        body: JSON.stringify({
          items: saleDetail.items.map((i: any) => ({
            name: i.product?.name ?? 'Producto',
            quantity: i.quantity,
            price: Number(i.unitPrice),
            modifiers: i.modifiers ?? [],
          })),
          total: Number(selectedSale.total),
          discount: Number(selectedSale.discount) || 0,
          tip: Number(selectedSale.tip) || 0,
          tenantName: tenantConfig?.name ?? '',
          paymentMethod: selectedSale.paymentMethod,
        }),
      })
      setReprintDone(true)
    } catch (e: any) { setReprintError(e?.message ?? 'Error al reimprimir') }
    setReprinting(false)
  }

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/api/admin/sales/${id}`, { method: 'DELETE', body: JSON.stringify({ reason: deleteReason }), token }),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['sales'] }); setShowDeleteConfirm(null); setDeleteReason(''); setSelectedSale(null) },
  })

  const requestDeleteMutation = useMutation({
    mutationFn: (id: string) => api(`/api/admin/sales/${id}/request-delete`, { method: 'POST', body: JSON.stringify({ reason: deleteReason }), token }),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['sales'] }); setShowDeleteConfirm(null); setDeleteReason(''); setSelectedSale(null) },
  })

  const handleDelete = (id: string) => {
    if (isAdminOrManager) {
      deleteMutation.mutate(id)
    } else {
      requestDeleteMutation.mutate(id)
    }
  }

  const statusLabels: Record<string, { label: string; color: string }> = {
    approved: { label: 'Aprobada', color: 'bg-green-50 text-green-600' },
    pending_approval: { label: 'Pendiente', color: 'bg-amber-50 text-amber-600' },
    pending_delete: { label: 'Eliminación pendiente', color: 'bg-red-50 text-red-500' },
    cancelled: { label: 'Cancelada', color: 'bg-gray-100 text-gray-500' },
    rejected: { label: 'Rechazada', color: 'bg-red-50 text-red-500' },
  }

  const paymentLabels: Record<string, string> = { cash: 'Efectivo', card: 'Tarjeta', transfer: 'Transferencia', other: 'Otro' }

  return (
    <div>
      <PageHeader title="Ventas" actions={<>
          <button onClick={() => { setNotesFilter(!notesFilter); setPage(1) }} aria-pressed={notesFilter}
            className={`min-h-[44px] sm:min-h-[40px] px-3 rounded-lg text-sm font-medium whitespace-nowrap transition-colors ${notesFilter ? 'bg-amber-100 text-amber-700' : 'bg-white border border-[var(--color-border)] text-[var(--color-text)]'}`}
            title="Filtrar ventas con notas">
            📝 {notesFilter ? 'Con notas' : 'Notas'}
          </button>
          <select value={statusFilter} onChange={e => { setStatusFilter(e.target.value); setPage(1) }} className="input flex-1 sm:w-auto sm:flex-none" aria-label="Estado de la venta">
            <option value="">Todas</option>
            <option value="approved">Aprobadas</option>
            <option value="pending_approval">Pendientes</option>
            <option value="pending_delete">Eliminación pendiente</option>
            <option value="cancelled">Canceladas</option>
          </select>
      </>} />

      {/* Desktop table */}
      <div className="hidden md:block card overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-[var(--color-border)] bg-[var(--color-surface)]">
              <th className="p-3 text-left table-header">Fecha</th>
              <th className="p-3 table-header">Total</th>
              <th className="p-3 table-header">Cajero</th>
              <th className="p-3 table-header">Método</th>
              <th className="p-3 table-header">Estado</th>
              <th className="p-3 table-header">Acciones</th>
            </tr>
          </thead>
          <tbody>
            {data?.items?.map((s: any) => {
              const st = statusLabels[s.status] ?? { label: s.status, color: 'bg-gray-100 text-gray-600' }
              return (
                <tr key={s.id} className="border-b border-[var(--color-border)] hover:bg-[var(--color-surface)] transition-colors">
                  <td className="p-3">
                    <p className="text-sm text-[var(--color-text-dark)]">{new Date(s.saleDate).toLocaleDateString('es-MX', { timeZone: 'UTC' })}</p>
                    <p className="text-xs text-[var(--color-text)]">{new Date(s.createdAt).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })}</p>
                  </td>
                  <td className="p-3 text-center font-bold">{s.notes && <span title="Tiene notas" className="text-[10px] mr-1">📝</span>}${Number(s.total).toFixed(2)}</td>
                  <td className="p-3 text-center text-xs text-[var(--color-text)]">{s.user?.username || s.user?.email || '—'}</td>
                  <td className="p-3 text-center text-xs text-[var(--color-text)]">{paymentLabels[s.paymentMethod] ?? s.paymentMethod}</td>
                  <td className="p-3 text-center"><span className={`text-xs px-2 py-0.5 rounded-full ${st.color}`}>{st.label}</span></td>
                  <td className="p-3 text-center">
                    <div className="flex justify-center gap-1">
                      <button onClick={() => setSelectedSale(s)} className="btn-secondary text-xs px-2 py-1">Ver</button>
                      {s.status === 'approved' && (
                        <button onClick={() => setShowDeleteConfirm(s.id)} className="text-xs px-2 py-1 rounded-md bg-red-50 text-red-600 hover:bg-red-100 transition-colors">Eliminar</button>
                      )}
                    </div>
                  </td>
                </tr>
              )
            })}
            {(!data?.items || data.items.length === 0) && (
              <tr><td colSpan={5} className="p-8 text-center text-[var(--color-text)]">No hay ventas</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Mobile cards */}
      <div className="md:hidden space-y-3">
        {data?.items?.map((s: any) => {
          const st = statusLabels[s.status] ?? { label: s.status, color: 'bg-gray-100 text-gray-600' }
          return (
            <div key={s.id} className="card p-4">
              <div className="flex justify-between items-start">
                <div>
                  <p className="font-bold text-[var(--color-text-dark)]">{s.notes && <span className="text-xs mr-1">📝</span>}${Number(s.total).toFixed(2)}</p>
                  <p className="text-xs text-[var(--color-text)]">{new Date(s.saleDate).toLocaleDateString('es-MX', { timeZone: 'UTC' })} · {s.user?.username || s.user?.email || '—'} · {paymentLabels[s.paymentMethod] ?? s.paymentMethod}</p>
                </div>
                <span className={`text-xs px-2 py-0.5 rounded-full ${st.color}`}>{st.label}</span>
              </div>
              <div className="flex gap-2 mt-3 pt-3 border-t border-[var(--color-border)]">
                <button onClick={() => setSelectedSale(s)} className="flex-1 min-h-[44px] text-sm rounded-lg bg-[var(--color-surface)] border border-[var(--color-border)] text-[var(--color-text-dark)] font-medium">Ver detalle</button>
                {s.status === 'approved' && (
                  <button onClick={() => setShowDeleteConfirm(s.id)} className="min-h-[44px] text-sm px-4 rounded-lg bg-red-50 text-red-600 font-medium">Eliminar</button>
                )}
              </div>
            </div>
          )
        })}
        {(!data?.items || data.items.length === 0) && (
          <div className="card p-8 text-center text-[var(--color-text)]">No hay ventas</div>
        )}
      </div>

      {/* Pagination */}
      {data?.items?.length > 0 && (
        <div className="flex justify-center gap-2 mt-6">
          <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1} className="btn-secondary text-xs disabled:opacity-50">← Anterior</button>
          <span className="text-sm text-[var(--color-text)] py-2">Página {page}</span>
          <button onClick={() => setPage(p => p + 1)} disabled={(data?.items?.length ?? 0) < 20} className="btn-secondary text-xs disabled:opacity-50">Siguiente →</button>
        </div>
      )}

      {/* Sale detail modal */}
      {selectedSale && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={() => setSelectedSale(null)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-6 max-h-[80vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <div className="flex justify-between items-start mb-4">
              <div>
                <h2 className="text-lg font-bold text-[var(--color-text-dark)]">Detalle de venta</h2>
                <p className="text-xs text-[var(--color-text)]">{new Date(selectedSale.saleDate).toLocaleDateString('es-MX', { timeZone: 'UTC' })} · {new Date(selectedSale.createdAt).toLocaleTimeString('es-MX')}</p>
              </div>
              <button onClick={() => setSelectedSale(null)} className="text-xl text-[var(--color-text)]">✕</button>
            </div>

            {saleDetail?.items && (
              <div className="space-y-2 mb-4">
                {saleDetail.items.map((item: any) => (
                  <div key={item.id} className="flex justify-between text-sm py-2 border-b border-[var(--color-border)] last:border-0">
                    <div>
                      <p className="text-[var(--color-text-dark)] font-medium">{item.product?.name ?? 'Producto'}</p>
                      {item.modifiers?.length > 0 && (
                        <div className="space-y-0.5">
                          {item.modifiers.map((m: any, i: number) => (
                            <p key={i} className="text-[10px] text-[var(--color-primary)]">+ {(m.quantity ?? 1) > 1 ? `${m.name} ×${m.quantity}` : m.name} ${(Number(m.price) * (m.quantity ?? 1)).toFixed(2)}</p>
                          ))}
                        </div>
                      )}
                      <p className="text-xs text-[var(--color-text)]">x{item.quantity} · ${Number(item.unitPrice).toFixed(2)} c/u</p>
                    </div>
                    <div className="text-right">
                      <p className="font-medium">${Number(item.subtotal).toFixed(2)}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {!editMode && (
              <div className="space-y-1 pt-3 border-t border-[var(--color-border)]">
                {saleDetail?.user && <div className="flex justify-between text-sm mb-2"><span className="text-[var(--color-text)]">Cajero</span><span className="font-medium">{saleDetail.user.username || saleDetail.user.email}</span></div>}
                {Number(selectedSale.discount) > 0 && <div className="flex justify-between text-sm"><span className="text-[var(--color-text)]">Descuento</span><span className="text-green-600">-${Number(selectedSale.discount).toFixed(2)}</span></div>}
                {Number(selectedSale.tip) > 0 && <div className="flex justify-between text-sm"><span className="text-[var(--color-text)]">Propina</span><span>+${Number(selectedSale.tip).toFixed(2)}</span></div>}
                <div className="flex justify-between font-bold text-lg pt-2"><span>Total</span><span>${Number(selectedSale.total).toFixed(2)}</span></div>
                <p className="text-xs text-[var(--color-text)]">{paymentLabels[selectedSale.paymentMethod] ?? selectedSale.paymentMethod}</p>
              </div>
            )}

            {/* Loyalty cards of the sale; add one after the sale (direct within 3 h by its cashier or by an admin,
                otherwise it waits in Notificaciones). Never a prize: that needs the QR at checkout. */}
            {!editMode && loyaltyOn && (selectedSale.status === 'approved' || selectedSale.status === 'pending_approval' || saleDetail?.loyalty?.length > 0) && (() => {
              const cardLabel: Record<string, string> = {
                stamped: 'sello', daily_limit: 'ya tenía su sello de ese día', late: 'sin sello (escaneada hace más de 2 h)', inactive: 'tarjeta inactiva',
                pending: 'sello al aprobarse la venta', rejected: 'sin sello', reversed: 'devuelto (venta cancelada)', redeemed: 'canjeó su premio',
                reward_unavailable: 'premio sin saldo (ver Auditoría)', requested: 'en Notificaciones', request_rejected: 'solicitud rechazada',
              }
              const canAdd = selectedSale.status === 'approved' || selectedSale.status === 'pending_approval'
              const direct = isAdminOrManager || Date.now() - new Date(selectedSale.createdAt).getTime() <= 3 * 3600_000
              const units = (saleDetail?.items ?? []).reduce((n: number, i: any) => n + i.quantity, 0)
              const rows = saleDetail?.loyalty ?? []
              const paid = units - rows.filter((r: any) => ['redeemed', 'reward_unavailable'].includes(r.status)).length
              const stamping = rows.filter((r: any) => ['stamped', 'pending', 'requested'].includes(r.status)).length
              return (
                <div className="mt-4 pt-3 border-t border-[var(--color-border)] space-y-2">
                  <p className="text-xs font-medium text-[var(--color-text)]">Tarjetas de lealtad</p>
                  {rows.length === 0 && <p className="text-xs text-[var(--color-text)]">Sin tarjetas.</p>}
                  {rows.map((r: any) => (
                    <div key={r.cardId} className="flex justify-between text-sm">
                      <span>🎟️ {r.customerName}{r.scannedVia === 'phone' ? <span className="text-xs text-[var(--color-text)]"> · por celular</span> : null}</span>
                      <span className="text-xs text-[var(--color-text)]">{cardLabel[r.status] ?? r.status}</span>
                    </div>
                  ))}
                  {addCardMsg && <p className={`text-xs rounded-lg px-2 py-1 ${addCardMsg.ok ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-600'}`} role="status">{addCardMsg.text}</p>}
                  {canAdd && (
                    <>
                      <button onClick={() => { setAddCardMsg(null); setAddCardOpen(true) }} disabled={attachMutation.isPending}
                        className="w-full min-h-[40px] rounded-lg border border-[var(--color-border)] text-sm text-[var(--color-text-dark)] hover:bg-[var(--color-surface)] disabled:opacity-50">
                        {attachMutation.isPending ? 'Agregando…' : '🎟️ Agregar tarjeta a esta venta'}
                      </button>
                      <p className="text-[10px] text-[var(--color-text)]">
                        {direct ? 'Se suma el sello del día de la venta.' : 'Pasaron más de 3 horas: un administrador lo aprobará en Notificaciones.'} No se puede canjear premio aquí.
                      </p>
                    </>
                  )}
                  {addCardOpen && (
                    <PosLoyaltyModal token={token} existing={rows.map((r: any) => ({ cardId: r.cardId } as PosCard))} stampingCards={stamping} units={paid}
                      onAdd={(card) => attachMutation.mutate(card)} onClose={() => setAddCardOpen(false)} />
                  )}
                </div>
              )
            })()}

            {/* Edit mode (admin/manager only) */}
            {editMode && (
              <div className="space-y-3 pt-3 border-t border-[var(--color-border)]">
                <p className="text-xs font-medium text-[var(--color-text)]">Editar venta</p>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="label">Propina</label>
                    <input type="number" min="0" step="0.01" value={editForm.tip} onChange={e => setEditForm(f => ({ ...f, tip: e.target.value }))} className="input" />
                  </div>
                  <div>
                    <label className="label">Método de pago</label>
                    <select value={editForm.paymentMethod} onChange={e => setEditForm(f => ({ ...f, paymentMethod: e.target.value }))} className="input">
                      <option value="cash">Efectivo</option>
                      <option value="card">Tarjeta</option>
                      <option value="transfer">Transferencia</option>
                      <option value="other">Otro</option>
                    </select>
                  </div>
                </div>
                <div>
                  <label className="label">Cajero</label>
                  <select value={editForm.userId} onChange={e => setEditForm(f => ({ ...f, userId: e.target.value }))} className="input">
                    {cashiers?.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    {saleDetail?.user && !cashiers?.some((c: any) => c.id === saleDetail.user.id) && (
                      <option value={saleDetail.user.id}>{saleDetail.user.username || saleDetail.user.email} (actual)</option>
                    )}
                  </select>
                </div>
                <div>
                  <label className="label">Fecha de venta</label>
                  <DatePicker value={editForm.saleDate} onChange={(v) => setEditForm(f => ({ ...f, saleDate: v }))} />
                </div>
                <p className="text-[10px] text-[var(--color-text)]">Nota: la propina ajusta el total. Para cambiar productos, elimina y vuelve a crear la venta.</p>
                <div className="flex gap-2">
                  <button onClick={submitEdit} disabled={editMutation.isPending} className="btn-primary flex-1">{editMutation.isPending ? 'Guardando...' : 'Guardar cambios'}</button>
                  <button onClick={() => setEditMode(false)} className="btn-secondary">Cancelar</button>
                </div>
                {editMutation.isError && <p className="text-red-500 text-xs">{(editMutation.error as Error).message}</p>}
              </div>
            )}

            {!editMode && isAdminOrManager && selectedSale.status !== 'cancelled' && (
              <button onClick={openEdit}
                className="w-full mt-4 py-2 rounded-lg border border-[var(--color-border)] text-sm text-[var(--color-text-dark)] font-medium hover:bg-[var(--color-surface)] transition-colors">
                ✏️ Editar venta
              </button>
            )}

            {!editMode && terminalAvailable && saleDetail?.items && (
              <button onClick={handleReprint} disabled={reprinting}
                className="w-full mt-4 py-2 rounded-lg border border-[var(--color-border)] text-sm text-[var(--color-text-dark)] font-medium hover:bg-[var(--color-surface)] transition-colors disabled:opacity-50">
                {reprinting ? 'Enviando...' : reprintDone ? '✓ Enviado · Reimprimir ticket 🧾' : '🧾 Reimprimir ticket'}
              </button>
            )}
            {!editMode && reprintError && <p className="text-red-500 text-xs mt-1">{reprintError}</p>}
            {!editMode && reprintDone && !reprintError && <p className="text-[10px] text-[var(--color-text)] mt-1">Si no salió (sin papel, etc.), toca de nuevo para reenviar.</p>}

            {!editMode && selectedSale.status === 'approved' && (
              <button onClick={() => { setShowDeleteConfirm(selectedSale.id); setSelectedSale(null) }}
                className="w-full mt-4 py-2 rounded-lg bg-red-50 text-red-600 text-sm font-medium hover:bg-red-100 transition-colors">
                Eliminar venta
              </button>
            )}
            {!editMode && selectedSale.notes && (
              <div className="mt-4 p-3 bg-amber-50 rounded-lg">
                <p className="text-xs font-medium text-amber-700 mb-1">📝 Notas:</p>
                <p className="text-sm text-amber-900">{selectedSale.notes}</p>
              </div>
            )}
            {selectedSale.status === 'cancelled' && saleDetail?.cancelReason && (
              <div className="mt-4 p-3 bg-red-50 rounded-lg">
                <p className="text-xs font-medium text-red-600 mb-1">Motivo de cancelación:</p>
                <p className="text-sm text-red-700">{saleDetail.cancelReason}</p>
              </div>
            )}
            {selectedSale.status === 'cancelled' && !saleDetail?.cancelReason && (
              <div className="mt-4 p-3 bg-gray-50 rounded-lg">
                <p className="text-xs text-[var(--color-text)]">Venta cancelada (sin motivo registrado)</p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Delete confirmation modal */}
      {showDeleteConfirm && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={() => setShowDeleteConfirm(null)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6" onClick={e => e.stopPropagation()}>
            <h2 className="text-lg font-bold text-[var(--color-text-dark)] mb-2">
              {isAdminOrManager ? 'Eliminar venta' : 'Solicitar eliminación'}
            </h2>
            <p className="text-sm text-[var(--color-text)] mb-4">
              {isAdminOrManager
                ? 'Esta acción cancelará la venta y devolverá el stock. No se puede deshacer.'
                : 'Tu solicitud será revisada por un administrador o gerente.'}
            </p>
            <div className="mb-4">
              <label className="label">Razón (opcional)</label>
              <input value={deleteReason} onChange={e => setDeleteReason(e.target.value)} className="input" placeholder="Ej: Error en el registro" />
            </div>
            <div className="flex gap-2">
              <button onClick={() => handleDelete(showDeleteConfirm)}
                disabled={deleteMutation.isPending || requestDeleteMutation.isPending}
                className="flex-1 py-2 rounded-lg bg-red-500 text-white text-sm font-medium hover:bg-red-600 transition-colors disabled:opacity-50">
                {deleteMutation.isPending || requestDeleteMutation.isPending ? 'Procesando...' : isAdminOrManager ? 'Eliminar' : 'Solicitar'}
              </button>
              <button onClick={() => setShowDeleteConfirm(null)} className="flex-1 py-2 rounded-lg border border-[var(--color-border)] text-sm text-[var(--color-text)]">Cancelar</button>
            </div>
            {(deleteMutation.isError || requestDeleteMutation.isError) && (
              <p className="text-red-500 text-xs mt-2">{((deleteMutation.error || requestDeleteMutation.error) as Error)?.message}</p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
