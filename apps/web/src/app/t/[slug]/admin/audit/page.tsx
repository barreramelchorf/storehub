'use client'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '@/lib/api'
import { getAuthStore } from '@/lib/store'
import { useParams } from 'next/navigation'
import { PageHeader } from '@/components/admin/PageHeader'

export default function AuditPage() {
  const params = useParams(); const token = getAuthStore(params.slug as string)(s => s.token)!
  const [filter, setFilter] = useState('')

  const { data } = useQuery({ queryKey: ['audit', filter], queryFn: () => api(`/api/admin/audit${filter ? `?eventType=${filter}` : ''}`, { token }) })

  const eventTypes = ['price_override', 'sale_backdated', 'product_created', 'product_updated', 'product_deleted', 'settings_updated', 'user_created', 'role_updated', 'loyalty_code_lockout', 'cash_movement_created', 'cash_movement_voided']

  return (
    <div>
      <PageHeader title="Auditoría" actions={
        <select value={filter} onChange={e => setFilter(e.target.value)} className="input w-full sm:w-auto" aria-label="Tipo de evento">
          <option value="">Todos los eventos</option>
          {eventTypes.map(t => <option key={t} value={t}>{t.replace(/_/g, ' ')}</option>)}
        </select>
      } />

      {/* Phone: one card per event (the table needs 700 px). The detail opens on demand. */}
      <div className="space-y-3 md:hidden" data-testid="audit-cards">
        {data?.map((log: any) => (
          <div key={log.id} className="card p-4">
            <div className="flex items-start justify-between gap-2">
              <span className="rounded bg-gray-100 px-2 py-0.5 text-xs font-medium break-all">{log.eventType}</span>
              <span className="shrink-0 text-xs text-[var(--color-text)]">{new Date(log.createdAt).toLocaleString()}</span>
            </div>
            <p className="mt-2 text-xs text-[var(--color-text)]">{log.entityType}</p>
            {log.payload && Object.keys(log.payload).length > 0 && (
              <details className="mt-2">
                <summary className="min-h-[44px] flex items-center text-sm font-medium text-[var(--color-primary)] cursor-pointer">Ver detalle</summary>
                <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--color-surface)] p-2 text-xs">{JSON.stringify(log.payload, null, 2)}</pre>
              </details>
            )}
          </div>
        ))}
        {data?.length === 0 && <div className="card p-6 text-center text-[var(--color-text)]">Sin eventos registrados</div>}
      </div>

      <div className="hidden md:block card overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="border-b border-[var(--color-border)] bg-[var(--color-surface)]"><th className="p-3 text-left table-header">Fecha</th><th className="p-3 table-header">Evento</th><th className="p-3 table-header">Entidad</th><th className="p-3 text-left table-header">Detalle</th></tr></thead>
          <tbody>
            {data?.map((log: any) => (
              <tr key={log.id} className="border-b border-[var(--color-border)]">
                <td className="p-3 text-xs text-[var(--color-text)]">{new Date(log.createdAt).toLocaleString()}</td>
                <td className="p-3 text-center"><span className="text-xs bg-gray-100 px-2 py-0.5 rounded">{log.eventType}</span></td>
                <td className="p-3 text-center text-xs">{log.entityType}</td>
                <td className="p-3 text-xs text-[var(--color-text)] max-w-xs truncate">{JSON.stringify(log.payload)}</td>
              </tr>
            ))}
            {data?.length === 0 && <tr><td colSpan={4} className="p-6 text-center text-[var(--color-text)]">Sin eventos registrados</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}
