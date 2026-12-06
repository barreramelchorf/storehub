'use client'
/**
 * Add a loyalty card to the cart / comanda (.kiro/specs/loyalty-pos.md). The QR scanner is always the main path;
 * the phone lookup is a secondary link for a customer without their phone (it can add the stamp, never redeem).
 * The server returns a signed scan receipt; the card itself is not touched until the sale is saved.
 */
import { useRef, useState } from 'react'
import { api } from '@/lib/api'
import { normalizeMxPhone } from '@storehub/schemas'
import { QrScanner } from '../loyalty/QrScanner'

export interface PosCard {
  token: string
  cardId: string
  customerName: string
  points: number
  via: 'qr' | 'phone'
  scannedAt: string
  stampedToday: boolean
  rewardAvailable: number
  /** Read from the card's QR: can redeem its prize in this sale. */
  canRedeem: boolean
  rewardDescription: string | null
  /** Cart line (lineKey) whose unit goes free as this card's prize; no stamp for the card then. */
  rewardLineKey?: string
}

export function PosLoyaltyModal({ token, existing, stampingCards, units, onAdd, onClose }: {
  token: string
  existing: PosCard[]
  /** Cards that will get a stamp (not redeeming) and paid units: each such card needs one (warning only). */
  stampingCards: number
  units: number
  onAdd: (card: PosCard) => void
  onClose: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [byPhone, setByPhone] = useState(false)
  const [phone, setPhone] = useState('')
  const [matches, setMatches] = useState<any[] | null>(null)
  // The scanner reports the same code again every few seconds while it stays in front of the camera: a code that
  // already failed (repeated card, voided…) is not sent again until another code is read.
  const failedCode = useRef<string | null>(null)

  async function add(body: Record<string, unknown>) {
    if (busy) return
    setBusy(true); setError(null)
    try {
      const res = await api('/api/admin/pos/loyalty/scan', { method: 'POST', token, body: JSON.stringify(body) })
      if (existing.some((c) => c.cardId === res.card.id)) {
        if (typeof body.code === 'string') failedCode.current = body.code
        setError(`La tarjeta de ${res.card.customerName} ya está en esta venta.`); return
      }
      onAdd({
        token: res.token, cardId: res.card.id, customerName: res.card.customerName, points: res.card.points,
        via: res.via, scannedAt: res.scannedAt, stampedToday: res.stampedToday, rewardAvailable: res.reward?.available ?? 0,
        canRedeem: res.canRedeem === true, rewardDescription: res.reward?.description ?? null,
      })
    } catch (err: any) {
      if (typeof body.code === 'string') failedCode.current = body.code
      setError(err.message ?? 'No se pudo leer la tarjeta')
    } finally {
      setBusy(false)
    }
  }

  async function search() {
    const normalized = normalizeMxPhone(phone)
    if (!normalized) { setError('Escribe el celular a 10 dígitos'); return }
    setBusy(true); setError(null); setMatches(null)
    try {
      const res = await api(`/api/admin/loyalty/cards/by-phone?phone=${normalized}`, { token })
      if (!res.items?.length) setError('No hay ninguna tarjeta activa con ese número')
      else setMatches(res.items)
    } catch (err: any) {
      setError(err.message ?? 'No se pudo buscar')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-5" onClick={(e) => e.stopPropagation()}>
        <h2 className="text-lg font-bold text-[var(--color-text-dark)] mb-1">🎟 Tarjeta de lealtad</h2>
        <p className="text-xs text-[var(--color-text)] mb-3">Escanea el QR de la tarjeta del cliente. El sello se suma cuando se cobra la venta.</p>
        {stampingCards >= units && (
          <p className="text-[11px] text-amber-700 bg-amber-50 rounded-lg px-2 py-1 mb-3" role="status">
            ⚠ Ya hay {stampingCards} {stampingCards === 1 ? 'tarjeta' : 'tarjetas'} para {units} {units === 1 ? 'producto' : 'productos'}. Puedes agregarla, pero para cobrar se necesita al menos 1 producto por tarjeta.
          </p>
        )}
        {!byPhone && <QrScanner active={!busy} onScan={(code) => { if (code !== failedCode.current) add({ code }) }} />}
        {busy && <p className="text-center text-sm text-gray-500 mt-2">Leyendo…</p>}
        {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2 mt-3">{error}</p>}

        {!byPhone ? (
          <button onClick={() => { setByPhone(true); setError(null) }} className="mt-3 text-xs text-gray-500 underline hover:text-gray-700">
            ¿No trae su teléfono? Buscar por celular
          </button>
        ) : (
          <div className="mt-1">
            <p className="text-xs text-gray-400 mb-2">Por celular se suma el sello, pero no se puede canjear un premio.</p>
            <div className="flex gap-2">
              <input type="tel" inputMode="numeric" value={phone} maxLength={16} onChange={(e) => setPhone(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') search() }} placeholder="55 1234 5678" className="input flex-1" />
              <button onClick={search} disabled={busy || !phone.trim()} className="btn-primary px-4 text-sm disabled:opacity-50">Buscar</button>
            </div>
            {matches && (
              <div className="mt-2 space-y-1.5">
                {matches.map((m: any) => (
                  <button key={m.id} onClick={() => add({ cardId: m.id, via: 'phone' })} disabled={busy}
                    className="w-full flex items-center justify-between border border-gray-100 rounded-lg p-2.5 text-left hover:border-gray-300 disabled:opacity-50">
                    <span className="font-medium text-gray-800 text-sm">{m.customerName}</span>
                    <span className="text-xs text-gray-400">{m.points} pts · Agregar</span>
                  </button>
                ))}
              </div>
            )}
            <button onClick={() => { setByPhone(false); setMatches(null); setError(null) }} className="mt-3 text-xs text-gray-500 underline hover:text-gray-700">
              ← Volver al escáner
            </button>
          </div>
        )}
        <button onClick={onClose} className="mt-4 w-full btn-secondary py-2 text-sm">Cerrar</button>
      </div>
    </div>
  )
}
