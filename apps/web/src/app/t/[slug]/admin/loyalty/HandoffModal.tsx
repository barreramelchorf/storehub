'use client'
import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { api } from '@/lib/api'

/**
 * "Entregar tarjeta": a single-use QR (10 min) that opens the same page as the recovery email, for
 * customers who need help at the counter. Polls the link state to show when the customer took it.
 */
export function HandoffModal({ token, card, onClose }: { token: string; card: any; onClose: () => void }) {
  const [link, setLink] = useState<{ handoffId: string; expiresAt: string; qr: string } | null>(null)
  const [status, setStatus] = useState<'loading' | 'pending' | 'used' | 'expired' | 'error'>('loading')
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now())
  const firstName = String(card.customerName ?? '').split(' ')[0]

  const generate = async () => {
    setStatus('loading'); setError('')
    try {
      const r = await api<{ handoffId: string; url: string; expiresAt: string }>(`/api/admin/loyalty/cards/${card.id}/handoff`, { method: 'POST', token })
      const qr = await QRCode.toDataURL(r.url, { width: 640, margin: 1, errorCorrectionLevel: 'M' })
      setLink({ handoffId: r.handoffId, expiresAt: r.expiresAt, qr }); setStatus('pending')
    } catch (e: any) { setError(e?.message ?? 'No se pudo generar el código'); setStatus('error') }
  }
  useEffect(() => { generate() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Countdown and polling while the QR is live.
  useEffect(() => {
    if (status !== 'pending' || !link) return
    const tick = setInterval(() => setNow(Date.now()), 1000)
    const poll = setInterval(async () => {
      try {
        const r = await api<{ status: 'pending' | 'used' | 'expired' }>(`/api/admin/loyalty/cards/${card.id}/handoff/${link.handoffId}`, { token })
        if (r.status !== 'pending') setStatus(r.status)
      } catch { /* transient: keep polling */ }
    }, 3000)
    return () => { clearInterval(tick); clearInterval(poll) }
  }, [status, link, card.id, token])

  const left = link ? Math.max(0, Math.floor((new Date(link.expiresAt).getTime() - now) / 1000)) : 0
  useEffect(() => { if (status === 'pending' && link && left === 0) setStatus('expired') }, [left, status, link])
  const mmss = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Entregar tarjeta">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-sm p-6 text-center">
        <h3 className="text-lg font-bold text-gray-900">Entregar tarjeta a {firstName}</h3>
        {status === 'loading' && <p className="text-sm text-gray-500 py-16">Generando código…</p>}
        {status === 'error' && (
          <div className="py-10 space-y-3">
            <p className="text-sm text-red-600">{error}</p>
            <button onClick={generate} className="text-sm underline text-gray-700">Intentar de nuevo</button>
          </div>
        )}
        {status === 'pending' && link && (
          <>
            <p className="text-sm text-gray-500 mt-1">Pídele que lo escanee con la cámara de su celular.</p>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={link.qr} alt="Código QR para agregar la tarjeta" className="w-64 h-64 mx-auto my-4" />
            <p className="text-xs text-gray-400">Sirve una sola vez · caduca en <span className="font-medium text-gray-600">{mmss}</span></p>
            <p className="text-xs text-gray-400 mt-1">Si le faltan datos (celular o fecha de nacimiento), se los pedirá antes de darle la tarjeta.</p>
          </>
        )}
        {status === 'used' && (
          <div className="py-10">
            <p className="text-4xl mb-2">✅</p>
            <p className="text-sm text-gray-700">Listo: {firstName} ya abrió su tarjeta. Si todavía no la ve en su Wallet, que toque "Agregar a Wallet" en su celular.</p>
          </div>
        )}
        {status === 'expired' && (
          <div className="py-10 space-y-3">
            <p className="text-sm text-gray-600">El código caducó.</p>
            <button onClick={generate} className="bg-gray-900 text-white text-sm rounded-lg px-4 py-2">Generar otro</button>
          </div>
        )}
        <button onClick={onClose} className="mt-5 text-sm text-gray-500 hover:text-gray-700">Cerrar</button>
      </div>
    </div>
  )
}
