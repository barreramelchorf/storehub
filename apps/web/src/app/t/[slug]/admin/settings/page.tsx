'use client'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useState, useEffect } from 'react'
import { api } from '@/lib/api'
import { getAuthStore } from '@/lib/store'
import { useParams } from 'next/navigation'
import { LogoUploader } from '@/components/LogoUploader'
import { PageHeader } from '@/components/admin/PageHeader'
import { Switch } from '@/components/admin/Switch'
import { StickySaveBar } from '@/components/admin/StickySaveBar'
import { useUnsavedChangesGuard } from '@/components/admin/useUnsavedChangesGuard'
import { storeProductsOf, DEFAULT_CASHIER_DISCOUNT_MAX_PERCENT } from '@storehub/schemas'

type SettingsForm = { name: string; primaryColor: string; secondaryColor: string; address: string; phone: string; whatsapp: string; email: string; hours: string; instagram: string; facebook: string; tiktok: string; website: string; metaTitle: string; metaDescription: string; multicomanda: boolean; modifiers: boolean; requireCashAmount: boolean; tipReminder: boolean; cashSessions: boolean; weekStart: number; cashierDiscountMaxPercent: string; mercadoPagoAccessToken: string; pointAccessToken: string; pointTerminalId: string; clearMercadoPago: boolean; clearPoint: boolean }

/** The form as the saved store has it: the page loads it, and compares against it to know if there are unsaved changes. */
function formFromInfo(info: any): SettingsForm {
  const c = info.config ?? {}
  return {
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
    // A store that never set it has no limit (100).
    cashierDiscountMaxPercent: String(c.cashierDiscountMaxPercent ?? DEFAULT_CASHIER_DISCOUNT_MAX_PERCENT),
    // The server never sends the tokens: these stay empty unless the admin types a new one.
    mercadoPagoAccessToken: '', pointAccessToken: '', clearMercadoPago: false, clearPoint: false,
    pointTerminalId: c.payments?.pointTerminalId ?? '',
  }
}

function tokenPlaceholder(saved: boolean, hint: string | null | undefined, example: string) {
  return saved ? `Guardado${hint ? ` (termina en ${hint})` : ''}. Escribe uno nuevo para cambiarlo` : example
}

/** What the admin needs to know about a token that is saved: it is there, and how to remove it. */
function TokenSavedNote({ saved, cleared, typing, onClear, onUndo }: { saved: boolean; cleared: boolean; typing: boolean; onClear: () => void; onUndo: () => void }) {
  if (!saved) return null
  if (cleared) return <p className="text-xs text-amber-700 mt-1">Se quitará al guardar. <button type="button" onClick={onUndo} className="underline">Deshacer</button></p>
  return <p className="text-xs text-green-700 mt-1">Token guardado ✓ {!typing && <button type="button" onClick={onClear} className="underline text-[var(--color-text)] ml-1">Quitar</button>}</p>
}

export default function SettingsPage() {
  const params = useParams(); const token = getAuthStore(params.slug as string)(s => s.token)!
  const queryClient = useQueryClient()
  const [form, setForm] = useState<SettingsForm>({ name: '', primaryColor: '#635BFF', secondaryColor: '#0A2540', address: '', phone: '', whatsapp: '', email: '', hours: '', instagram: '', facebook: '', tiktok: '', website: '', metaTitle: '', metaDescription: '', multicomanda: false, modifiers: false, requireCashAmount: false, tipReminder: false, cashSessions: false, weekStart: 1, cashierDiscountMaxPercent: String(DEFAULT_CASHIER_DISCOUNT_MAX_PERCENT), mercadoPagoAccessToken: '', pointAccessToken: '', pointTerminalId: '', clearMercadoPago: false, clearPoint: false })
  // JSON of the saved form (set together with `form`, so there is no flash of "unsaved" while loading).
  const [baseline, setBaseline] = useState<string | null>(null)

  // Store logo: the file is stored when picked; it is attached to the store when the page is saved.
  const [logo, setLogo] = useState<string | undefined>(undefined)
  const [logoDirty, setLogoDirty] = useState(false)

  const { data: info } = useQuery({ queryKey: ['settings'], queryFn: () => api('/api/admin/settings', { token }) })

  // Loyalty-only stores (modules.pos === false) do not see the POS settings: sales modules, week start (Analytics) and online payments.
  const posOn = storeProductsOf(info?.config).pos
  const savedPayments = info?.config?.payments ?? {}

  useEffect(() => {
    if (info) {
      const f = formFromInfo(info)
      setLogo(info.config?.branding?.logoUrl || undefined); setLogoDirty(false)
      setForm(f); setBaseline(JSON.stringify(f))
    }
  }, [info])
  const dirty = baseline !== null && (JSON.stringify(form) !== baseline || logoDirty)
  const unsavedGuard = useUnsavedChangesGuard(dirty)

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
          // An empty box is sent as null so the server refuses it (it must never turn into 0 %).
          cashierDiscountMaxPercent: form.cashierDiscountMaxPercent.trim() === '' ? null : Number(form.cashierDiscountMaxPercent),
          modules: { multicomanda: form.multicomanda, modifiers: form.modifiers, requireCashAmount: form.requireCashAmount, tipReminder: form.tipReminder, cashSessions: form.cashSessions },
          // A token that is not sent stays as saved; null removes it.
          payments: {
            mercadoPagoAccessToken: form.mercadoPagoAccessToken.trim() || (form.clearMercadoPago ? null : undefined),
            pointAccessToken: form.pointAccessToken.trim() || (form.clearPoint ? null : undefined),
            pointTerminalId: form.pointTerminalId,
          },
        },
      }),
    }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['settings'] }).then(() => queryClient.invalidateQueries({ queryKey: ['tenant-config'] })),
  })

  // The logo is applied with "Guardar cambios", like every other field: no extra question (it only added noise).
  const save = () => saveMutation.mutate()

  return (
    <div className="pb-28 md:pb-0">
      {/* On a phone the save button is the fixed bar at the bottom (StickySaveBar); on a computer it stays up here. */}
      <PageHeader title="Configuración" actions={<button onClick={save} disabled={saveMutation.isPending} className="btn-primary hidden md:block">{saveMutation.isPending ? 'Guardando...' : 'Guardar cambios'}</button>} />
      {saveMutation.isSuccess && !dirty && <p className="text-green-600 text-sm mb-4 hidden md:block">✓ Guardado</p>}
      {dirty && <p className="text-amber-700 text-sm mb-4 hidden md:block">● Hay cambios sin guardar</p>}
      {/* The server refuses what is not valid (L10) with a plain message: show it, or the save looks like it did nothing. */}
      {saveMutation.isError && <p role="alert" className="text-red-600 text-sm mb-4" data-testid="settings-error">{(saveMutation.error as Error)?.message || 'No se pudo guardar. Intenta de nuevo.'}</p>}

      <div className="space-y-6">
        <div className="card p-5">
          <h2 className="text-sm font-semibold text-[var(--color-text-dark)] mb-4">General</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div><label className="label">Nombre del negocio</label><input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} className="input" /></div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Color primario</label><input type="color" value={form.primaryColor} onChange={e => setForm(f => ({ ...f, primaryColor: e.target.value }))} className="input h-10" /></div>
              <div><label className="label">Color secundario</label><input type="color" value={form.secondaryColor} onChange={e => setForm(f => ({ ...f, secondaryColor: e.target.value }))} className="input h-10" /></div>
            </div>
            {posOn && (
            <div>
              <label className="label">Inicio de semana</label>
              <select value={form.weekStart} onChange={e => setForm(f => ({ ...f, weekStart: Number(e.target.value) }))} className="input">
                <option value={1}>Lunes</option>
                <option value={0}>Domingo</option>
              </select>
              <p className="text-xs text-[var(--color-text)] mt-1">Define desde qué día se calcula la semana en Analytics.</p>
            </div>
            )}
            {posOn && (
            <div>
              <label className="label" htmlFor="cashier-discount-max">Descuento máximo que puede dar un cajero (%)</label>
              <input id="cashier-discount-max" data-testid="cashier-discount-max" type="number" inputMode="numeric" min={0} max={100} step={1}
                value={form.cashierDiscountMaxPercent} onChange={e => setForm(f => ({ ...f, cashierDiscountMaxPercent: e.target.value }))} className="input" />
              <p className="text-xs text-[var(--color-text)] mt-1">De 0 a 100. Administradores y gerentes no tienen límite.</p>
            </div>
            )}
          </div>
        </div>

        <div className="card p-5">
          <h2 className="text-sm font-semibold text-[var(--color-text-dark)] mb-4">Logo de la tienda</h2>
          <LogoUploader
            value={logo} token={token} endpoint="/api/admin/branding/logo" trimEndpoint="/api/admin/branding/logo/trim"
            previewColor={form.primaryColor} unsaved={logoDirty}
            onChange={(url) => { setLogo(url); setLogoDirty(true) }}
            help={`${posOn ? 'Aparece en tu tienda en línea, en la pestaña del navegador y en la tarjeta de lealtad' : 'Aparece en la página de registro, en la pestaña del navegador y en la tarjeta de lealtad'} que tus clientes guardan en su celular. Usa una imagen grande y nítida; si tiene fondo transparente, se ve mejor.`}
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

        {posOn && (<>
        <div className="card p-5">
          <h2 className="text-sm font-semibold text-[var(--color-text-dark)] mb-2">Módulos</h2>
          <div className="divide-y divide-[var(--color-border)]">
            <Switch checked={form.multicomanda} onChange={v => setForm(f => ({ ...f, multicomanda: v }))} label="Multicomanda" hint="Permite manejar múltiples cuentas/mesas simultáneas en el POS" />
            <Switch checked={form.modifiers} onChange={v => setForm(f => ({ ...f, modifiers: v }))} label="Modificadores / Extras" hint="Permite agregar extras o toppings a los productos en el POS" />
            <Switch checked={form.requireCashAmount} onChange={v => setForm(f => ({ ...f, requireCashAmount: v }))} label="Monto obligatorio en efectivo" hint="Exige ingresar con cuánto paga el cliente antes de cobrar en efectivo" />
            <Switch checked={form.tipReminder} onChange={v => setForm(f => ({ ...f, tipReminder: v }))} label="Recordatorio de propina" hint="Pregunta al cajero si desea agregar propina antes de cobrar" />
            <Switch checked={form.cashSessions} onChange={v => setForm(f => ({ ...f, cashSessions: v }))} label="Apertura y cierre de caja" hint="Exige abrir la caja (con fondo inicial) antes de vender en efectivo y cerrarla contando el efectivo al final del día" />
          </div>
        </div>

        <div className="card p-5">
          <h2 className="text-sm font-semibold text-[var(--color-text-dark)] mb-4">Pagos en línea</h2>
          <div className="space-y-3">
            <div>
              <label className="label">Mercado Pago — Access Token</label>
              <input type="password" autoComplete="off" value={form.mercadoPagoAccessToken} onChange={e => setForm(f => ({ ...f, mercadoPagoAccessToken: e.target.value, clearMercadoPago: false }))} className="input" placeholder={tokenPlaceholder(savedPayments.hasMercadoPagoAccessToken && !form.clearMercadoPago, savedPayments.mercadoPagoAccessTokenHint, 'TEST-xxxx o APP_USR-xxxx')} data-testid="mp-token" />
              <TokenSavedNote saved={!!savedPayments.hasMercadoPagoAccessToken} cleared={form.clearMercadoPago} typing={!!form.mercadoPagoAccessToken} onClear={() => setForm(f => ({ ...f, mercadoPagoAccessToken: '', clearMercadoPago: true }))} onUndo={() => setForm(f => ({ ...f, clearMercadoPago: false }))} />
              <p className="text-xs text-[var(--color-text)] mt-1">Obténlo en <a href="https://www.mercadopago.com.mx/developers/panel/app" target="_blank" className="text-[var(--color-primary)] hover:underline">mercadopago.com.mx → Desarrolladores → Credenciales</a>. Usa el de prueba (TEST-) para sandbox o el de producción (APP_USR-) para cobros reales.</p>
            </div>
            <div>
              <label className="label">Terminal Point — Access Token</label>
              <input type="password" autoComplete="off" value={form.pointAccessToken} onChange={e => setForm(f => ({ ...f, pointAccessToken: e.target.value, clearPoint: false }))} className="input" placeholder={tokenPlaceholder(savedPayments.hasPointAccessToken && !form.clearPoint, savedPayments.pointAccessTokenHint, 'APP_USR-xxxx (credenciales de Point)')} data-testid="point-token" />
              <TokenSavedNote saved={!!savedPayments.hasPointAccessToken} cleared={form.clearPoint} typing={!!form.pointAccessToken} onClear={() => setForm(f => ({ ...f, pointAccessToken: '', clearPoint: true }))} onUndo={() => setForm(f => ({ ...f, clearPoint: false }))} />
              <p className="text-xs text-[var(--color-text)] mt-1">Access Token de la aplicación de Point (puede ser diferente al de pagos online).</p>
            </div>
            <div>
              <label className="label">Terminal Point — ID del dispositivo</label>
              <input value={form.pointTerminalId} onChange={e => setForm(f => ({ ...f, pointTerminalId: e.target.value }))} className="input" placeholder="NEWLAND_N950__N950NCB801293324" />
              <p className="text-xs text-[var(--color-text)] mt-1">ID de tu terminal Point (se encuentra en la etiqueta trasera del dispositivo). Necesario para cobrar con terminal desde el POS.</p>
            </div>
          </div>
        </div>
        </>)}
      </div>
      <StickySaveBar dirty={dirty} saving={saveMutation.isPending} saved={saveMutation.isSuccess} onSave={save} />
      {unsavedGuard}
    </div>
  )
}
