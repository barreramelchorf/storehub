import type { ReactNode } from 'react'

/**
 * Title of an admin page plus its actions (tabs, filters, "+ Nuevo…"). On a phone the actions go below the title and use
 * the full width; from `sm` up they share the row, as before. One component so no page puts a title and five buttons in
 * one row again: on a 360 px phone that hid "Modificadores" (Inventario) and "Año"/"Rango" (Analytics) off screen.
 */
export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <h1 className="text-2xl font-bold text-[var(--color-text-dark)]">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-[var(--color-text)]">{subtitle}</p>}
      </div>
      {actions && <div className="flex min-w-0 flex-wrap items-center gap-2 sm:justify-end [&>*]:min-w-0">{actions}</div>}
    </div>
  )
}
