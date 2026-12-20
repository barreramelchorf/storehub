'use client'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '@/lib/api'
import { getAuthStore } from '@/lib/store'
import { useParams } from 'next/navigation'
import { passwordRequirements } from '@storehub/schemas'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { PageHeader } from '@/components/admin/PageHeader'

export default function UsersPage() {
  const params = useParams(); const token = getAuthStore(params.slug as string)(s => s.token)!
  const queryClient = useQueryClient()
  const [modal, setModal] = useState<{ id: string | null } | null>(null)
  const [deactivateTarget, setDeactivateTarget] = useState<any>(null)
  const [reactivateTarget, setReactivateTarget] = useState<any>(null)
  const [form, setForm] = useState({ email: '', username: '', password: '', roleId: '', mustChangePassword: true })
  const [showPassword, setShowPassword] = useState(false)

  const { data: users } = useQuery({ queryKey: ['users'], queryFn: () => api('/api/admin/users', { token }) })
  const { data: roles } = useQuery({ queryKey: ['roles'], queryFn: () => api('/api/admin/roles', { token }) })

  const saveMutation = useMutation({
    mutationFn: (body: any) => {
      if (modal?.id) return api(`/api/admin/users/${modal.id}`, { method: 'PUT', body: JSON.stringify(body), token })
      return api('/api/admin/users', { method: 'POST', body: JSON.stringify(body), token })
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['users'] }); setModal(null) },
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/api/admin/users/${id}`, { method: 'DELETE', token }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['users'] }),
  })

  const reactivateMutation = useMutation({
    mutationFn: (id: string) => api(`/api/admin/users/${id}/reactivate`, { method: 'POST', token }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['users'] }),
  })

  const openNew = () => { setForm({ email: '', username: '', password: '', roleId: '', mustChangePassword: true }); setShowPassword(false); setModal({ id: null }) }
  const openEdit = (u: any) => { setForm({ email: u.email, username: u.username ?? '', password: '', roleId: u.roleId, mustChangePassword: false }); setShowPassword(false); setModal({ id: u.id }) }

  return (
    <div>
      <PageHeader title="Usuarios" actions={<button onClick={openNew} className="btn-primary min-h-[44px] sm:min-h-0 w-full sm:w-auto">+ Nuevo usuario</button>} />

      {/* Desktop table */}
      <div className="hidden md:block card overflow-x-auto">
        <table className="w-full text-sm min-w-[640px]">
          <thead><tr className="border-b border-[var(--color-border)] bg-[var(--color-surface)]"><th className="p-3 text-left table-header">Usuario</th><th className="p-3 table-header">Email</th><th className="p-3 table-header">Rol</th><th className="p-3 table-header">Estado</th><th className="p-3 table-header">Acciones</th></tr></thead>
          <tbody>
            {users?.map((u: any) => (
              <tr key={u.id} className="border-b border-[var(--color-border)]">
                <td className="p-3 font-medium text-[var(--color-text-dark)]">{u.username ?? '-'}</td>
                <td className="p-3 text-[var(--color-text)]">{u.email}</td>
                <td className="p-3 text-center"><span className="text-xs bg-indigo-50 text-indigo-600 px-2 py-0.5 rounded-full">{roles?.find((r: any) => r.id === u.roleId)?.name ?? '-'}</span></td>
                <td className="p-3 text-center">{u.active ? <span className="text-xs bg-green-50 text-green-600 px-2 py-0.5 rounded-full">Activo</span> : <span className="text-xs bg-red-50 text-red-500 px-2 py-0.5 rounded-full">Inactivo</span>}</td>
                <td className="p-3 text-center">
                  <div className="flex justify-center gap-1">
                    <button onClick={() => openEdit(u)} className="btn-secondary text-xs px-2 py-1">Editar</button>
                    <button onClick={() => (u.active ? setDeactivateTarget(u) : setReactivateTarget(u))} className={u.active ? 'btn-danger' : 'btn-secondary text-xs px-2 py-1'}>{u.active ? 'Desactivar' : 'Reactivar'}</button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Mobile cards */}
      <div className="md:hidden space-y-3">
        {users?.map((u: any) => (
          <div key={u.id} className="card p-4">
            <div className="flex justify-between items-start gap-3">
              <div className="min-w-0">
                <p className="font-medium text-[var(--color-text-dark)] truncate">{u.username ?? '-'}</p>
                <p className="text-xs text-[var(--color-text)] truncate">{u.email}</p>
                <div className="flex items-center gap-2 mt-1.5 flex-wrap">
                  <span className="text-xs bg-indigo-50 text-indigo-600 px-2 py-0.5 rounded-full">{roles?.find((r: any) => r.id === u.roleId)?.name ?? '-'}</span>
                  {u.active
                    ? <span className="text-xs bg-green-50 text-green-600 px-2 py-0.5 rounded-full">Activo</span>
                    : <span className="text-xs bg-red-50 text-red-500 px-2 py-0.5 rounded-full">Inactivo</span>}
                </div>
              </div>
            </div>
            <div className="flex gap-2 mt-3 pt-3 border-t border-[var(--color-border)]">
              <button onClick={() => openEdit(u)} className="flex-1 min-h-[44px] text-sm rounded-lg bg-[var(--color-surface)] border border-[var(--color-border)] text-[var(--color-text-dark)] font-medium hover:bg-gray-100 transition-colors">Editar</button>
              <button onClick={() => (u.active ? setDeactivateTarget(u) : setReactivateTarget(u))} className={`min-h-[44px] text-sm px-4 rounded-lg font-medium transition-colors ${u.active ? 'bg-red-50 text-red-600 hover:bg-red-100' : 'bg-green-50 text-green-700 hover:bg-green-100'}`}>{u.active ? 'Desactivar' : 'Reactivar'}</button>
            </div>
          </div>
        ))}
        {(!users || users.length === 0) && (
          <div className="card p-8 text-center text-[var(--color-text)]">No hay usuarios</div>
        )}
      </div>

      {modal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={() => setModal(null)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6 space-y-4" onClick={e => e.stopPropagation()}>
            <h2 className="text-lg font-bold text-[var(--color-text-dark)]">{modal.id ? 'Editar usuario' : 'Nuevo usuario'}</h2>
            <form onSubmit={e => { e.preventDefault(); const body: any = { email: form.email, username: form.username, roleId: form.roleId, mustChangePassword: form.mustChangePassword }; if (form.password) body.password = form.password; saveMutation.mutate(body) }} className="space-y-3">
              <div><label className="label">Nombre de usuario</label><input value={form.username} onChange={e => setForm(f => ({ ...f, username: e.target.value.replace(/\s/g, '') }))} className="input" placeholder="jose_perez" autoComplete="off" maxLength={32} title="De 3 a 32 caracteres: letras sin acentos, números, punto, guion o guion bajo. No distingue mayúsculas." /></div>
              <div><label className="label">Email</label><input type="email" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} className="input" required autoComplete="off" /></div>
              <div>
                <div className="flex items-center justify-between">
                  <label className="label">{modal.id ? 'Nueva contraseña (dejar vacío para no cambiar)' : 'Contraseña'}</label>
                  <button type="button" onClick={() => {
                    const chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
                    const symbols = '!@#$%&*'
                    let pass = ''
                    for (let i = 0; i < 6; i++) pass += chars[Math.floor(Math.random() * chars.length)]
                    pass += symbols[Math.floor(Math.random() * symbols.length)]
                    pass += '23456789'[Math.floor(Math.random() * 8)]
                    pass = pass.split('').sort(() => Math.random() - 0.5).join('')
                    setForm(f => ({ ...f, password: pass }))
                    setShowPassword(true)
                  }} className="text-xs text-[var(--color-primary)] hover:underline">Generar contraseña</button>
                </div>
                <div className="relative">
                  <input type={showPassword ? 'text' : 'password'} value={form.password} onChange={e => setForm(f => ({ ...f, password: e.target.value }))} className="input pr-10" autoComplete="new-password" {...(!modal.id && { required: true, minLength: 8 })} />
                  <button type="button" onClick={() => setShowPassword(v => !v)} aria-label="Mostrar u ocultar contraseña" className="absolute right-0 top-1/2 inline-flex h-11 w-11 -translate-y-1/2 items-center justify-center text-[var(--color-text)] hover:text-[var(--color-text-dark)]">
                    {showPassword ? (
                      <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                    ) : (
                      <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>
                    )}
                  </button>
                </div>
                {form.password && (
                  <div className="mt-2 space-y-1">
                    {passwordRequirements.map(req => (
                      <p key={req.key} className={`text-xs flex items-center gap-1 ${req.test(form.password) ? 'text-green-600' : 'text-[var(--color-text)]'}`}>
                        <span>{req.test(form.password) ? '✓' : '○'}</span> {req.label}
                      </p>
                    ))}
                  </div>
                )}
              </div>
              <div><label className="label">Rol</label>
                <select value={form.roleId} onChange={e => setForm(f => ({ ...f, roleId: e.target.value }))} className="input" required>
                  <option value="">Seleccionar...</option>
                  {roles?.map((r: any) => <option key={r.id} value={r.id}>{r.name}</option>)}
                </select>
              </div>
              <label className="flex items-center gap-2 cursor-pointer pt-1">
                <input type="checkbox" checked={form.mustChangePassword} onChange={e => setForm(f => ({ ...f, mustChangePassword: e.target.checked }))} className="w-4 h-4 rounded border-[var(--color-border)]" />
                <span className="text-sm text-[var(--color-text-dark)]">Pedir cambio de contraseña en próximo inicio de sesión</span>
              </label>
              <div className="flex gap-2 pt-2">
                <button type="submit" disabled={saveMutation.isPending} className="btn-primary flex-1">{saveMutation.isPending ? 'Guardando...' : 'Guardar'}</button>
                <button type="button" onClick={() => setModal(null)} className="btn-secondary">Cancelar</button>
              </div>
              {saveMutation.isError && <p className="text-red-500 text-xs">{(saveMutation.error as Error).message}</p>}
            </form>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={!!deactivateTarget}
        title="Desactivar usuario"
        message={deleteMutation.isError
          ? (deleteMutation.error as Error).message
          : `${deactivateTarget?.username || deactivateTarget?.email || 'Este usuario'} no podrá iniciar sesión. ¿Continuar?`}
        confirmLabel="Desactivar"
        loading={deleteMutation.isPending}
        onConfirm={() => deleteMutation.mutate(deactivateTarget.id, { onSuccess: () => { setDeactivateTarget(null); deleteMutation.reset() } })}
        onCancel={() => { setDeactivateTarget(null); deleteMutation.reset() }}
      />

      <ConfirmDialog
        open={!!reactivateTarget}
        title="Reactivar usuario"
        message={reactivateMutation.isError
          ? (reactivateMutation.error as Error).message
          : `${reactivateTarget?.username || reactivateTarget?.email || 'Este usuario'} podrá volver a iniciar sesión. ¿Continuar?`}
        confirmLabel="Reactivar"
        danger={false}
        loading={reactivateMutation.isPending}
        onConfirm={() => reactivateMutation.mutate(reactivateTarget.id, { onSuccess: () => { setReactivateTarget(null); reactivateMutation.reset() } })}
        onCancel={() => { setReactivateTarget(null); reactivateMutation.reset() }}
      />
    </div>
  )
}
