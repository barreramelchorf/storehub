'use client'
import { usePathname, useParams } from 'next/navigation'
import { Tabs } from '@/components/admin/Tabs'

/** Caja has two views: the cash sessions and the cash movements (both need cash.view). Each one is a route. */
export function CashTabs() {
  const params = useParams(); const pathname = usePathname()
  const base = `/t/${params.slug}/admin/cash`
  const current = pathname.startsWith(`${base}/movements`) ? 'movements' : 'sessions'
  return (
    <Tabs label="Vista de caja" value={current} items={[
      { key: 'sessions', label: 'Sesiones', href: base },
      { key: 'movements', label: 'Movimientos', href: `${base}/movements` },
    ]} />
  )
}
