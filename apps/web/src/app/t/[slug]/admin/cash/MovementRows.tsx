'use client'
import { formatMoney } from '@storehub/schemas/money'
import { CASH_MOVEMENT_CATEGORY_LABELS } from '@storehub/schemas/cash-movements'

export const when = (d: string | Date) => new Date(d).toLocaleString('es-MX', { timeZone: process.env.NEXT_PUBLIC_TIMEZONE ?? 'America/Mexico_City', dateStyle: 'short', timeStyle: 'short' })

/** One cash movement as a card (phone and the small session dialog). Voided ones are struck through and labelled. */
export function MovementCard({ m, action }: { m: any; action?: React.ReactNode }) {
  const voided = !!m.voidedAt
  return (
    <div className="card p-3 text-sm" data-testid="movement-row" data-voided={voided ? 'true' : 'false'}>
      <div className="flex justify-between items-start gap-2">
        <div className="min-w-0">
          <p className={`font-medium ${voided ? 'line-through text-gray-400' : 'text-[var(--color-text-dark)]'}`}>
            {m.direction === 'out' ? 'Salida' : 'Entrada'} · {CASH_MOVEMENT_CATEGORY_LABELS[m.category] ?? m.category}
          </p>
          <p className={`text-xs break-words ${voided ? 'line-through text-gray-400' : 'text-[var(--color-text)]'}`}>{m.reason}</p>
        </div>
        <span className={`font-semibold whitespace-nowrap ${voided ? 'line-through text-gray-400' : m.direction === 'out' ? 'text-red-600' : 'text-green-600'}`}>
          {m.direction === 'out' ? '−' : '+'}{formatMoney(m.amountCents)}
        </span>
      </div>
      <p className="text-[11px] text-[var(--color-text)] mt-1">{when(m.createdAt)} · {m.createdByName}</p>
      {voided && <p className="text-[11px] text-amber-700 mt-1"><span className="bg-amber-50 px-1.5 py-0.5 rounded-full mr-1">Anulado</span>{m.voidReason} · {m.voidedByName}</p>}
      {action}
    </div>
  )
}
