'use client'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { storeProductsOf } from '@storehub/schemas'
import { useConfirmDialog } from '@/components/ConfirmDialog'

function platformFetch(path: string, opts: RequestInit = {}) {
  const key = localStorage.getItem('platform-key') ?? ''
  return fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', 'x-platform-key': key, ...opts.headers } }).then(async r => {
    if (!r.ok) throw new Error((await r.json()).error ?? 'Error')
    return r.json()
  })
}

type FormState = { name: string; slug: string; giro: string; adminEmail: string; adminUsername: string; adminPassword: string; customDomain: string; posEnabled: boolean; loyaltyEnabled: boolean; multiProgramEnabled: boolean; cardTypesEnabled: boolean }
// Both products start unchecked on a new store: choosing what was sold is a conscious step (the form refuses none).
const emptyForm: FormState = { name: '', slug: '', giro: 'other', adminEmail: '', adminUsername: 'admin', adminPassword: '', customDomain: '', posEnabled: false, loyaltyEnabled: false, multiProgramEnabled: false, cardTypesEnabled: false }
const productsLabel = (pos: boolean, loyalty: boolean) => (pos && loyalty ? 'POS + Lealtad' : loyalty ? 'Solo Lealtad' : 'Solo POS')

export default function PlatformPage() {
  const queryClient = useQueryClient()
  const [modal, setModal] = useState<'create' | { id: string; name: string; customDomain: string; giro: string; hadPos: boolean } | null>(null)
  const [form, setForm] = useState<FormState>(emptyForm)
  const [created, setCreated] = useState<{ slug: string; email: string; username: string; products: string } | null>(null)
  const { ask, dialog } = useConfirmDialog()

  const { data: allTenants } = useQuery({ queryKey: ['tenants'], queryFn: () => platformFetch('/api/platform/tenants') })
  // The landing demo store is listed apart and read-only: it is managed by seed-demo-store.ts and the server refuses edits.
  const tenants = allTenants?.filter((t: any) => !t.demo)
  const demoStores = allTenants?.filter((t: any) => t.demo) ?? []
  const { data: demoStatus } = useQuery({ queryKey: ['demo-status'], queryFn: () => fetch('/api/public/demo/config').then((r) => r.json()).catch(() => null) })

  const createTenant = useMutation({
    mutationFn: async (f: FormState) => {
      const products = [...(f.posEnabled ? ['pos'] : []), ...(f.loyaltyEnabled ? ['loyalty'] : [])]
      const res = await platformFetch('/api/platform/tenants', { method: 'POST', body: JSON.stringify({ name: f.name, slug: f.slug, giro: f.giro, adminEmail: f.adminEmail, adminUsername: f.adminUsername, adminPassword: f.adminPassword, products }) })
      // Add-ons are a second call (same endpoint the Editar window uses).
      if (f.loyaltyEnabled && (f.multiProgramEnabled || f.cardTypesEnabled)) {
        await platformFetch(`/api/platform/tenants/${res.tenant.id}`, { method: 'PUT', body: JSON.stringify({ multiProgramEnabled: f.multiProgramEnabled, cardTypesEnabled: f.cardTypesEnabled }) })
      }
      return res
    },
    onSuccess: (res: any, f: FormState) => {
      queryClient.invalidateQueries({ queryKey: ['tenants'] }); setModal(null)
      setCreated({ slug: res.tenant.slug, email: res.admin.email, username: res.admin.username, products: productsLabel(f.posEnabled, f.loyaltyEnabled) })
    },
  })

  const updateTenant = useMutation({
    mutationFn: ({ id, ...body }: any) => platformFetch(`/api/platform/tenants/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['tenants'] }); setModal(null) },
  })

  const openCreate = () => { setForm(emptyForm); setCreated(null); setModal('create') }
  const openEdit = (t: any) => { setForm({ ...form, name: t.name, giro: t.giro, customDomain: t.customDomain ?? '', posEnabled: storeProductsOf(t.config).pos, loyaltyEnabled: t.config?.modules?.loyalty ?? false, multiProgramEnabled: t.config?.modules?.loyaltyMultiProgram ?? false, cardTypesEnabled: t.config?.modules?.loyaltyCardTypes ?? false }); setModal({ id: t.id, name: t.name, customDomain: t.customDomain ?? '', giro: t.giro, hadPos: storeProductsOf(t.config).pos }) }

  return (
    <div>
      <div className="flex justify-between items-center mb-6">
        <h2 className="text-2xl font-bold text-[var(--color-text-dark)]">Tenants</h2>
        <button onClick={openCreate} className="btn-primary">+ Nuevo tenant</button>
      </div>

      {created && (
        <div className="card p-4 mb-4 text-sm border-green-300 bg-green-50" role="status" data-testid="tenant-created">
          <p className="font-semibold text-green-800">Tienda creada ({created.products})</p>
          <p className="mt-1">Panel del cliente: <a className="text-[var(--color-primary)] underline" href={`/t/${created.slug}/admin/login`} target="_blank">/t/{created.slug}/admin/login</a> · entra con el correo <code className="bg-white px-1 rounded">{created.email}</code> o con el usuario <code className="bg-white px-1 rounded">{created.username}</code></p>
          <p className="mt-1">La contraseña que escribiste es temporal: el sistema le pide cambiarla en su primer ingreso.</p>
        </div>
      )}
      <div className="card overflow-x-auto">
        <table className="w-full text-sm min-w-[640px]">
          <thead>
            <tr className="border-b border-[var(--color-border)] bg-[var(--color-surface)]">
              <th className="p-3 text-left table-header">Nombre</th>
              <th className="p-3 table-header">Slug</th>
              <th className="p-3 table-header">Productos</th>
              <th className="p-3 table-header">Custom Domain</th>
              <th className="p-3 table-header">Giro</th>
              <th className="p-3 table-header">Links</th>
              <th className="p-3 table-header">Acciones</th>
            </tr>
          </thead>
          <tbody>
            {tenants?.map((t: any) => (
              <tr key={t.id} className="border-b border-[var(--color-border)]">
                <td className="p-3 font-medium text-[var(--color-text-dark)]">{t.name}</td>
                <td className="p-3 text-center"><code className="text-xs bg-gray-100 px-2 py-0.5 rounded">{t.slug}</code></td>
                <td className="p-3 text-center text-xs" data-testid={`products-${t.slug}`}>{productsLabel(storeProductsOf(t.config).pos, storeProductsOf(t.config).loyalty)}</td>
                <td className="p-3 text-center text-xs">{t.customDomain ? <span className="text-green-600">{t.customDomain}</span> : <span className="text-gray-400">—</span>}</td>
                <td className="p-3 text-center text-xs">{t.giro}</td>
                <td className="p-3 text-center space-x-2">
                  <a href={t.customDomain ? `https://${t.customDomain}` : `/t/${t.slug}`} target="_blank" className="text-xs text-[var(--color-primary)] hover:underline">Tienda</a>
                  <a href={`/t/${t.slug}/admin/login`} target="_blank" className="text-xs text-[var(--color-primary)] hover:underline">Admin</a>
                </td>
                <td className="p-3 text-center">
                  <button onClick={() => openEdit(t)} className="btn-secondary text-xs px-2 py-1">Editar</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <section className="card mt-6 p-4 text-sm" aria-labelledby="demo-store" data-testid="platform-demo-store">
        <h3 id="demo-store" className="font-semibold text-[var(--color-text-dark)]">Demo de la landing (solo lectura)</h3>
        <p className="mt-1 text-[var(--color-text)]">
          Aquí viven las tarjetas de prueba de los visitantes de la landing (se borran a las 24 h). No se edita desde este panel:
          se administra con <code className="text-xs bg-gray-100 px-1 rounded">seed-demo-store.ts</code>, que la crea o la repara.
        </p>
        {demoStores.length === 0
          ? <p className="mt-2 text-amber-700">No existe la tienda de la demo: la landing muestra &quot;La demo no está disponible&quot;. Corre el seed.</p>
          : demoStores.map((t: any) => (
            <p key={t.id} className="mt-2">
              <span className="font-medium text-[var(--color-text-dark)]">{t.name}</span>{' '}
              <code className="text-xs bg-gray-100 px-2 py-0.5 rounded">{t.slug}</code>{' · '}
              {demoStatus?.available
                ? <span className="text-green-700">La demo está disponible</span>
                : <span className="text-amber-700">La demo NO está disponible (revisa el log de la API y corre el seed)</span>}
              {' · '}<a href="/#demo" target="_blank" className="text-[var(--color-primary)] hover:underline">Ver la demo</a>
            </p>
          ))}
      </section>

      {/* Create Modal */}
      {modal === 'create' && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={() => setModal(null)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-6 space-y-4" onClick={e => e.stopPropagation()}>
            <h2 className="text-lg font-bold text-[var(--color-text-dark)]">Nuevo tenant</h2>
            <form onSubmit={e => { e.preventDefault(); if (!form.posEnabled && !form.loyaltyEnabled) return; createTenant.mutate(form) }} className="space-y-3">
              <div><label className="label">Nombre del negocio</label><input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} className="input" required /></div>
              <div><label className="label">Slug (URL)</label><input value={form.slug} onChange={e => setForm(f => ({ ...f, slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') }))} className="input" required placeholder="mi-tienda" /></div>
              <div><label className="label">Giro</label>
                <select value={form.giro} onChange={e => setForm(f => ({ ...f, giro: e.target.value }))} className="input">
                  <option value="cafeteria">Cafetería</option><option value="restaurant">Restaurante</option><option value="electronics">Electrónica</option><option value="bakery">Panadería</option><option value="other">Otro</option>
                </select>
              </div>
              <div><label className="label">Email del admin</label><input type="email" value={form.adminEmail} onChange={e => setForm(f => ({ ...f, adminEmail: e.target.value }))} className="input" required /></div>
              <div><label className="label">Usuario del administrador</label><input value={form.adminUsername} onChange={e => setForm(f => ({ ...f, adminUsername: e.target.value }))} className="input" required minLength={3} maxLength={32} autoComplete="off" placeholder="admin" title="De 3 a 32 caracteres: letras sin acentos, números, punto, guion o guion bajo" data-testid="admin-username" /><p className="text-xs text-gray-500 mt-1">Con este usuario o con el correo entra a su panel.</p></div>
              <div><label className="label">Contraseña del admin</label><input type="password" value={form.adminPassword} onChange={e => setForm(f => ({ ...f, adminPassword: e.target.value }))} className="input" required minLength={8} /></div>
              <fieldset className="border-t border-[var(--color-border)] pt-3 space-y-2" data-testid="products-fieldset">
                <legend className="label">Productos contratados</legend>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={form.posEnabled} onChange={e => setForm(f => ({ ...f, posEnabled: e.target.checked }))} />
                  <span className="text-sm font-medium text-[var(--color-text-dark)]">Punto de venta (POS)</span>
                </label>
                <p className="text-xs text-[var(--color-text)] -mt-1 ml-6">Ventas, caja, inventario, analytics, aprobaciones.</p>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={form.loyaltyEnabled}
                    onChange={e => setForm(f => ({ ...f, loyaltyEnabled: e.target.checked, multiProgramEnabled: e.target.checked ? f.multiProgramEnabled : false, cardTypesEnabled: e.target.checked ? f.cardTypesEnabled : false }))} />
                  <span className="text-sm font-medium text-[var(--color-text-dark)]">Lealtad (Wallet)</span>
                </label>
                <p className="text-xs text-[var(--color-text)] -mt-1 ml-6">Tarjetas en Apple/Google Wallet, escáner, campañas y avisos.</p>
                {!form.posEnabled && !form.loyaltyEnabled && <p className="text-xs text-red-600">Elige al menos un producto.</p>}
                {form.posEnabled && form.loyaltyEnabled && <p className="text-xs text-[var(--color-text)]">Con los dos productos también se activa la integración (tarjeta en la venta, premio como producto de $0).</p>}
              </fieldset>
              {form.loyaltyEnabled && <div className="space-y-2">
                <label className={`flex items-center gap-2 ${form.loyaltyEnabled ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'}`}>
                  <input type="checkbox" checked={form.multiProgramEnabled} disabled={!form.loyaltyEnabled}
                    onChange={e => setForm(f => ({ ...f, multiProgramEnabled: e.target.checked }))} />
                  <span className="text-sm font-medium text-[var(--color-text-dark)]">Add-on: Múltiples programas</span>
                </label>
                <label className={`flex items-center gap-2 ${form.loyaltyEnabled ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'}`}>
                  <input type="checkbox" checked={form.cardTypesEnabled} disabled={!form.loyaltyEnabled}
                    onChange={e => setForm(f => ({ ...f, cardTypesEnabled: e.target.checked }))} />
                  <span className="text-sm font-medium text-[var(--color-text-dark)]">Add-on: Tipos de tarjeta (regalo, cashback, cupón, descuento)</span>
                </label>
              </div>}
              <div className="flex gap-2 pt-2">
                <button type="submit" disabled={createTenant.isPending || (!form.posEnabled && !form.loyaltyEnabled)} className="btn-primary flex-1">{createTenant.isPending ? 'Creando...' : 'Crear tenant'}</button>
                <button type="button" onClick={() => setModal(null)} className="btn-secondary">Cancelar</button>
              </div>
              {createTenant.isError && <p className="text-red-500 text-xs">{(createTenant.error as Error).message}</p>}
            </form>
          </div>
        </div>
      )}

      {/* Edit Modal */}
      {modal && modal !== 'create' && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={() => setModal(null)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-6 space-y-4" onClick={e => e.stopPropagation()}>
            <h2 className="text-lg font-bold text-[var(--color-text-dark)]">Editar tenant</h2>
            <form onSubmit={async e => { e.preventDefault(); if (!form.posEnabled && !form.loyaltyEnabled) return; if (modal.hadPos && !form.posEnabled && !(await ask({ title: 'Quitar el punto de venta', message: 'La tienda dejará de ver ventas, caja, inventario, analytics y aprobaciones. No se borra ningún dato. ¿Continuar?', confirmLabel: 'Quitar POS', danger: true }))) return; updateTenant.mutate({ id: modal.id, name: form.name, giro: form.giro, customDomain: form.customDomain, posEnabled: form.posEnabled, loyaltyEnabled: form.loyaltyEnabled, multiProgramEnabled: form.loyaltyEnabled && form.multiProgramEnabled, cardTypesEnabled: form.loyaltyEnabled && form.cardTypesEnabled }) }} className="space-y-3">
              <div><label className="label">Nombre</label><input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} className="input" required /></div>
              <div><label className="label">Giro</label>
                <select value={form.giro} onChange={e => setForm(f => ({ ...f, giro: e.target.value }))} className="input">
                  <option value="cafeteria">Cafetería</option><option value="restaurant">Restaurante</option><option value="electronics">Electrónica</option><option value="bakery">Panadería</option><option value="other">Otro</option>
                </select>
              </div>
              <div>
                <label className="label">Custom Domain</label>
                <input value={form.customDomain} onChange={e => setForm(f => ({ ...f, customDomain: e.target.value }))} className="input" placeholder="ejemplo.com" />
                <p className="text-xs text-[var(--color-text)] mt-1">El dominio debe apuntar a 5.189.172.140 (registro A). Luego agregar al YAML de Pulumi para generar el certificado TLS.</p>
              </div>
              <div className="border-t border-[var(--color-border)] pt-3 space-y-2">
                <p className="label">Productos contratados</p>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={form.posEnabled} onChange={e => setForm(f => ({ ...f, posEnabled: e.target.checked }))} />
                  <span className="text-sm font-medium text-[var(--color-text-dark)]">Punto de venta (POS)</span>
                </label>
                <p className="text-xs text-[var(--color-text)] -mt-1 ml-6">Quitarlo oculta ventas, caja, inventario, analytics y aprobaciones. No borra nada: al volver a activarlo todo sigue ahí.</p>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={form.loyaltyEnabled}
                    onChange={e => setForm(f => ({ ...f, loyaltyEnabled: e.target.checked, multiProgramEnabled: e.target.checked ? f.multiProgramEnabled : false, cardTypesEnabled: e.target.checked ? f.cardTypesEnabled : false }))} />
                  <span className="text-sm font-medium text-[var(--color-text-dark)]">Lealtad (Wallet)</span>
                </label>
                <p className="text-xs text-[var(--color-text)] -mt-1 ml-6">Programa de tarjetas en Apple/Google Wallet.</p>
                {!form.posEnabled && !form.loyaltyEnabled && <p className="text-xs text-red-600">La tienda debe tener al menos un producto.</p>}

                <label className={`flex items-center gap-2 ${form.loyaltyEnabled ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'}`}>
                  <input type="checkbox" checked={form.multiProgramEnabled} disabled={!form.loyaltyEnabled}
                    onChange={e => setForm(f => ({ ...f, multiProgramEnabled: e.target.checked }))} />
                  <span className="text-sm font-medium text-[var(--color-text-dark)]">Add-on: Múltiples programas</span>
                </label>
                <p className="text-xs text-[var(--color-text)] -mt-1 ml-6">Permite más de un programa del mismo tipo. Requiere el add-on de Lealtad.</p>

                <label className={`flex items-center gap-2 ${form.loyaltyEnabled ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'}`}>
                  <input type="checkbox" checked={form.cardTypesEnabled} disabled={!form.loyaltyEnabled}
                    onChange={e => setForm(f => ({ ...f, cardTypesEnabled: e.target.checked }))} />
                  <span className="text-sm font-medium text-[var(--color-text-dark)]">Add-on: Tipos de tarjeta</span>
                </label>
                <p className="text-xs text-[var(--color-text)] -mt-1 ml-6">Regalo, cashback, cupón y descuento, además de sellos. Requiere el add-on de Lealtad. Si lo quitas, los clientes siguen usando su saldo y sus cupones vigentes, pero no se venden, recargan ni entregan tarjetas nuevas.</p>
              </div>
              <div className="flex gap-2 pt-2">
                <button type="submit" disabled={updateTenant.isPending || (!form.posEnabled && !form.loyaltyEnabled)} className="btn-primary flex-1">{updateTenant.isPending ? 'Guardando...' : 'Guardar'}</button>
                <button type="button" onClick={() => setModal(null)} className="btn-secondary">Cancelar</button>
              </div>
              {updateTenant.isError && <p className="text-red-500 text-xs">{(updateTenant.error as Error).message}</p>}
            </form>
          </div>
        </div>
      )}
      {dialog}
    </div>
  )
}
