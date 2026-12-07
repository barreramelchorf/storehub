'use client'
/**
 * Coupon card in the loyalty scanner (.kiro/specs/loyalty-card-types.md, part 3). The cashier sees what the coupon gives
 * and its state, and uses it with one confirmed tap. Using it needs the code read from the QR (never a phone lookup).
 * One `requestId` per attempt (kept on a retry) so a double tap never uses the coupon twice.
 */
import { useState } from 'react'
import { api } from '@/lib/api'
import { useConfirmDialog } from '@/components/ConfirmDialog'
import { COUPON_STATE_LABELS, couponState, formatShortDate, type CouponState } from '@storehub/schemas'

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
      <div className="text-3xl mb-2" aria-hidden="true">🎟</div>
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
          {busy ? 'Usando…' : '🎟 Usar cupón'}
        </button>
      )}
      {error && <p className="mt-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2" role="alert">{error}</p>}
      {dialog}
    </div>
  )
}
