'use client'
import { useEffect, useState } from 'react'
import { api } from '@/lib/api'
import { WalletButtons } from '@/components/WalletButtons'
import { formatMoney, isMoneyType, publicCardCopy } from '@storehub/schemas'

interface RecoverInfo {
  customerName: string
  cardType?: string
  /** Data the card lacks (cards imported from other systems); asked before the pass. */
  missing?: { phone: boolean; birthDate: boolean }
  /** "MM-DD" of a birthday whose year we don't know. */
  birthMonthDay?: string
}

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']
function monthDayText(md: string): string {
  const [m, d] = md.split('-').map(Number)
  return m >= 1 && m <= 12 && d ? `${d} de ${MONTHS[m - 1]}` : ''
}

interface RecoverResult {
  customerName: string
  points: number
  cardType?: string
  balanceCents?: number
  coupon?: { description: string; usesLeft: number; state: 'available' | 'used' | 'expired'; expiresText: string | null }
  discount?: { text: string; expired: boolean; expiresText: string | null }
  appleUrl: string | null
  googleUrl: string | null
}

/**
 * Recovery link page. Opening it only VALIDATES the link (GET, inert); the single-use
 * token is spent when the person presses the button (POST). That way email scanners
 * and browser prefetch can't burn the link before the customer sees it.
 */
export function LoyaltyRecoverClient({ slug, token, walletPendingMs }: { slug: string; token: string; walletPendingMs?: number }) {
  const [checking, setChecking] = useState(true)
  const [firstName, setFirstName] = useState('')
  const [cardType, setCardType] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [claiming, setClaiming] = useState(false)
  const [result, setResult] = useState<RecoverResult | null>(null)
  const [missing, setMissing] = useState<{ phone: boolean; birthDate: boolean }>({ phone: false, birthDate: false })
  const [birthMonthDay, setBirthMonthDay] = useState('')
  const [phone, setPhone] = useState('')
  const [birthDate, setBirthDate] = useState('')

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await api<RecoverInfo>(`/api/public/loyalty/recover/${token}`, {
          headers: { 'x-tenant-slug': slug },
        })
        if (!cancelled) {
          setFirstName(res.customerName)
          setCardType(res.cardType)
          if (res.missing) setMissing(res.missing)
          if (res.birthMonthDay) setBirthMonthDay(res.birthMonthDay)
        }
      } catch (err: any) {
        if (!cancelled) setError(err.message ?? 'No se pudo validar el enlace')
      } finally {
        if (!cancelled) setChecking(false)
      }
    })()
    return () => { cancelled = true }
  }, [slug, token])

  async function claim() {
    setClaiming(true)
    setError(null)
    try {
      const res = await api<RecoverResult>(`/api/public/loyalty/recover/${token}`, {
        method: 'POST',
        headers: { 'x-tenant-slug': slug },
        body: JSON.stringify({
          ...(missing.phone ? { customerPhone: phone } : {}),
          ...(missing.birthDate ? { birthDate } : {}),
        }),
      })
      setResult(res)
    } catch (err: any) {
      setError(err.message ?? 'No se pudo recuperar la tarjeta')
    } finally {
      setClaiming(false)
    }
  }

  if (checking) {
    return (
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 text-center">
        <p className="text-gray-500">Validando tu enlace…</p>
      </div>
    )
  }

  const needsData = missing.phone || missing.birthDate
  const dataReady = (!missing.phone || phone.replace(/\D/g, '').length >= 10) && (!missing.birthDate || birthDate !== '')

  // Invalid/expired/used link (a data error keeps the form, shown below the fields).
  if (error && !result && !(needsData && firstName)) {
    return (
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 text-center">
        <div className="text-4xl mb-3">⚠️</div>
        <h2 className="text-xl font-bold text-gray-800">No se pudo recuperar tu tarjeta</h2>
        <p className="text-gray-500 mt-2">{error}</p>
        <a href={`/t/${slug}/loyalty`} className="inline-block mt-4 text-sm text-gray-600 underline">
          Volver al registro
        </a>
      </div>
    )
  }

  // Link is valid: ask for one click to recover.
  if (!result) {
    return (
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 text-center">
        <div className="text-4xl mb-3">👋</div>
        <h2 className="text-xl font-bold text-gray-800">¡Hola de nuevo, {firstName}!</h2>
        <p className="text-gray-500 mt-1 mb-6">
          {needsData
            ? 'Antes de darte tu tarjeta nueva, completa estos datos.'
            : isMoneyType(cardType) ? 'Toca el botón para agregar tu tarjeta a tu celular.' : 'Toca el botón para recuperar tu tarjeta con tus puntos intactos.'}
        </p>
        {needsData && (
          <div className="space-y-4 text-left mb-6">
            {missing.phone && (
              <label className="block">
                <span className="block text-sm font-medium text-gray-700 mb-1">Celular</span>
                <input type="tel" inputMode="numeric" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)}
                  placeholder="10 dígitos" className="w-full border border-gray-300 rounded-xl px-4 py-3 text-base" />
              </label>
            )}
            {missing.birthDate && (
              <label className="block">
                <span className="block text-sm font-medium text-gray-700 mb-1">Fecha de nacimiento</span>
                <input type="date" value={birthDate} onChange={(e) => setBirthDate(e.target.value)}
                  className="w-full border border-gray-300 rounded-xl px-4 py-3 text-base" />
                <span className="block text-xs text-gray-400 mt-1">
                  {birthMonthDay && monthDayText(birthMonthDay)
                    ? `Tenemos tu cumpleaños el ${monthDayText(birthMonthDay)}, pero nos falta el año. Escribe tu fecha completa.`
                    : 'Escribe tu fecha completa.'}
                </span>
              </label>
            )}
            {error && <p className="text-sm text-red-600">{error}</p>}
          </div>
        )}
        <button
          onClick={claim} disabled={claiming || !dataReady}
          className="w-full bg-gray-900 text-white rounded-xl py-3 font-medium hover:bg-gray-800 transition-colors disabled:opacity-50"
        >
          {claiming ? 'Recuperando…' : 'Recuperar mi tarjeta'}
        </button>
        <p className="text-xs text-gray-400 mt-4">Este enlace es de un solo uso.</p>
      </div>
    )
  }

  return (
    <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 text-center">
      <div className="text-4xl mb-3">🎉</div>
      <h2 className="text-xl font-bold text-gray-800">¡Listo, {result.customerName.split(' ')[0]}!</h2>
      <p className="text-gray-500 mt-1 mb-1">{publicCardCopy(result.cardType).recovered}</p>
      {result.discount ? (
        <div className="mb-6">
          <p className="text-2xl font-bold text-gray-900">{result.discount.text}</p>
          <p className="text-sm text-gray-500 mt-1">{result.discount.expired ? 'Este descuento ya venció.' : result.discount.expiresText ? `Vigente hasta el ${result.discount.expiresText}.` : 'Vigente.'}</p>
        </div>
      ) : result.coupon ? (
        <div className="mb-6">
          <p className="text-2xl font-bold text-gray-900">{result.coupon.description}</p>
          <p className="text-sm text-gray-500 mt-1">
            {result.coupon.state === 'used' ? 'Este cupón ya se usó.' : result.coupon.state === 'expired' ? 'Este cupón ya venció.'
              : result.coupon.expiresText ? `Úsalo antes del ${result.coupon.expiresText}.` : 'Disponible.'}
          </p>
        </div>
      ) : (
        <p className="text-2xl font-bold text-gray-900 mb-6">{isMoneyType(result.cardType) ? formatMoney(result.balanceCents ?? 0) : `${result.points} pts`}</p>
      )}

      <WalletButtons appleUrl={result.appleUrl} googleUrl={result.googleUrl} pendingMs={walletPendingMs} />

      <div className="mt-6 text-left bg-gray-50 rounded-xl p-4">
        <p className="text-sm font-semibold text-gray-700 mb-2">¿Cómo guardarla?</p>
        <ol className="text-sm text-gray-600 space-y-1.5 list-decimal list-inside">
          <li>Toca el botón <strong>"Agregar a tu Wallet"</strong> de arriba.</li>
          <li>Confirma tocando <strong>"Agregar"</strong> en la pantalla de tu teléfono.</li>
          <li>Abre tu app de <strong>billetera</strong> (Apple Wallet o Google Wallet) para ver tu tarjeta.</li>
          <li>{publicCardCopy(result.cardType).use}</li>
        </ol>
        <p className="text-xs text-gray-400 mt-3">
          En iPhone usa Safari; en Android usa Chrome. Si no aparece el botón, revisa que estés
          en el navegador correcto.
        </p>
      </div>
    </div>
  )
}
