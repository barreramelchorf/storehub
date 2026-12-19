'use client'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useState, useRef } from 'react'
import { api } from '@/lib/api'
import { getAuthStore } from '@/lib/store'
import { useParams } from 'next/navigation'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { PageHeader } from '@/components/admin/PageHeader'

export default function DocumentsPage() {
  const params = useParams(); const token = getAuthStore(params.slug as string)(s => s.token)!
  const queryClient = useQueryClient()
  const [docSlug, setDocSlug] = useState('')
  const [name, setName] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const updateFileRef = useRef<HTMLInputElement>(null)
  const [updatingId, setUpdatingId] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<any>(null)

  const { data: docs } = useQuery({ queryKey: ['documents'], queryFn: () => api('/api/admin/documents', { token }) })

  const uploadMutation = useMutation({
    mutationFn: async () => {
      const file = fileRef.current?.files?.[0]
      if (!file) throw new Error('Selecciona un archivo')
      const formData = new FormData()
      formData.append('slug', docSlug)
      formData.append('name', name || file.name)
      formData.append('file', file, file.name)
      const res = await fetch(`/api/admin/documents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'x-tenant-slug': window.location.pathname.match(/^\/t\/([a-z0-9-]+)/)?.[1] ?? '' },
        body: formData,
      })
      if (!res.ok) { const b = await res.json(); throw new Error(b.error) }
      return res.json()
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['documents'] }); setDocSlug(''); setName(''); if(fileRef.current) fileRef.current.value = '' },
  })

  const updateFileMutation = useMutation({
    mutationFn: async (id: string) => {
      const file = updateFileRef.current?.files?.[0]
      if (!file) throw new Error('Selecciona un archivo')
      const formData = new FormData()
      formData.append('file', file, file.name)
      const res = await fetch(`/api/admin/documents/${id}/file`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'x-tenant-slug': window.location.pathname.match(/^\/t\/([a-z0-9-]+)/)?.[1] ?? '' },
        body: formData,
      })
      if (!res.ok) { const b = await res.json(); throw new Error(b.error) }
      return res.json()
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['documents'] }); setUpdatingId(null); if(updateFileRef.current) updateFileRef.current.value = '' },
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/api/admin/documents/${id}`, { method: 'DELETE', token }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['documents'] }),
  })

  const handleUpdateClick = (id: string) => {
    setUpdatingId(id)
    updateFileRef.current?.click()
  }

  const handleUpdateFileSelected = () => {
    if (updatingId && updateFileRef.current?.files?.[0]) {
      updateFileMutation.mutate(updatingId)
    }
  }

  return (
    <div>
      <PageHeader title="Documentos PDF" />

      <div className="bg-white rounded-lg shadow p-4 mb-4">
        <h2 className="font-medium mb-3">Subir PDF</h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
          <div>
            <label className="label">Archivo PDF</label>
            <button type="button" onClick={() => fileRef.current?.click()} className="btn-secondary w-full text-left truncate">
              {fileRef.current?.files?.[0]?.name ?? 'Seleccionar archivo...'}
            </button>
            <input type="file" accept=".pdf" ref={fileRef} className="hidden" onChange={() => setName(fileRef.current?.files?.[0]?.name ?? '')} />
          </div>
          <div><label className="label">Nombre</label><input placeholder="Nombre" value={name} onChange={e => setName(e.target.value)} className="input" /></div>
          <div><label className="label">Slug</label><input placeholder="ej: menu" value={docSlug} onChange={e => setDocSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} className="input" required /></div>
        </div>
        <button onClick={() => uploadMutation.mutate()} disabled={!docSlug || uploadMutation.isPending} className="btn-primary mt-3">
          {uploadMutation.isPending ? 'Subiendo...' : 'Subir documento'}
        </button>
        {uploadMutation.isError && <p className="text-red-500 text-xs mt-2">{(uploadMutation.error as Error).message}</p>}
        {uploadMutation.isSuccess && <p className="text-green-500 text-xs mt-2">✓ Subido</p>}
      </div>

      {/* Hidden file input for update */}
      <input type="file" accept=".pdf" ref={updateFileRef} className="hidden" onChange={handleUpdateFileSelected} />

      <div className="bg-white rounded-lg shadow p-4">
        {(!docs || docs.length === 0) && <p className="text-gray-500 text-sm">No hay documentos.</p>}
        <div className="space-y-2">
          {docs?.map((d: any) => (
            <div key={d.id} className="flex items-center justify-between border-b pb-2">
              <div>
                <p className="font-medium text-sm">{d.name}</p>
                <p className="text-xs text-gray-400">/{d.slug}.pdf {d.active ? '✅ Activo' : '🚫 Inactivo'}</p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => handleUpdateClick(d.id)}
                  disabled={updateFileMutation.isPending && updatingId === d.id}
                  className="text-xs px-2 py-1 rounded-md bg-blue-50 text-blue-600 hover:bg-blue-100 transition-colors disabled:opacity-50"
                >
                  {updateFileMutation.isPending && updatingId === d.id ? '...' : '📄 Actualizar'}
                </button>
                <button onClick={() => setDeleteTarget(d)} className="text-xs px-2 py-1 rounded-md bg-red-50 text-red-600 hover:bg-red-100 transition-colors">Eliminar</button>
              </div>
            </div>
          ))}
        </div>
        {updateFileMutation.isSuccess && <p className="text-green-500 text-xs mt-2">✓ Documento actualizado</p>}
        {updateFileMutation.isError && <p className="text-red-500 text-xs mt-2">{(updateFileMutation.error as Error).message}</p>}
      </div>

      <ConfirmDialog
        open={!!deleteTarget}
        title="Eliminar documento"
        message={`¿Eliminar "${deleteTarget?.name ?? ''}"? Esta acción no se puede deshacer.`}
        confirmLabel="Eliminar"
        loading={deleteMutation.isPending}
        onConfirm={() => deleteMutation.mutate(deleteTarget.id, { onSuccess: () => setDeleteTarget(null) })}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}
