'use client'
import { useState } from 'react'
import { X } from 'lucide-react'

/**
 * Actions of the cart header (POS). Emojis on a soft colored square, always with the action's name next to them: each
 * system draws emojis its own way (a cashier on Android did not recognize the loyalty one), so the name is what explains
 * the action and the emoji only helps to spot it (owner's choice, style "D", 2026-12-08).
 *
 * - Computer (lg and up): every action inline, 40 px buttons; the loyalty one also says "Tarjeta".
 * - Phone: only "Tarjeta" and "Más" (48 px). "Más" opens a bottom sheet with big labeled rows (the pattern of Square's
 *   "•••" sale menu and Material's bottom sheets), so small screens never need a 20 px target.
 *
 * Each action is passed only when it applies (no Point terminal = no "Imprimir cuenta"; no multicomanda = no "Dividir").
 */
export interface CartAction {
  key: 'bill' | 'note' | 'split' | 'clear'
  onClick: () => void
  disabled?: boolean
  /** Shown as active (a note already written). */
  active?: boolean
}

const META: Record<CartAction['key'], { label: string; hint: string; emoji: string; tone: string }> = {
  bill: { label: 'Imprimir cuenta', hint: 'Envía la cuenta a la terminal antes de cobrar', emoji: '🧾', tone: 'bg-sky-100' },
  note: { label: 'Nota de la venta', hint: 'Agrega una nota a esta venta', emoji: '📝', tone: 'bg-amber-100' },
  split: { label: 'Dividir comanda', hint: 'Pasa productos a otra comanda', emoji: '✂️', tone: 'bg-violet-100' },
  clear: { label: 'Vaciar carrito', hint: 'Quita todos los productos', emoji: '🗑️', tone: 'bg-red-100' },
}

export function PosCartActions({ actions, loyalty, loyaltyCount }: {
  actions: CartAction[]
  /** "Tarjeta" (loyalty card), when loyalty is on for this user. */
  loyalty?: () => void
  loyaltyCount: number
}) {
  const [open, setOpen] = useState(false)
  const iconBtn = 'inline-flex h-10 min-w-10 items-center justify-center gap-1.5 rounded-lg px-2.5 text-sm font-semibold transition-colors'
  const LoyaltyBadge = loyaltyCount > 0
    ? <span className="ml-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--color-primary)] px-1 text-[11px] font-bold text-white">{loyaltyCount}</span>
    : null

  return (
    <>
      {/* Computer: inline */}
      <div className="hidden items-center gap-1.5 lg:flex" data-testid="cart-actions-inline">
        {loyalty && (
          <button type="button" onClick={loyalty} aria-label="Agregar tarjeta de lealtad" title="Agregar tarjeta de lealtad"
            className={`${iconBtn} bg-[var(--color-surface)] text-[var(--color-text-dark)] hover:bg-gray-100`}>
            <span aria-hidden="true" className="text-base leading-none">🎟️</span>Tarjeta{LoyaltyBadge}
          </button>
        )}
        {actions.map((a) => {
          const { label, emoji, tone } = META[a.key]
          return (
            <button key={a.key} type="button" onClick={a.onClick} disabled={a.disabled} aria-label={label} title={label}
              className={`${iconBtn} ${tone} disabled:opacity-40 hover:brightness-95 ${a.active ? 'ring-2 ring-[var(--color-primary)]' : ''}`}>
              <span aria-hidden="true" className="text-lg leading-none">{emoji}</span>
            </button>
          )
        })}
      </div>

      {/* Phone: "Tarjeta" + "Más" */}
      <div className="flex items-center gap-2 lg:hidden" data-testid="cart-actions-mobile">
        {loyalty && (
          <button type="button" onClick={loyalty} aria-label="Agregar tarjeta de lealtad"
            className="inline-flex h-12 items-center gap-1.5 rounded-xl bg-[var(--color-surface)] px-3 text-sm font-semibold text-[var(--color-text-dark)] ring-1 ring-[var(--color-border)]">
            <span aria-hidden="true" className="text-lg leading-none">🎟️</span>Tarjeta{LoyaltyBadge}
          </button>
        )}
        {actions.length > 0 && (
          <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open}
            className="inline-flex h-12 items-center gap-1.5 rounded-xl bg-[var(--color-surface)] px-3 text-sm font-semibold text-[var(--color-text-dark)] ring-1 ring-[var(--color-border)]">
            <span aria-hidden="true" className="text-lg font-bold leading-none tracking-widest">•••</span>Más
          </button>
        )}
      </div>

      {open && (
        <div className="fixed inset-0 z-[65] flex items-end bg-black/40 lg:hidden" onClick={() => setOpen(false)}>
          <div role="dialog" aria-modal="true" aria-label="Acciones de la venta" onClick={(e) => e.stopPropagation()}
            className="w-full rounded-t-3xl bg-white p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-2xl motion-safe:animate-[fadeUp_.2s_ease-out]">
            <div className="mx-auto mb-3 h-1.5 w-12 rounded-full bg-gray-200" aria-hidden="true" />
            <div className="mb-2 flex items-center justify-between">
              <p className="text-base font-bold text-[var(--color-text-dark)]">Acciones de la venta</p>
              <button type="button" onClick={() => setOpen(false)} aria-label="Cerrar" className="inline-flex h-11 w-11 items-center justify-center rounded-full text-[var(--color-text)] hover:bg-gray-100">
                <X size={22} aria-hidden="true" />
              </button>
            </div>
            <ul className="space-y-1.5">
              {actions.map((a) => {
                const { label, hint, emoji, tone } = META[a.key]
                return (
                  <li key={a.key}>
                    <button type="button" disabled={a.disabled}
                      onClick={() => { setOpen(false); a.onClick() }}
                      className="flex min-h-[60px] w-full items-center gap-3 rounded-2xl px-3 text-left hover:bg-gray-50 disabled:opacity-40">
                      <span aria-hidden="true" className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-2xl leading-none ${tone}`}>{emoji}</span>
                      <span className="min-w-0">
                        <span className={`block text-[15px] font-semibold ${a.key === 'clear' ? 'text-red-600' : 'text-[var(--color-text-dark)]'}`}>{label}{a.active ? ' ✓' : ''}</span>
                        <span className="block text-xs text-[var(--color-text)]">{hint}</span>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </div>
        </div>
      )}
    </>
  )
}
