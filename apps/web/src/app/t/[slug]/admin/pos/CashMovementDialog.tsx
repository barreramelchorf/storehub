'use client'
import { useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { formatMoney } from '@storehub/schemas/money'
import {
  CASH_MOVEMENT_CATEGORIES, CASH_MOVEMENT_CATEGORY_LABELS, CASH_MOVEMENT_REASON_MAX, checkMovement, parsePesosToCents,
  type CashDirection,
} from '@storehub/schemas/cash-movements'

/**
 * POS: register cash that enters or leaves the open cash session (spec .kiro/specs/cash-sessions.md, Fase 2A).
 * The form lives inside ConfirmDialog. One requestId per form: a double tap or a retry cannot register two movements.
 * The server answers 409 CASH_MOVEMENT_EXCEEDS_EXPECTED (no figures: the close is a blind count) when an exit is bigger
 * than the cash that should be there; the cashier confirms and the same request is sent again with confirmExceeds.
 */
export function CashMovementDialog({ token, onClose, onDone, initialDirection = 'out' }: {
  token: string; onClose: () => void; onDone: (message: string) => void
  /** Chosen in the "Caja" panel (Entrada / Salida); the cashier can still switch it here. */
  initialDirection?: CashDirection
}) {
  const queryClient = useQueryClient()
  const [direction, setDirection] = useState<CashDirection>(initialDirection)
  const [category, setCategory] = useState<string>(CASH_MOVEMENT_CATEGORIES[initialDirection][0])
  const [amountText, setAmountText] = useState('')
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [warnExceeds, setWarnExceeds] = useState(false)
  const requestId = useRef<string>(crypto.randomUUID())
  const busy = useRef(false)

  const { data } = useQuery({
    queryKey: ['cash-session-movements'],
    queryFn: () => api('/api/admin/cash-session/current/movements', { token }),
  })
  const recent: any[] = data?.items ?? []

  const amount = parsePesosToCents(amountText)
  const check = amount.ok ? checkMovement({ direction, category, amountCents: amount.cents, reason }) : amount
  const amountError = amountText.trim() !== '' && !amount.ok ? amount.error : null
  const valid = check.ok

  function pickDirection(d: CashDirection) {
    setDirection(d)
    setCategory(CASH_MOVEMENT_CATEGORIES[d][0])
    setError(null)
  }

  async function send(confirmExceeds: boolean) {
    if (!amount.ok || !valid || busy.current) return
    busy.current = true; setSending(true); setError(null)
    try {
      await api('/api/admin/cash-movements', {
        method: 'POST', token,
        body: JSON.stringify({ requestId: requestId.current, direction, category, amountCents: amount.cents, reason: reason.trim(), ...(confirmExceeds && { confirmExceeds: true }) }),
      })
      queryClient.invalidateQueries({ queryKey: ['cash-session-movements'] })
      onDone(`${direction === 'out' ? 'Salida' : 'Entrada'} de ${formatMoney(amount.cents)} registrada`)
      onClose()
    } catch (e: any) {
      if (e.code === 'CASH_MOVEMENT_EXCEEDS_EXPECTED') setWarnExceeds(true)
      else if (e.status === 404 || e.status === 405) setError('No se pudo registrar el movimiento ahora. Intenta de nuevo en un minuto.')
      else if (e.status) setError(e.message ?? 'No se pudo registrar el movimiento.')
      else setError('No se pudo conectar. Intenta de nuevo: el movimiento no se duplicará.')
    } finally { busy.current = false; setSending(false) }
  }

  const label = direction === 'out' ? 'salida' : 'entrada'
  return (
    <>
      <ConfirmDialog
        open title="Entrada / salida de efectivo"
        message="Registra el efectivo que entra o sale de la caja sin ser una venta."
        confirmLabel={`Registrar ${label}`} danger={false} loading={sending} confirmDisabled={!valid}
        onConfirm={() => send(false)} onCancel={() => { if (!sending) onClose() }}
      >
        <div className="space-y-3 mb-4">
          <div className="grid grid-cols-2 gap-2" role="group" aria-label="Tipo de movimiento">
            {(['out', 'in'] as CashDirection[]).map(d => (
              <button key={d} type="button" onClick={() => pickDirection(d)} aria-pressed={direction === d} data-testid={`cash-mv-dir-${d}`}
                className={`min-h-[44px] rounded-lg text-sm font-medium border ${direction === d ? (d === 'out' ? 'bg-red-50 border-red-300 text-red-700' : 'bg-green-50 border-green-300 text-green-700') : 'border-[var(--color-border)] text-[var(--color-text-dark)]'}`}>
                {d === 'out' ? 'Salida' : 'Entrada'}
              </button>
            ))}
          </div>
          <div>
            <label className="label" htmlFor="cash-mv-category">Categoría</label>
            <select id="cash-mv-category" value={category} onChange={e => setCategory(e.target.value)} className="input w-full min-h-[44px]">
              {CASH_MOVEMENT_CATEGORIES[direction].map(c => <option key={c} value={c}>{CASH_MOVEMENT_CATEGORY_LABELS[c]}</option>)}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="cash-mv-amount">Monto</label>
            <input id="cash-mv-amount" type="text" inputMode="decimal" autoComplete="off" value={amountText} onChange={e => setAmountText(e.target.value)} className="input w-full min-h-[44px]" placeholder="$0.00" />
            {amountError && <p className="text-red-500 text-xs mt-1" role="alert">{amountError}</p>}
          </div>
          <div>
            <label className="label" htmlFor="cash-mv-reason">Motivo</label>
            <input id="cash-mv-reason" type="text" value={reason} maxLength={CASH_MOVEMENT_REASON_MAX} onChange={e => setReason(e.target.value)} className="input w-full min-h-[44px]" placeholder="Ej. Hielo y vasos" />
            <p className="text-[10px] text-[var(--color-text)] mt-1">No escribas datos personales de clientes.</p>
          </div>
          {error && <p className="text-red-500 text-xs" role="alert" data-testid="cash-mv-error">{error}</p>}
          {recent.length > 0 && (
            <div>
              <p className="text-xs font-medium text-[var(--color-text-dark)] mb-1">Registrados en esta caja</p>
              <ul className="space-y-1 max-h-32 overflow-y-auto" data-testid="cash-mv-recent">
                {recent.map(m => (
                  <li key={m.id} className={`text-xs flex justify-between gap-2 ${m.voidedAt ? 'line-through text-gray-400' : 'text-[var(--color-text)]'}`}>
                    <span className="truncate">{m.direction === 'out' ? '−' : '+'} {CASH_MOVEMENT_CATEGORY_LABELS[m.category]} · {m.reason}{m.voidedAt ? ' (anulado)' : ''}</span>
                    <span className="whitespace-nowrap">{formatMoney(m.amountCents)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </ConfirmDialog>
      <ConfirmDialog
        open={warnExceeds} title="Salida mayor al efectivo esperado"
        message="Esta salida es mayor que el efectivo que debería haber en la caja. ¿Registrarla de todos modos?"
        confirmLabel="Sí, registrar" danger={false} loading={sending}
        onConfirm={() => { setWarnExceeds(false); send(true) }} onCancel={() => setWarnExceeds(false)}
      />
    </>
  )
}
