'use client'
/**
 * Coupon (part 3) and discount (part 4) cards in the loyalty scanner (.kiro/specs/loyalty-card-types.md). The cashier sees what the coupon gives
 * and its state, and uses it with one confirmed tap. Using it needs the code read from the QR (never a phone lookup).
 * One `requestId` per attempt (kept on a retry) so a double tap never uses the coupon twice.
 */
import { useState } from 'react'
import { api } from '@/lib/api'
import { useConfirmDialog } from '@/components/ConfirmDialog'
import { Overlay, inputClass, primaryBtn, secondaryBtn } from './MoneyCardUi'
import { COUPON_STATE_LABELS, couponState, formatShortDate, discountText, discountSavings, formatMoney, formatPercentBp, parseMoneyToCents, type CouponState } from '@storehub/schemas'

const TZ = process.env.NEXT_PUBLIC_TIMEZONE ?? 'America/Mexico_City'

const STATE_STYLE: Record<CouponState, string> = {
  available: 'bg-green-50 text-green-700',
  used: 'bg-gray-100 text-gray-600',
  expired: 'bg-amber-50 text-amber-700',
}

export function CouponScanPanel({ token, result, scannedCode, onUpdated }: {
  token: string
  result: {
    card: { customerName: string; status: string; usesLeft: number | null; expiresAt: string | null }
    canSpend: boolean; programName?: string; config?: { description: string; uses: number }
  }
  scannedCode: string | null
  onUpdated: (card: any) => void
}) {
  const [requestId, setRequestId] = useState(() => crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [justUsed, setJustUsed] = useState(false)
  const { ask, dialog } = useConfirmDialog()
  const description = result.config?.description ?? 'Cupón'
  const total = result.config?.uses ?? 1
  const usesLeft = result.card.usesLeft ?? 0
  const state = couponState({ usesLeft, expiresAt: result.card.expiresAt })
  const active = result.card.status === 'active'
  const canUse = active && state === 'available' && result.canSpend && !!scannedCode

  async function use() {
    setError('')
    const ok = await ask({
      title: 'Usar cupón',
      message: `¿Entregar «${description}» a ${result.card.customerName}?${total > 1 ? ` Le quedarán ${usesLeft - 1} de ${total} usos.` : ' Es de un solo uso.'}`,
      confirmLabel: 'Usar cupón',
    })
    if (!ok) return
    setBusy(true)
    try {
      const res = await api('/api/admin/loyalty/operate', { method: 'POST', token, body: JSON.stringify({ code: scannedCode, requestId, op: 'coupon' }) })
      onUpdated(res.card)
      setJustUsed(true)
      setRequestId(crypto.randomUUID())
    } catch (e: any) {
      setError(e?.message ?? 'No se pudo usar el cupón')
      if (e?.status && e.status < 500) setRequestId(crypto.randomUUID())
    } finally { setBusy(false) }
  }

  return (
    <div className="bg-white rounded-xl border border-gray-100 p-5 text-center">
      <div className="text-3xl mb-2" aria-hidden="true">🎟️</div>
      <h3 className="font-bold text-gray-800">{result.card.customerName}</h3>
      <p className="text-xs text-gray-400">{result.programName ?? 'Cupón'}</p>
      <p className="text-2xl font-bold text-gray-900 mt-3" data-testid="coupon-description">{description}</p>
      <p className="mt-2">
        <span className={`inline-block text-xs rounded-full px-2.5 py-1 font-medium ${STATE_STYLE[state]}`} data-testid="coupon-state">{COUPON_STATE_LABELS[state]}</span>
      </p>
      <p className="text-sm text-gray-500 mt-2">
        {total > 1 && <>Usos: {usesLeft} de {total}</>}
        {total > 1 && result.card.expiresAt && ' · '}
        {result.card.expiresAt && <>Vence el {formatShortDate(result.card.expiresAt, TZ)}</>}
      </p>
      {justUsed && <p className="mt-3 bg-green-50 text-green-800 rounded-lg px-3 py-2 text-sm font-medium" role="status">✅ Cupón usado: entrega «{description}».</p>}
      {!active && <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm">Esta tarjeta no está activa; no se puede usar el cupón.</p>}
      {active && state === 'used' && !justUsed && <p className="mt-3 bg-gray-50 text-gray-700 rounded-lg px-3 py-2 text-sm">Este cupón ya se usó.</p>}
      {active && state === 'expired' && <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm">Este cupón venció; ya no se puede usar.</p>}
      {active && state === 'available' && !canUse && (
        <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm">Para usar el cupón, escanea el QR de su tarjeta. Con el número de celular solo se puede consultar.</p>
      )}
      {canUse && (
        <button type="button" onClick={use} disabled={busy} className="mt-4 w-full min-h-[44px] bg-green-600 text-white rounded-xl font-medium hover:bg-green-700 disabled:opacity-50">
          {busy ? 'Usando…' : '🎟️ Usar cupón'}
        </button>
      )}
      {error && <p className="mt-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2" role="alert">{error}</p>}
      {dialog}
    </div>
  )
}

// ─── Discount card in the scanner ────────────────────────────────────────────

/**
 * The cashier sees the discount (big) and whether it is still valid, applies it at the till and registers the use
 * (optionally with the purchase total, to record what the customer saved). Registering needs the code read from the QR.
 */
export function DiscountScanPanel({ token, result, scannedCode, onUpdated }: {
  token: string
  result: {
    card: { customerName: string; status: string; expiresAt: string | null }
    canSpend: boolean; programName?: string; discountExpired?: boolean
    config?: { percentBp: number; conditions: string }
    recent?: { createdAt: string; type: string } | null
  }
  scannedCode: string | null
  onUpdated: (card: any) => void
}) {
  const [amount, setAmount] = useState('')
  const [requestId, setRequestId] = useState(() => crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState<{ savings: number | null } | null>(null)
  const [mountedAt] = useState(() => Date.now())
  const { ask, dialog } = useConfirmDialog()
  const cfg = result.config ?? { percentBp: 1000, conditions: '' }
  const text = discountText(cfg)
  const expired = !!result.discountExpired
  const active = result.card.status === 'active'
  const canUse = active && !expired && result.canSpend && !!scannedCode
  const cents = amount.trim() === '' ? null : parseMoneyToCents(amount)
  const savings = cents ? discountSavings(cents, cfg.percentBp) : null
  const recentMin = result.recent && !done ? Math.max(0, Math.round((mountedAt - new Date(result.recent.createdAt).getTime()) / 60000)) : null

  async function register() {
    setError('')
    if (amount.trim() !== '' && (cents === null || cents <= 0)) { setError('Escribe un monto válido (hasta 2 decimales) o déjalo vacío'); return }
    const lines = [
      cents ? `Compra de ${formatMoney(cents)}: aplica ${formatMoney(savings ?? 0)} de descuento y cobra ${formatMoney(cents - (savings ?? 0))}.` : `Aplica ${text} en la cuenta.`,
      ...(recentMin !== null ? [`Atención: hace ${recentMin} min ya se registró un uso de esta tarjeta.`] : []),
    ]
    if (!(await ask({ title: 'Registrar uso del descuento', message: lines.join(' '), confirmLabel: 'Registrar' }))) return
    setBusy(true)
    try {
      const res = await api('/api/admin/loyalty/operate', { method: 'POST', token, body: JSON.stringify({ code: scannedCode, requestId, op: 'discount', ...(cents ? { amount: cents / 100 } : {}) }) })
      setDone({ savings: res.operation.savingsCents })
      onUpdated(res.card)
      setAmount('')
      setRequestId(crypto.randomUUID())
    } catch (e: any) {
      setError(e?.message ?? 'No se pudo registrar el uso')
      if (e?.status && e.status < 500) setRequestId(crypto.randomUUID())
    } finally { setBusy(false) }
  }

  return (
    <div className="bg-white rounded-xl border border-gray-100 p-5 text-center">
      <div className="text-3xl mb-2" aria-hidden="true">🏷️</div>
      <h3 className="font-bold text-gray-800">{result.card.customerName}</h3>
      <p className="text-xs text-gray-400">{result.programName ?? 'Descuento'}</p>
      <p className={`text-4xl font-bold mt-3 ${expired ? 'text-gray-400 line-through' : 'text-gray-900'}`} data-testid="discount-percent">{formatPercentBp(cfg.percentBp)}</p>
      <p className="text-sm text-gray-600 mt-1">de descuento{cfg.conditions ? ` ${cfg.conditions}` : ''}</p>
      {result.card.expiresAt && <p className="text-sm text-gray-500 mt-1">{expired ? 'Venció' : 'Vence'} el {formatShortDate(result.card.expiresAt, TZ)}</p>}
      {expired && <p className="mt-3 bg-red-50 text-red-700 rounded-lg px-3 py-2 text-sm font-medium" role="alert" data-testid="discount-expired">Este descuento ya venció. No lo apliques.</p>}
      {!active && <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm">Esta tarjeta no está activa; no apliques el descuento.</p>}
      {recentMin !== null && <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm" role="status">Hace {recentMin} min ya se registró un uso de esta tarjeta.</p>}
      {done && (
        <p className="mt-3 bg-green-50 text-green-800 rounded-lg px-3 py-2 text-sm font-medium" role="status">
          ✅ Uso registrado{done.savings ? `. Ahorro del cliente: ${formatMoney(done.savings)}` : ''}.
        </p>
      )}
      {active && !expired && !canUse && (
        <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm">Para registrar el uso, escanea el QR de su tarjeta. Con el número de celular solo se puede consultar.</p>
      )}
      {canUse && (
        <div className="mt-4 text-left space-y-3">
          <label className="block">
            <span className="block text-sm font-medium text-gray-700 mb-1">Total de la compra (opcional)</span>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" aria-hidden="true">$</span>
              <input type="text" inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => { setAmount(e.target.value); setError('') }} placeholder="0.00"
                aria-label="Total de la compra" className="w-full border border-gray-300 rounded-lg pl-7 pr-3 min-h-[44px] text-base focus:outline-none focus:ring-2 focus:ring-gray-400" />
            </div>
            <span className="block text-xs text-gray-400 mt-1">Con el total se guarda cuánto ahorró el cliente.</span>
          </label>
          {cents !== null && cents > 0 && (
            <p className="text-sm text-gray-700 bg-gray-50 rounded-lg px-3 py-2" data-testid="discount-preview">
              Descuento <strong>{formatMoney(savings ?? 0)}</strong> · Cobrar <strong>{formatMoney(cents - (savings ?? 0))}</strong>
            </p>
          )}
          <button type="button" onClick={register} disabled={busy} className="w-full min-h-[44px] bg-green-600 text-white rounded-xl font-medium hover:bg-green-700 disabled:opacity-50">
            {busy ? 'Registrando…' : 'Registrar uso'}
          </button>
          {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2" role="alert">{error}</p>}
          <p className="text-xs text-gray-400">El descuento se aplica en la cuenta como siempre; aquí solo queda registrado.</p>
        </div>
      )}
      {dialog}
    </div>
  )
}

// ─── Hand out a discount card from the panel ─────────────────────────────────

export function IssueDiscountCardModal({ token, programs, onClose, onIssued }: {
  token: string
  programs: Array<{ id: string; name: string }>
  onClose: () => void
  onIssued: (card: { id: string; customerName: string }) => void
}) {
  const [programId, setProgramId] = useState(programs[0]?.id ?? '')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [requestId, setRequestId] = useState(() => crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function issue() {
    setError('')
    if (!name.trim()) { setError('Escribe el nombre del cliente'); return }
    setBusy(true)
    try {
      const res = await api('/api/admin/loyalty/discount-cards', {
        method: 'POST', token,
        body: JSON.stringify({ programId, requestId, customerName: name.trim(), customerEmail: email.trim() || undefined, customerPhone: phone.trim() || undefined }),
      })
      onIssued(res.card)
    } catch (e: any) {
      setError(e?.message ?? 'No se pudo crear la tarjeta')
      if (e?.status && e.status < 500) setRequestId(crypto.randomUUID())
    } finally { setBusy(false) }
  }

  return (
    <Overlay label="Entregar tarjeta de descuento" onClose={onClose}>
      <h3 className="text-lg font-bold text-gray-900">Entregar tarjeta de descuento</h3>
      <div className="mt-4 space-y-3">
        {programs.length > 1 && (
          <label className="block">
            <span className="block text-sm font-medium text-gray-700 mb-1">Programa</span>
            <select value={programId} onChange={(e) => setProgramId(e.target.value)} className={inputClass}>
              {programs.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
        )}
        <label className="block">
          <span className="block text-sm font-medium text-gray-700 mb-1">Nombre</span>
          <input type="text" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} placeholder="Nombre del cliente" autoFocus className={inputClass} />
        </label>
        <div className="grid sm:grid-cols-2 gap-3">
          <label className="block">
            <span className="block text-sm font-medium text-gray-700 mb-1">Correo (opcional)</span>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} className={inputClass} />
          </label>
          <label className="block">
            <span className="block text-sm font-medium text-gray-700 mb-1">Celular (opcional)</span>
            <input type="tel" inputMode="numeric" value={phone} maxLength={16} onChange={(e) => setPhone(e.target.value)} className={inputClass} />
          </label>
        </div>
        <p className="text-xs text-gray-400">Sin correo no se puede recuperar la tarjeta si se pierde: tendrías que volver a entregarla desde aquí.</p>
        {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2" role="alert">{error}</p>}
        <div className="flex gap-2 pt-1">
          <button type="button" onClick={issue} disabled={busy || !programId} className={`${primaryBtn} flex-1`}>{busy ? 'Creando…' : 'Crear tarjeta'}</button>
          <button type="button" onClick={onClose} disabled={busy} className={`${secondaryBtn} flex-1`}>Cancelar</button>
        </div>
      </div>
    </Overlay>
  )
}
