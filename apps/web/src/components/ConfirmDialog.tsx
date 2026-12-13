'use client'
import { useState, type ReactNode } from 'react'

interface ConfirmDialogProps {
  open: boolean
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  loading?: boolean
  /** Only one button (a notice that must be read, e.g. "Entendido"). */
  hideCancel?: boolean
  /** Extra content between the message and the buttons (a small form, e.g. the cash movement or its void reason). */
  children?: ReactNode
  /** Greys out the confirm button (the form inside `children` is not valid yet). */
  confirmDisabled?: boolean
  onConfirm: () => void
  onCancel: () => void
}

/**
 * App-wide confirmation modal. Replaces the browser's native confirm() so
 * destructive actions use a consistent, themed dialog.
 */
export function ConfirmDialog({
  open, title, message,
  confirmLabel = 'Confirmar', cancelLabel = 'Cancelar',
  danger = true, loading = false, hideCancel = false, children, confirmDisabled = false,
  onConfirm, onCancel,
}: ConfirmDialogProps) {
  if (!open) return null
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-[60] p-4" onClick={onCancel}>
      <div className="bg-white rounded-xl shadow-xl w-full max-w-xs max-h-[90vh] overflow-y-auto p-6" onClick={e => e.stopPropagation()}>
        <h2 className="text-lg font-bold text-[var(--color-text-dark)] mb-1">{title}</h2>
        <p className="text-sm text-[var(--color-text)] mb-4">{message}</p>
        {children}
        <div className="flex gap-2">
          <button
            onClick={onConfirm}
            disabled={loading || confirmDisabled}
            className={`flex-1 py-2.5 rounded-lg text-white text-sm font-medium transition-opacity hover:opacity-90 disabled:opacity-50 ${danger ? 'bg-red-500' : 'bg-[var(--color-primary)]'}`}
          >
            {loading ? '...' : confirmLabel}
          </button>
          {!hideCancel && (
            <button onClick={onCancel} className="flex-1 py-2.5 rounded-lg border border-[var(--color-border)] text-sm text-[var(--color-text-dark)] hover:bg-[var(--color-surface)] transition-colors">
              {cancelLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

type AskOptions = Pick<ConfirmDialogProps, 'title' | 'message' | 'confirmLabel' | 'cancelLabel' | 'danger' | 'hideCancel'>

/**
 * ConfirmDialog as an awaitable question, for flows that used `window.confirm()` / `alert()`:
 *   const { ask, dialog } = useConfirmDialog()
 *   if (!(await ask({ title, message }))) return
 *   …render {dialog} once in the component.
 * Resolves true on confirm, false on cancel or click outside. Not destructive by default (danger: false).
 */
export function useConfirmDialog(): { ask: (o: AskOptions) => Promise<boolean>; dialog: ReactNode } {
  const [pending, setPending] = useState<(AskOptions & { resolve: (v: boolean) => void }) | null>(null)
  const ask = (o: AskOptions) => new Promise<boolean>((resolve) => setPending({ danger: false, ...o, resolve }))
  const close = (v: boolean) => { pending?.resolve(v); setPending(null) }
  const dialog = pending ? (
    <ConfirmDialog open title={pending.title} message={pending.message} confirmLabel={pending.confirmLabel} cancelLabel={pending.cancelLabel}
      danger={pending.danger} hideCancel={pending.hideCancel} onConfirm={() => close(true)} onCancel={() => close(false)} />
  ) : null
  return { ask, dialog }
}
