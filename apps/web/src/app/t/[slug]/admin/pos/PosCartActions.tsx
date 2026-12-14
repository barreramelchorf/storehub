'use client'
import { useState } from 'react'
import { ActionSheet } from './ActionSheet'

/**
 * Actions of the cart header (POS): "Tarjeta" (loyalty card) and "Más", the same on a phone (48 px) and a computer
 * (40 px). "Más" opens the shared ActionSheet with big labeled rows. With discount and date there are six actions, too
 * many for the 384 px cart column on a computer, so the computer uses the same panel instead of a row of icons.
 * Emojis go on a soft colored square, always with the action's name next to them: each system draws emojis its own way
 * (a cashier on Android did not recognize the loyalty one), so the name explains the action and the emoji only helps to
 * spot it (owner's choice, style "D", 2026-12-08). Discount and date change the money or the day of the sale, so once
 * set they also show as tags above the total (page).
 *
 * Each action is passed only when it applies (no Point terminal = no "Imprimir cuenta"; no multicomanda = no "Dividir").
 */
export interface CartAction {
  key: 'bill' | 'note' | 'discount' | 'date' | 'split' | 'clear'
  onClick: () => void
  disabled?: boolean
  /** Shown as active (a note written, a discount or another date set). */
  active?: boolean
}

const META: Record<CartAction['key'], { label: string; hint: string; emoji: string; tone: string }> = {
  bill: { label: 'Imprimir cuenta', hint: 'Envía la cuenta a la terminal antes de cobrar', emoji: '🧾', tone: 'bg-sky-100' },
  note: { label: 'Nota de la venta', hint: 'Agrega una nota a esta venta', emoji: '📝', tone: 'bg-amber-100' },
  // Not 🏷️ (in Loyalty it means "discount card"), not 💲 (Apple draws a heavy black "$"), not 💰 (Ventas in the menu).
  discount: { label: 'Descuento', hint: 'Resta un monto al total', emoji: '🔻', tone: 'bg-emerald-100' },
  // 🗓️ and not 📅: Apple's 📅 shows a fixed date ("JUL 17") that reads like the sale's date.
  date: { label: 'Cambiar fecha', hint: 'Registra la venta en otro día', emoji: '🗓️', tone: 'bg-orange-100' },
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
  const btn = 'inline-flex h-12 lg:h-10 items-center gap-1.5 rounded-xl bg-[var(--color-surface)] px-3 text-sm font-semibold text-[var(--color-text-dark)] ring-1 ring-[var(--color-border)] hover:bg-gray-100 whitespace-nowrap'
  const LoyaltyBadge = loyaltyCount > 0
    ? <span className="ml-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--color-primary)] px-1 text-[11px] font-bold text-white">{loyaltyCount}</span>
    : null

  return (
    <>
      <div className="flex items-center gap-2" data-testid="cart-actions">
        {loyalty && (
          <button type="button" onClick={loyalty} aria-label="Agregar tarjeta de lealtad" title="Agregar tarjeta de lealtad"
            className={`${btn} ${loyaltyCount > 0 ? 'ring-2 ring-[var(--color-primary)]' : ''}`}>
            <span aria-hidden="true" className="text-lg leading-none">🎟️</span>Tarjeta{LoyaltyBadge}
          </button>
        )}
        {actions.length > 0 && (
          <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open} title="Más acciones de la venta" className={btn}>
            <span aria-hidden="true" className="text-lg font-bold leading-none tracking-widest">•••</span>Más
            {/* A note, discount or other date in use: a dot, so they are not forgotten behind "Más". */}
            {actions.some((a) => a.active) && <span className="h-2 w-2 rounded-full bg-[var(--color-primary)]" aria-label="hay opciones en uso" />}
          </button>
        )}
      </div>

      {open && (
        <ActionSheet title="Acciones de la venta" onClose={() => setOpen(false)}
          rows={actions.map((a) => ({ ...META[a.key], key: a.key, onClick: a.onClick, disabled: a.disabled, active: a.active, danger: a.key === 'clear' }))} />
      )}
    </>
  )
}
