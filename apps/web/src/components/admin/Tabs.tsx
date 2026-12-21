'use client'
import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'

/**
 * Segmented tabs for the admin (Inventario, Analytics, Lealtad, Caja…). They fill the width on a phone; when they do not
 * fit they scroll sideways with a fade on the edge that has more, and the selected tab is always scrolled into view (on
 * a 360 px phone Lealtad cut "Campañas" in half with no hint that there was more).
 *
 * - `icon`: on a phone it goes above the label so four tabs fit in 312 px; from `sm` up, next to it.
 * - `href`: the tab is a link (Caja's two views are routes), otherwise a button that calls `onChange`.
 * - `wrap`: the labels break onto two or three lines on a phone so ALL tabs are visible at once (no sideways scroll), for
 *   tabs with long labels and counters (Notificaciones). From `sm` up they are one line again.
 * - `size="sm"`: a small switch inside a card (Top productos: Cantidad / Ingresos), still 36 px high.
 */
export interface TabItem<K extends string> { key: K; label: string; icon?: string; href?: string }

export function Tabs<K extends string>({ items, value, onChange, label, size = 'md', wrap = false }: {
  items: TabItem<K>[]
  value: K
  onChange?: (key: K) => void
  /** What the tabs choose, for screen readers ("Vista del inventario"). */
  label: string
  size?: 'md' | 'sm'
  wrap?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [fade, setFade] = useState({ left: false, right: false })

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () => setFade({ left: el.scrollLeft > 2, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 2 })
    update()
    el.addEventListener('scroll', update, { passive: true })
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => { el.removeEventListener('scroll', update); ro.disconnect() }
  }, [items.length])

  // Keep the selected tab visible (also when the page opens on a tab that starts off screen).
  useEffect(() => {
    const el = ref.current?.querySelector<HTMLElement>('[aria-selected="true"]')
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [value])

  const sm = size === 'sm'
  const tab = (active: boolean, hasIcon: boolean) => [
    'flex flex-1 items-center justify-center rounded-lg font-medium transition-colors',
    wrap ? 'min-w-0 basis-0 whitespace-normal break-words text-center leading-tight sm:basis-auto sm:min-w-max sm:whitespace-nowrap' : 'min-w-max whitespace-nowrap',
    sm ? 'min-h-[36px] px-3 text-xs' : 'min-h-[44px] px-2 text-sm sm:min-h-[40px] sm:px-3',
    hasIcon && !sm ? 'flex-col gap-0.5 py-1 text-xs sm:flex-row sm:gap-1.5 sm:text-sm' : 'gap-1.5',
    active ? 'bg-[var(--color-primary)] text-white shadow-sm' : 'text-[var(--color-text-dark)] hover:bg-white/70',
  ].join(' ')

  return (
    <div className={`relative ${sm ? '' : 'w-full sm:w-auto'}`}>
      <div ref={ref} role="tablist" aria-label={label}
        className={`flex gap-1 ${wrap ? 'sm:overflow-x-auto' : 'overflow-x-auto'} rounded-xl bg-[var(--color-surface)] p-1 ring-1 ring-[var(--color-border)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden`}>
        {items.map((t) => {
          const active = t.key === value
          const inner = (
            <>
              {t.icon && <span aria-hidden="true" className={sm ? '' : 'text-base leading-none'}>{t.icon}</span>}
              <span>{t.label}</span>
            </>
          )
          return t.href
            ? <Link key={t.key} href={t.href} role="tab" aria-selected={active} className={tab(active, !!t.icon)}>{inner}</Link>
            : <button key={t.key} type="button" role="tab" aria-selected={active} onClick={() => onChange?.(t.key)} className={tab(active, !!t.icon)}>{inner}</button>
        })}
      </div>
      {fade.left && <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 w-6 rounded-l-xl bg-gradient-to-r from-[var(--color-surface)] to-transparent" />}
      {fade.right && <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 w-6 rounded-r-xl bg-gradient-to-l from-[var(--color-surface)] to-transparent" />}
    </div>
  )
}
