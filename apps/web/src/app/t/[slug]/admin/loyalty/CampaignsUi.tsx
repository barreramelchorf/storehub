'use client'
// Loyalty › Campañas: send an offer now or schedule it (spec .kiro/specs/loyalty-scheduled-campaigns.md).
// Dates are typed on the STORE's clock and converted with Intl (zonedWallClockToUtc), never by subtracting hours.
import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { renderNotification, NOTIFICATION_VARIABLES, zonedWallClockToUtc, wallClockOf, scheduleProblem, campaignChangeable, CAMPAIGN_MAX_DAYS_AHEAD } from '@storehub/schemas'

const TZ = process.env.NEXT_PUBLIC_TIMEZONE ?? 'America/Mexico_City'

interface Campaign {
  id: string; message: string; status: string; sentCount: number; targetCount: number
  scheduledAt: string | null; cancelReason: string | null; expiresAt: string | null
}

/** `timestamp` columns come without a zone and are UTC (the API sends ISO with Z; a string without it is still UTC). */
const toDate = (iso: string) => new Date(iso.endsWith('Z') ? iso : iso + 'Z')
const whenText = (iso: string) => toDate(iso)
  .toLocaleString('es-MX', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).replace(/\./g, '')

const CANCEL_TEXT: Record<string, string> = {
  owner: 'Cancelada',
  late: 'No se envió a tiempo',
  expired: 'Ya había vencido',
  program_inactive: 'El programa estaba desactivado',
  loyalty_off: 'Lealtad no estaba activa',
  addon_removed: 'La tienda ya no tiene este tipo de tarjeta',
  superseded: 'Salió una oferta más reciente',
}

function statusLabel(c: Pick<Campaign, 'status' | 'cancelReason'>) {
  if (c.status === 'cancelled') return CANCEL_TEXT[c.cancelReason ?? 'owner'] ?? 'Cancelada'
  return ({ scheduled: 'Programada', pending: 'En cola', sending: 'Enviando…', sent: 'Enviada', failed: 'Error' } as Record<string, string>)[c.status] ?? c.status
}
function statusStyle(s: string) {
  return ({
    scheduled: 'bg-amber-50 text-amber-700', pending: 'bg-gray-100 text-gray-600', sending: 'bg-blue-50 text-blue-600',
    sent: 'bg-green-50 text-green-700', failed: 'bg-red-50 text-red-600', cancelled: 'bg-gray-100 text-gray-500',
  } as Record<string, string>)[s] ?? 'bg-gray-100 text-gray-600'
}

export function CampaignsTab({ token }: { token: string }) {
  const qc = useQueryClient()
  const [message, setMessage] = useState('')
  const [programId, setProgramId] = useState('')
  const [mode, setMode] = useState<'now' | 'later'>('now')
  const [date, setDate] = useState('')
  const [time, setTime] = useState('')
  // Quick pick the owner chose (shown as selected). Kept as state, not derived from date/time: "En 1 hora" moves with
  // the clock, so comparing values would unmark it a minute later. Any manual change of date or time clears it.
  const [quickPick, setQuickPick] = useState<string | null>(null)
  const [editing, setEditing] = useState<Campaign | null>(null)
  const [toCancel, setToCancel] = useState<Campaign | null>(null)
  // Why the last edit/cancel did not go through (e.g. the campaign had already started). Shown above the lists, so it stays after the row is gone.
  const [actionError, setActionError] = useState<string | null>(null)
  const refresh = () => { qc.invalidateQueries({ queryKey: ['loyalty-campaigns'] }); qc.invalidateQueries({ queryKey: ['loyalty-campaign-audience'] }) }

  const { data: campaigns } = useQuery<Campaign[]>({
    queryKey: ['loyalty-campaigns'],
    queryFn: () => api('/api/admin/loyalty/campaigns', { token }),
    refetchInterval: 5000,
  })
  const { data: programs } = useQuery({
    queryKey: ['loyalty-programs'],
    queryFn: () => api('/api/admin/loyalty/programs', { token }),
  })
  const activePrograms = (programs ?? []).filter((p: any) => p.active)
  // Auto-select when there's exactly one program.
  const effectiveProgramId = programId || (activePrograms.length === 1 ? activePrograms[0].id : '')
  const { data: info } = useQuery({
    queryKey: ['tenant-config'],
    queryFn: () => api('/api/public/info', { token }),
  })
  const selectedProgram = activePrograms.find((p: any) => p.id === effectiveProgramId)
  // Same example card as the notices section, so the preview reads the same way.
  const example = {
    customerName: 'Ana López',
    businessName: info?.config?.meta?.title || info?.name || 'Tu negocio',
    points: Math.max(0, Math.min(selectedProgram?.rewardThreshold || 3, 3)),
    rewardThreshold: selectedProgram?.rewardThreshold || null,
    rewardDescription: selectedProgram?.rewardDescription || null,
  }
  const { data: audience } = useQuery<{ reachable: number; total: number }>({
    queryKey: ['loyalty-campaign-audience', effectiveProgramId],
    queryFn: () => api(`/api/admin/loyalty/campaigns/audience?program=${effectiveProgramId}`, { token }),
    enabled: !!effectiveProgramId,
  })

  // The typed date and time as an instant, and why it cannot be used (checked again by the server).
  const scheduling = mode === 'later' || !!editing
  const scheduledAt = scheduling && date && time ? zonedWallClockToUtc(date, time, TZ) : null
  const dateProblem = scheduling && date && time
    ? (scheduledAt ? scheduleProblem(scheduledAt, new Date())?.message ?? null : 'Elige una fecha y una hora válidas.')
    : null
  const today = wallClockOf(new Date(), TZ).date
  const lastDay = wallClockOf(new Date(Date.now() + CAMPAIGN_MAX_DAYS_AHEAD * 86_400_000), TZ).date
  // Quick picks, on the store's clock. "En 1 hora" is rounded up to the next 5 minutes.
  const quickPicks = () => {
    const soon = wallClockOf(new Date(Math.ceil((Date.now() + 3_600_000) / 300_000) * 300_000), TZ)
    const tomorrow = wallClockOf(new Date(Date.now() + 86_400_000), TZ).date
    return [
      { label: 'En 1 hora', date: soon.date, time: soon.time },
      { label: 'Mañana 9:00', date: tomorrow, time: '09:00' },
      { label: 'Mañana 13:00', date: tomorrow, time: '13:00' },
    ]
  }

  // "Programar" starts filled with the store's clock + 10 min, rounded up to the next 5 (so 10 to 15 min ahead, past the
  // 5 min minimum). Date and time come from the same instant, so 23:55 becomes tomorrow 00:05. Computed on the click,
  // not on page load, and only when empty: switching to "Enviar ahora" and back keeps what the owner chose.
  const startScheduling = () => {
    setMode('later')
    if (date || time) return
    const soon = wallClockOf(new Date(Math.ceil((Date.now() + 600_000) / 300_000) * 300_000), TZ)
    setDate(soon.date); setTime(soon.time)
  }

  const reset = () => { setMessage(''); setEditing(null); setDate(''); setTime(''); setQuickPick(null); setMode('now') }

  const save = useMutation({
    mutationFn: () => editing
      ? api(`/api/admin/loyalty/campaigns/${editing.id}`, { method: 'PUT', token, body: JSON.stringify({ message, scheduledAt: scheduledAt!.toISOString() }) })
      : api('/api/admin/loyalty/campaigns', { method: 'POST', token, body: JSON.stringify({
        message, programId: effectiveProgramId || undefined, ...(mode === 'later' ? { scheduledAt: scheduledAt!.toISOString() } : {}),
      }) }),
    onSuccess: () => { reset(); setActionError(null); refresh() },
    onError: () => refresh(),
  })
  const cancel = useMutation({
    mutationFn: (id: string) => api(`/api/admin/loyalty/campaigns/${id}/cancel`, { method: 'POST', token }),
    onSuccess: () => { setToCancel(null); refresh() },
    onError: (err) => { setToCancel(null); setActionError((err as Error).message); refresh() },
  })

  const startEdit = (c: Campaign) => {
    const w = wallClockOf(toDate(c.scheduledAt!), TZ)
    setEditing(c); setMessage(c.message); setDate(w.date); setTime(w.time); setQuickPick(null); setMode('later'); setActionError(null)
    save.reset()
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const canSubmit = !!message.trim() && !!effectiveProgramId && !save.isPending && (!scheduling || (!!scheduledAt && !dateProblem))
  const scheduled = (campaigns ?? []).filter((c) => c.status === 'scheduled').sort((a, b) => a.scheduledAt!.localeCompare(b.scheduledAt!))
  const history = (campaigns ?? []).filter((c) => c.status !== 'scheduled')

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-xl border border-gray-100 p-5" data-testid="campaign-form">
        <h3 className="font-bold text-gray-800 mb-1">{editing ? 'Editar oferta programada' : 'Nueva oferta'}</h3>
        <p className="text-sm text-gray-500 mb-3" data-testid="campaign-audience">
          {audience
            ? <>{mode === 'later' || editing ? 'Hoy llegaría a' : 'Se enviará a'} <strong>{audience.reachable}</strong> de {audience.total} {audience.total === 1 ? 'tarjeta' : 'tarjetas'}: las que están instaladas en un celular.
                {mode === 'later' || editing ? ' El número final se calcula al enviar.' : ''}
                {audience.total > audience.reachable ? ` Las otras ${audience.total - audience.reachable} no tienen dónde recibirla; verán la oferta si instalan su tarjeta.` : ''}</>
            : 'Se enviará a las tarjetas instaladas en un celular.'}
          {' '}Llega como notificación discreta en el pase.
        </p>
        {activePrograms.length > 1 && !editing && (
          <select
            value={effectiveProgramId} onChange={(e) => setProgramId(e.target.value)}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 mb-3 focus:outline-none focus:ring-2 focus:ring-gray-400">
            <option value="">Elige el programa…</option>
            {activePrograms.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        )}
        <textarea
          value={message} onChange={(e) => setMessage(e.target.value)} maxLength={200} rows={2}
          data-testid="campaign-message"
          placeholder="Ej. 2x1 en cafés hoy 🎉"
          className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-gray-400"
        />
        <p className="text-xs text-gray-400 mt-1">
          Puedes usar{' '}
          {NOTIFICATION_VARIABLES.map((v, i) => (
            <span key={v.key} title={v.help}><code className="text-gray-600">{v.key}</code>{i < NOTIFICATION_VARIABLES.length - 1 ? ', ' : '.'}</span>
          ))}{' '}
          Cada cliente recibe su texto: {'{nombre}'} es el primer nombre registrado.
        </p>
        {/\{\w+\}/.test(message) && (
          <p className="text-xs text-gray-400 mt-1">Ejemplo: <span className="text-gray-600">{renderNotification(message, example)}</span></p>
        )}

        {!editing && (
          <div className="grid grid-cols-2 gap-2 mt-3" role="group" aria-label="Cuándo enviar">
            {([['now', 'Enviar ahora'], ['later', 'Programar']] as const).map(([k, label]) => (
              <button key={k} type="button" onClick={() => (k === 'later' ? startScheduling() : setMode(k))} data-testid={`campaign-mode-${k}`} aria-pressed={mode === k}
                className={`min-h-[44px] rounded-lg border text-sm font-medium ${mode === k ? 'bg-gray-900 text-white border-gray-900' : 'border-gray-300 text-gray-700'}`}>{label}</button>
            ))}
          </div>
        )}
        {scheduling && (
          <div className="mt-3">
            <div className="grid grid-cols-3 gap-2 mb-2" role="group" aria-label="Horarios rápidos">
              {quickPicks().map((q) => (
                <button key={q.label} type="button" data-testid="campaign-quick" aria-pressed={quickPick === q.label}
                  onClick={() => { setDate(q.date); setTime(q.time); setQuickPick(q.label) }}
                  className={`min-h-[44px] rounded-lg border px-1 whitespace-nowrap text-xs sm:text-sm font-medium ${quickPick === q.label ? 'bg-gray-900 text-white border-gray-900' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}>{q.label}</button>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="block text-xs text-gray-500">Fecha
                <input type="date" value={date} min={today} max={lastDay} onChange={(e) => { setDate(e.target.value); setQuickPick(null) }} data-testid="campaign-date"
                  className="mt-1 w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm text-gray-800 bg-white focus:outline-none focus:ring-2 focus:ring-gray-400" />
              </label>
              <label className="block text-xs text-gray-500">Hora
                <input type="time" step={300} value={time} onChange={(e) => { setTime(e.target.value); setQuickPick(null) }} data-testid="campaign-time"
                  className="mt-1 w-full min-h-[44px] border border-gray-300 rounded-lg px-3 py-2 text-sm text-gray-800 bg-white focus:outline-none focus:ring-2 focus:ring-gray-400" />
              </label>
            </div>
            {dateProblem && <p className="text-xs mt-1 text-red-600" data-testid="campaign-date-help">{dateProblem}</p>}
          </div>
        )}

        <div className="flex items-center justify-between mt-2 gap-2">
          <span className="text-xs text-gray-400">{message.length}/200</span>
          <div className="flex gap-2">
            {editing && <button onClick={() => { reset(); save.reset() }} data-testid="campaign-edit-cancel" className="min-h-[44px] border border-gray-300 text-gray-700 rounded-lg px-4 py-2 text-sm">Cancelar</button>}
            <button
              onClick={() => save.mutate()} disabled={!canSubmit} data-testid="campaign-submit"
              className="min-h-[44px] bg-gray-900 text-white rounded-lg px-4 py-2 text-sm font-medium hover:bg-gray-800 disabled:opacity-50">
              {save.isPending ? 'Guardando…' : editing ? 'Guardar cambios' : mode === 'later' ? 'Programar oferta' : 'Enviar oferta'}
            </button>
          </div>
        </div>
        {save.isError && <p className="text-sm text-red-600 mt-2" data-testid="campaign-error">{(save.error as Error).message}</p>}
      </div>

      {actionError && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2" data-testid="campaign-row-error">{actionError}</p>}

      {scheduled.length > 0 && (
        <div data-testid="campaign-scheduled">
          <h3 className="font-bold text-gray-800 mb-2">Programadas</h3>
          <div className="space-y-2">
            {scheduled.map((c) => (
              <div key={c.id} className="bg-white rounded-xl border border-amber-100 p-4" data-testid="campaign-scheduled-item">
                <p className="text-gray-800 break-words">{c.message}</p>
                <p className="text-xs text-amber-700 font-medium mt-2" data-testid="campaign-scheduled-at">Sale el {whenText(c.scheduledAt!)}</p>
                {campaignChangeable(c.status) && (
                  <div className="flex gap-2 mt-3">
                    <button onClick={() => startEdit(c)} data-testid="campaign-edit" className="min-h-[44px] flex-1 border border-gray-300 text-gray-700 rounded-lg px-3 text-sm">Editar</button>
                    <button onClick={() => { setActionError(null); setToCancel(c) }} data-testid="campaign-cancel" className="min-h-[44px] flex-1 border border-red-200 text-red-600 rounded-lg px-3 text-sm">Cancelar</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div>
        <h3 className="font-bold text-gray-800 mb-2">Historial</h3>
        {history.length === 0 && <p className="text-gray-400 text-center py-6">Sin campañas todavía.</p>}
        <div className="space-y-2">
          {history.map((c) => (
            <div key={c.id} className="bg-white rounded-xl border border-gray-100 p-4" data-testid="campaign-history-item">
              <p className="text-gray-800 break-words">{c.message}</p>
              <div className="flex items-center justify-between mt-2 text-xs gap-2">
                <span className={`rounded-full px-2 py-0.5 font-medium ${statusStyle(c.status)}`}>{statusLabel(c)}</span>
                <span className="text-gray-400">
                  {c.status === 'cancelled' ? (c.scheduledAt ? `Era para el ${whenText(c.scheduledAt)}` : '') : `${c.sentCount}/${c.targetCount} enviadas`}
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>

      <ConfirmDialog
        open={!!toCancel} title="Cancelar oferta programada"
        message={toCancel ? `No se enviará la oferta del ${whenText(toCancel.scheduledAt!)}.` : ''}
        confirmLabel="Cancelar oferta" cancelLabel="Volver" loading={cancel.isPending}
        onConfirm={() => toCancel && cancel.mutate(toCancel.id)} onCancel={() => setToCancel(null)}
      />
    </div>
  )
}

