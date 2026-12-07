'use client'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useState, useEffect } from 'react'
import { api } from '@/lib/api'
import { getAuthStore } from '@/lib/store'
import { useParams } from 'next/navigation'
import { LogoUploader } from '@/components/LogoUploader'
import { useConfirmDialog } from '@/components/ConfirmDialog'

export default function SettingsPage() {
  const params = useParams(); const token = getAuthStore(params.slug as string)(s => s.token)!
  const queryClient = useQueryClient()
  const [form, setForm] = useState({ name: '', primaryColor: '#635BFF', secondaryColor: '#0A2540', address: '', phone: '', whatsapp: '', email: '', hours: '', instagram: '', facebook: '', tiktok: '', website: '', metaTitle: '', metaDescription: '', multicomanda: false, modifiers: false, requireCashAmount: false, tipReminder: false, cashSessions: false, weekStart: 1, mercadoPagoAccessToken: '', pointAccessToken: '', pointTerminalId: '' })

  // Store logo: the file is stored when picked; it is attached to the store when the page is saved.
  const [logo, setLogo] = useState<string | undefined>(undefined)
  const [logoDirty, setLogoDirty] = useState(false)
  const { ask, dialog: confirmDialog } = useConfirmDialog()

  const { data: info } = useQuery({ queryKey: ['settings'], queryFn: () => api('/api/admin/settings', { token }) })

  useEffect(() => {
    if (info) {
      const c = info.config ?? {}
      setLogo(c.branding?.logoUrl || undefined); setLogoDirty(false)
      setForm({
        name: info.name ?? '',
        primaryColor: c.branding?.primaryColor ?? '#635BFF',
        secondaryColor: c.branding?.secondaryColor ?? '#0A2540',
        address: c.contact?.address ?? '', phone: c.contact?.phone ?? '', whatsapp: c.contact?.whatsapp ?? '', email: c.contact?.email ?? '', hours: c.contact?.hours ?? '',
        instagram: c.social?.instagram ?? '', facebook: c.social?.facebook ?? '', tiktok: c.social?.tiktok ?? '', website: c.social?.website ?? '',
        metaTitle: c.meta?.title ?? '', metaDescription: c.meta?.description ?? '',
        multicomanda: c.modules?.multicomanda ?? false,
        modifiers: c.modules?.modifiers ?? false,
        requireCashAmount: c.modules?.requireCashAmount ?? false, tipReminder: c.modules?.tipReminder ?? false,
        cashSessions: c.modules?.cashSessions ?? false,
        weekStart: c.weekStart ?? 1,
        mercadoPagoAccessToken: c.payments?.mercadoPagoAccessToken ?? '',
        pointAccessToken: c.payments?.pointAccessToken ?? '',
        pointTerminalId: c.payments?.pointTerminalId ?? '',
      })
    }
  }, [info])

  const saveMutation = useMutation({
    mutationFn: () => api('/api/admin/settings', {
      method: 'PUT', token,
      body: JSON.stringify({
        name: form.name,
        config: {
          // logoUrl is sent only when the admin changed it here (null removes it); otherwise the server keeps the current one.
          branding: { primaryColor: form.primaryColor, secondaryColor: form.secondaryColor, ...(logoDirty ? { logoUrl: logo ?? null } : {}) },
          contact: { address: form.address, phone: form.phone, whatsapp: form.whatsapp, email: form.email, hours: form.hours },
          social: { instagram: form.instagram, facebook: form.facebook, tiktok: form.tiktok, website: form.website },
          meta: { title: form.metaTitle, description: form.metaDescription },
          weekStart: form.weekStart,
          modules: { ...info?.config?.modules, pos: true, inventory: true, analytics: true, multicomanda: form.multicomanda, modifiers: form.modifiers, requireCashAmount: form.requireCashAmount, tipReminder: form.tipReminder, cashSessions: form.cashSessions },
          payments: { mercadoPagoAccessToken: form.mercadoPagoAccessToken || undefined, pointAccessToken: form.pointAccessToken || undefined, pointTerminalId: form.pointTerminalId || undefined },
        },
      }),
    }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['settings'] }).then(() => queryClient.invalidateQueries({ queryKey: ['tenant-config'] })),
  })

  // Changing the logo changes the loyalty card of customers who use the store logo. Ask only when the
  // server says some program does (it knows; this page must not guess), and say what matters to the owner.
  const save = async () => {
    if (logoDirty) {
      let programs = 1 // if the server cannot answer, ask anyway (the safe side)
      try { programs = (await api<{ programs: number }>('/api/admin/branding/logo/impact', { token })).programs } catch { /* ask */ }
      if (programs > 0) {
        const ok = await ask(logo
          ? { title: 'Cambiar el logo de la tienda', message: 'Tus clientes verán el nuevo logo en la tarjeta de lealtad de su celular. No reciben ningún aviso y no tienen que hacer nada.', confirmLabel: 'Guardar', cancelLabel: 'Cancelar', danger: false }
          : { title: 'Quitar el logo de la tienda', message: 'La tarjeta de lealtad de tus clientes mostrará el dibujo de sellos en lugar del logo. No reciben ningún aviso.', confirmLabel: 'Quitar logo', cancelLabel: 'Cancelar', danger: true })
        if (!ok) return
      }
    }
    saveMutation.mutate()
  }

  return (
    <div>
      {confirmDialog}
      <div className="flex justify-between items-center mb-6">
        <h1 className="text-2xl font-bold text-[var(--color-text-dark)]">Configuración</h1>
        <button onClick={save} disabled={saveMutation.isPending} className="btn-primary">{saveMutation.isPending ? 'Guardando...' : 'Guardar cambios'}</button>
      </div>
      {saveMutation.isSuccess && <p className="text-green-600 text-sm mb-4">✓ Guardado</p>}

      <div className="space-y-6">
        <div className="card p-5">
          <h2 className="text-sm font-semibold text-[var(--color-text-dark)] mb-4">General</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div><label className="label">Nombre del negocio</label><input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} className="input" /></div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Color primario</label><input type="color" value={form.primaryColor} onChange={e => setForm(f => ({ ...f, primaryColor: e.target.value }))} className="input h-10" /></div>
              <div><label className="label">Color secundario</label><input type="color" value={form.secondaryColor} onChange={e => setForm(f => ({ ...f, secondaryColor: e.target.value }))} className="input h-10" /></div>
            </div>
            <div>
              <label className="label">Inicio de semana</label>
              <select value={form.weekStart} onChange={e => setForm(f => ({ ...f, weekStart: Number(e.target.value) }))} className="input">
                <option value={1}>Lunes</option>
                <option value={0}>Domingo</option>
              </select>
              <p className="text-xs text-[var(--color-text)] mt-1">Define desde qué día se calcula la semana en Analytics.</p>
            </div>
          </div>
        </div>

        <div className="card p-5">
          <h2 className="text-sm font-semibold text-[var(--color-text-dark)] mb-4">Logo de la tienda</h2>
          <LogoUploader
            value={logo} token={token} endpoint="/api/admin/branding/logo" trimEndpoint="/api/admin/branding/logo/trim"
            previewColor={form.primaryColor} unsaved={logoDirty}
            onChange={(url) => { setLogo(url); setLogoDirty(true) }}
            help="Aparece en tu tienda en línea, en la pestaña del navegador y en la tarjeta de lealtad que tus clientes guardan en su celular. Usa una imagen grande y nítida; si tiene fondo transparente, se ve mejor."
          />
        </div>

        <div className="card p-5">
          <h2 className="text-sm font-semibold text-[var(--color-text-dark)] mb-4">Contacto</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div><label className="label">Dirección</label><input value={form.address} onChange={e => setForm(f => ({ ...f, address: e.target.value }))} className="input" /></div>
            <div><label className="label">Teléfono</label><input value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} className="input" /></div>
            <div><label className="label">WhatsApp</label><input value={form.whatsapp} onChange={e => setForm(f => ({ ...f, whatsapp: e.target.value }))} className="input" placeholder="Déjalo vacío si es el mismo que teléfono" /></div>
            <div><label className="label">Email</label><input value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} className="input" /></div>
            <div className="md:col-span-2"><label className="label">Horarios</label><input value={form.hours} onChange={e => setForm(f => ({ ...f, hours: e.target.value }))} className="input" /></div>
          </div>
        </div>

        <div className="card p-5">
          <h2 className="text-sm font-semibold text-[var(--color-text-dark)] mb-4">Redes sociales</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div><label className="label">Instagram</label><input value={form.instagram} onChange={e => setForm(f => ({ ...f, instagram: e.target.value }))} className="input" placeholder="@usuario" /></div>
            <div><label className="label">Facebook</label><input value={form.facebook} onChange={e => setForm(f => ({ ...f, facebook: e.target.value }))} className="input" placeholder="@tupagina o URL completa" /></div>
            <div><label className="label">TikTok</label><input value={form.tiktok} onChange={e => setForm(f => ({ ...f, tiktok: e.target.value }))} className="input" /></div>
            <div><label className="label">Sitio web</label><input value={form.website} onChange={e => setForm(f => ({ ...f, website: e.target.value }))} className="input" /></div>
          </div>
        </div>

        <div className="card p-5">
          <h2 className="text-sm font-semibold text-[var(--color-text-dark)] mb-4">SEO</h2>
          <div className="grid grid-cols-1 gap-4">
            <div><label className="label">Título</label><input value={form.metaTitle} onChange={e => setForm(f => ({ ...f, metaTitle: e.target.value }))} className="input" /></div>
            <div><label className="label">Descripción</label><input value={form.metaDescription} onChange={e => setForm(f => ({ ...f, metaDescription: e.target.value }))} className="input" /></div>
          </div>
        </div>

        <div className="card p-5">
          <h2 className="text-sm font-semibold text-[var(--color-text-dark)] mb-4">Módulos</h2>
          <div className="space-y-3">
            <label className="flex items-center justify-between cursor-pointer">
              <div>
                <p className="text-sm font-medium text-[var(--color-text-dark)]">Multicomanda</p>
                <p className="text-xs text-[var(--color-text)]">Permite manejar múltiples cuentas/mesas simultáneas en el POS</p>
              </div>
              <input type="checkbox" checked={form.multicomanda} onChange={e => setForm(f => ({ ...f, multicomanda: e.target.checked }))} className="w-5 h-5 rounded border-[var(--color-border)] text-[var(--color-primary)]" />
            </label>
            <label className="flex items-center justify-between cursor-pointer">
              <div>
                <p className="text-sm font-medium text-[var(--color-text-dark)]">Modificadores / Extras</p>
                <p className="text-xs text-[var(--color-text)]">Permite agregar extras o toppings a los productos en el POS</p>
              </div>
              <input type="checkbox" checked={form.modifiers} onChange={e => setForm(f => ({ ...f, modifiers: e.target.checked }))} className="w-5 h-5 rounded border-[var(--color-border)] text-[var(--color-primary)]" />
            </label>
            <label className="flex items-center justify-between cursor-pointer">
              <div>
                <p className="text-sm font-medium text-[var(--color-text-dark)]">Monto obligatorio en efectivo</p>
                <p className="text-xs text-[var(--color-text)]">Exige ingresar con cuánto paga el cliente antes de cobrar en efectivo</p>
              </div>
              <input type="checkbox" checked={form.requireCashAmount} onChange={e => setForm(f => ({ ...f, requireCashAmount: e.target.checked }))} className="w-5 h-5 rounded border-[var(--color-border)] text-[var(--color-primary)]" />
            </label>
            <label className="flex items-center justify-between cursor-pointer">
              <div>
                <p className="text-sm font-medium text-[var(--color-text-dark)]">Recordatorio de propina</p>
                <p className="text-xs text-[var(--color-text)]">Pregunta al cajero si desea agregar propina antes de cobrar</p>
              </div>
              <input type="checkbox" checked={form.tipReminder} onChange={e => setForm(f => ({ ...f, tipReminder: e.target.checked }))} className="w-5 h-5 rounded border-[var(--color-border)] text-[var(--color-primary)]" />
            </label>
            <label className="flex items-center justify-between cursor-pointer">
              <div>
                <p className="text-sm font-medium text-[var(--color-text-dark)]">Apertura y cierre de caja</p>
                <p className="text-xs text-[var(--color-text)]">Exige abrir la caja (con fondo inicial) antes de vender en efectivo y cerrarla contando el efectivo al final del día</p>
              </div>
              <input type="checkbox" checked={form.cashSessions} onChange={e => setForm(f => ({ ...f, cashSessions: e.target.checked }))} className="w-5 h-5 rounded border-[var(--color-border)] text-[var(--color-primary)]" />
            </label>
          </div>
        </div>

        <div className="card p-5">
          <h2 className="text-sm font-semibold text-[var(--color-text-dark)] mb-4">Pagos en línea</h2>
          <div className="space-y-3">
            <div>
              <label className="label">Mercado Pago — Access Token</label>
              <input type="password" value={form.mercadoPagoAccessToken} onChange={e => setForm(f => ({ ...f, mercadoPagoAccessToken: e.target.value }))} className="input" placeholder="TEST-xxxx o APP_USR-xxxx" />
              <p className="text-xs text-[var(--color-text)] mt-1">Obténlo en <a href="https://www.mercadopago.com.mx/developers/panel/app" target="_blank" className="text-[var(--color-primary)] hover:underline">mercadopago.com.mx → Desarrolladores → Credenciales</a>. Usa el de prueba (TEST-) para sandbox o el de producción (APP_USR-) para cobros reales.</p>
            </div>
            <div>
              <label className="label">Terminal Point — Access Token</label>
              <input type="password" value={form.pointAccessToken} onChange={e => setForm(f => ({ ...f, pointAccessToken: e.target.value }))} className="input" placeholder="APP_USR-xxxx (credenciales de Point)" />
              <p className="text-xs text-[var(--color-text)] mt-1">Access Token de la aplicación de Point (puede ser diferente al de pagos online).</p>
            </div>
            <div>
              <label className="label">Terminal Point — ID del dispositivo</label>
              <input value={form.pointTerminalId} onChange={e => setForm(f => ({ ...f, pointTerminalId: e.target.value }))} className="input" placeholder="NEWLAND_N950__N950NCB801293324" />
              <p className="text-xs text-[var(--color-text)] mt-1">ID de tu terminal Point (se encuentra en la etiqueta trasera del dispositivo). Necesario para cobrar con terminal desde el POS.</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
