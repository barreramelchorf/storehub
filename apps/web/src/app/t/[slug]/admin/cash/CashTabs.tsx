'use client'
import Link from 'next/link'
import { usePathname, useParams } from 'next/navigation'

/** Caja has two views: the cash sessions and the cash movements (both need cash.view). */
export function CashTabs() {
  const params = useParams(); const pathname = usePathname()
  const base = `/t/${params.slug}/admin/cash`
  const tabs = [{ href: base, label: 'Sesiones' }, { href: `${base}/movements`, label: 'Movimientos' }]
  return (
    <div className="flex gap-2 mb-4" role="tablist">
      {tabs.map(t => {
        const active = t.href === base ? pathname === base || pathname === `${base}/` : pathname.startsWith(t.href)
        return (
          <Link key={t.href} href={t.href} role="tab" aria-selected={active}
            className={`min-h-[40px] px-4 inline-flex items-center rounded-lg text-sm font-medium border ${active ? 'bg-[var(--color-primary)] text-white border-transparent' : 'border-[var(--color-border)] text-[var(--color-text-dark)] hover:bg-[var(--color-surface)]'}`}>
            {t.label}
          </Link>
        )
      })}
    </div>
  )
}
