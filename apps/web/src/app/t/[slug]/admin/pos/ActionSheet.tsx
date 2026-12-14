'use client'
import { X } from 'lucide-react'

/**
 * Panel of big labeled actions (POS). One component for "Acciones de la venta" and "Caja" so both look and behave the
 * same. Phone: a bottom sheet (Square's "•••" menu, Material bottom sheets). Computer: the same panel, centered.
 * Rows are emoji on a soft colored square plus a name and a hint (style "D", 2026-12-08): the name explains the action,
 * the emoji only helps to spot it, since each system draws emojis its own way.
 */
export interface SheetRow {
  key: string
  label: string
  hint: string
  emoji: string
  /** Tailwind background of the emoji square, e.g. "bg-sky-100". */
  tone: string
  onClick: () => void
  disabled?: boolean
  /** Already in use (a note written, a discount applied): shows a check. */
  active?: boolean
  /** Red label, and kept apart at the end of the list (empty the cart, close the drawer). */
  danger?: boolean
  testId?: string
}

export function ActionSheet({ title, subtitle, rows, onClose }: {
  title: string
  subtitle?: string
  rows: SheetRow[]
  onClose: () => void
}) {
  const safe = rows.filter((r) => !r.danger)
  const danger = rows.filter((r) => r.danger)
  const row = (r: SheetRow) => (
    <li key={r.key}>
      <button type="button" disabled={r.disabled} data-testid={r.testId}
        onClick={() => { onClose(); r.onClick() }}
        className="flex min-h-[60px] w-full items-center gap-3 rounded-2xl px-3 text-left hover:bg-gray-50 disabled:opacity-40">
        <span aria-hidden="true" className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-2xl leading-none ${r.tone}`}>{r.emoji}</span>
        <span className="min-w-0">
          <span className={`block text-[15px] font-semibold ${r.danger ? 'text-red-600' : 'text-[var(--color-text-dark)]'}`}>{r.label}{r.active ? ' ✓' : ''}</span>
          <span className="block text-xs text-[var(--color-text)]">{r.hint}</span>
        </span>
      </button>
    </li>
  )

  return (
    <div className="fixed inset-0 z-[65] flex items-end bg-black/40 lg:items-center lg:justify-center lg:p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}
        className="w-full rounded-t-3xl bg-white p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-2xl motion-safe:animate-[fadeUp_.2s_ease-out] lg:max-w-md lg:rounded-3xl lg:pb-4">
        <div className="mx-auto mb-3 h-1.5 w-12 rounded-full bg-gray-200 lg:hidden" aria-hidden="true" />
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-base font-bold text-[var(--color-text-dark)]">{title}</p>
            {subtitle && <p className="text-xs text-[var(--color-text)]">{subtitle}</p>}
          </div>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[var(--color-text)] hover:bg-gray-100">
            <X size={22} aria-hidden="true" />
          </button>
        </div>
        <ul className="space-y-1.5">{safe.map(row)}</ul>
        {danger.length > 0 && <ul className="mt-2 space-y-1.5 border-t border-[var(--color-border)] pt-2">{danger.map(row)}</ul>}
      </div>
    </div>
  )
}
