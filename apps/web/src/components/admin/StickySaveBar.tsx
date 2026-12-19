'use client'

/**
 * Save bar fixed to the bottom of the screen on a phone (below `md`). On a long form the "Guardar" button used to be only
 * at the top, out of reach after scrolling. On a computer the page keeps its own button in the header, so this bar hides.
 * The page adds bottom padding (`pb-24 md:pb-0`) so the last card is not covered.
 */
export function StickySaveBar({ dirty, saving, saved, onSave, label = 'Guardar cambios' }: {
  dirty: boolean
  saving: boolean
  /** The last save went through and nothing has changed since. */
  saved: boolean
  onSave: () => void
  label?: string
}) {
  return (
    <div className="fixed inset-x-0 bottom-0 z-30 border-t border-[var(--color-border)] bg-white/95 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-4px_12px_rgba(0,0,0,0.06)] backdrop-blur md:hidden" data-testid="sticky-save-bar">
      <p className="mb-2 min-h-[16px] text-center text-xs" role="status" aria-live="polite">
        {dirty ? <span className="font-medium text-amber-700">● Hay cambios sin guardar</span>
          : saved ? <span className="text-green-700">✓ Guardado</span> : null}
      </p>
      <button type="button" onClick={onSave} disabled={saving} className="btn-primary min-h-[48px] w-full">{saving ? 'Guardando...' : label}</button>
    </div>
  )
}
