'use client'
import type { ReactNode } from 'react'

/**
 * On/off setting row for the admin (Configuración › Módulos): the whole row is the tap target (at least 56 px high), with
 * the switch on the right. It replaces a 20 px checkbox, which is hard to hit on a phone. `role="switch"` + `aria-checked`
 * tell screen readers it is an on/off setting.
 */
export function Switch({ checked, onChange, label, hint, disabled }: {
  checked: boolean
  onChange: (next: boolean) => void
  label: ReactNode
  hint?: ReactNode
  disabled?: boolean
}) {
  return (
    <button type="button" role="switch" aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)}
      className="flex min-h-[56px] w-full items-center justify-between gap-4 rounded-lg px-1 py-2 text-left hover:bg-[var(--color-surface)] disabled:opacity-50">
      <span className="min-w-0">
        <span className="block text-sm font-medium text-[var(--color-text-dark)]">{label}</span>
        {hint && <span className="mt-0.5 block text-xs text-[var(--color-text)]">{hint}</span>}
      </span>
      <span aria-hidden="true"
        className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors ${checked ? 'bg-[var(--color-primary)]' : 'bg-gray-300'}`}>
        <span className={`inline-block h-6 w-6 transform rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-[22px]' : 'translate-x-0.5'}`} />
      </span>
    </button>
  )
}
