'use client'
import { useState } from 'react'
import { api } from '@/lib/api'
import { normalizeMxPhone, publicCardCopy, NEARBY_PRIVACY_NOTE } from '@storehub/schemas'
import { WalletButtons } from '@/components/WalletButtons'

interface EnrollResult {
  cardId: string
  appleUrl: string | null
  googleUrl: string | null
}

export function LoyaltyEnrollClient({ slug, programId, cardType, walletPendingMs, nearbyEnabled }: { slug: string; programId?: string; cardType?: string; walletPendingMs?: number; nearbyEnabled?: boolean }) {
  const copy = publicCardCopy(cardType)
  const [customerName, setCustomerName] = useState('')
  const [customerEmail, setCustomerEmail] = useState('')
  const [customerPhone, setCustomerPhone] = useState('')
  const [birthDate, setBirthDate] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<EnrollResult | null>(null)
  const [recoverySent, setRecoverySent] = useState<'email' | 'phone' | null>(null)

  // Quick recovery ("¿O quieres recuperar tu tarjeta?"): only the email OR the phone.
  const [mode, setMode] = useState<'enroll' | 'recover'>('enroll')
  const [recoverBy, setRecoverBy] = useState<'email' | 'phone'>('email')
  const [recoverValue, setRecoverValue] = useState('')
  const [recoverBusy, setRecoverBusy] = useState(false)
  const [recoverDone, setRecoverDone] = useState(false)
  const [recoverError, setRecoverError] = useState<string | null>(null)

  const recoverValid = recoverBy === 'email'
    ? /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recoverValue.trim())
    : !!normalizeMxPhone(recoverValue)

  async function handleRecover(e: React.FormEvent) {
    e.preventDefault()
    if (!recoverValid) return
    setRecoverBusy(true)
    setRecoverError(null)
    try {
      await api('/api/public/loyalty/recover', {
        method: 'POST',
        headers: { 'x-tenant-slug': slug },
        body: JSON.stringify(
          recoverBy === 'email'
            ? { email: recoverValue.trim(), programId }
            : { phone: recoverValue, programId },
        ),
      })
      setRecoverDone(true)
    } catch (err: any) {
      setRecoverError(err.message ?? 'No se pudo enviar el enlace')
    } finally {
      setRecoverBusy(false)
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    if (!customerName.trim()) { setError('El nombre es requerido'); return }
    if (!customerEmail.trim()) { setError('El correo es requerido'); return }
    if (!normalizeMxPhone(customerPhone)) { setError('Escribe tu celular a 10 dígitos (ej. 55 1234 5678)'); return }
    setSubmitting(true)
    try {
      const res = await api<EnrollResult & { recovery?: boolean }>('/api/public/loyalty/enroll', {
        method: 'POST',
        headers: { 'x-tenant-slug': slug },
        body: JSON.stringify({ customerName, customerEmail, customerPhone, birthDate, programId }),
      })
      if ((res as any).recovery) {
        setRecoverySent((res as any).matchedBy === 'phone' ? 'phone' : 'email')
      } else {
        setResult(res)
      }
    } catch (err: any) {
      setError(err.message ?? 'No se pudo completar el registro')
    } finally {
      setSubmitting(false)
    }
  }

  // Recovery state: email already had a card → link sent
  if (recoverySent) {
    return (
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 text-center">
        <div className="text-4xl mb-3">📧</div>
        <h2 className="text-xl font-bold text-gray-800">Ya tienes una tarjeta</h2>
        <p className="text-gray-500 mt-2">
          {recoverySent === 'phone'
            ? 'Ese celular ya tiene una tarjeta. Te enviamos un correo, al que usaste para registrarte, con el enlace para obtenerla'
            : 'Ese correo ya tiene una tarjeta. Te enviamos un correo con el enlace para obtenerla'}
          {' '}con tus sellos. Revisa tu bandeja (y spam): el enlace expira en 30 minutos.
        </p>
      </div>
    )
  }

  // Success state: show wallet buttons
  if (result) {
    return (
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 text-center">
        <div className="text-4xl mb-3">🎉</div>
        <h2 className="text-xl font-bold text-gray-800">¡Listo, {customerName.split(' ')[0]}!</h2>
        <p className="text-gray-500 mt-1 mb-6">Agrega tu tarjeta a tu teléfono para no perderla.</p>

        <WalletButtons appleUrl={result.appleUrl} googleUrl={result.googleUrl} pendingMs={walletPendingMs} />

        <div className="mt-6 text-left bg-gray-50 rounded-xl p-4">
          <p className="text-sm font-semibold text-gray-700 mb-2">¿Cómo guardarla?</p>
          <ol className="text-sm text-gray-600 space-y-1.5 list-decimal list-inside">
            <li>Toca el botón <strong>"Agregar a tu Wallet"</strong> de arriba.</li>
            <li>Confirma tocando <strong>"Agregar"</strong> en la pantalla de tu teléfono.</li>
            <li>Abre tu app de <strong>billetera</strong> (Apple Wallet o Google Wallet) para ver tu tarjeta.</li>
            <li>{copy.use}</li>
          </ol>
          <p className="text-xs text-gray-400 mt-3">
            En iPhone usa Safari; en Android usa Chrome. Si no aparece el botón, revisa que estés
            en el navegador correcto.
          </p>
        </div>
      </div>
    )
  }

  // Quick recovery: ask only for the email OR the phone.
  if (mode === 'recover') {
    if (recoverDone) {
      return (
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 text-center">
          <div className="text-4xl mb-3">📧</div>
          <h2 className="text-xl font-bold text-gray-800">Revisa tu correo</h2>
          <p className="text-gray-500 mt-2">
            Si hay una tarjeta registrada con ese dato, te enviamos un enlace al correo con el que
            se registró. Revisa tu bandeja (y spam): el enlace expira en 30 minutos.
          </p>
          <button
            onClick={() => { setMode('enroll'); setRecoverDone(false); setRecoverValue('') }}
            className="mt-5 text-sm text-gray-600 underline"
          >
            Volver al registro
          </button>
        </div>
      )
    }
    return (
      <form onSubmit={handleRecover} className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 space-y-4">
        <h2 className="text-lg font-bold text-gray-800">Recupera tu tarjeta</h2>
        <p className="text-sm text-gray-500 -mt-2">
          Escribe el correo o el celular con el que te registraste y te enviamos un enlace.
        </p>

        <div className="inline-flex w-full rounded-lg border border-gray-200 overflow-hidden text-sm">
          {(['email', 'phone'] as const).map((k) => (
            <button
              key={k} type="button"
              onClick={() => { setRecoverBy(k); setRecoverValue(''); setRecoverError(null) }}
              className={`flex-1 py-2 ${recoverBy === k ? 'bg-gray-900 text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
            >
              {k === 'email' ? 'Con mi correo' : 'Con mi celular'}
            </button>
          ))}
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            {recoverBy === 'email' ? 'Correo' : 'Celular (10 dígitos)'}
          </label>
          <input
            type={recoverBy === 'email' ? 'email' : 'tel'}
            inputMode={recoverBy === 'email' ? 'email' : 'numeric'}
            value={recoverValue} onChange={(e) => setRecoverValue(e.target.value)}
            placeholder={recoverBy === 'email' ? 'tucorreo@ejemplo.com' : '55 1234 5678'}
            autoComplete={recoverBy === 'email' ? 'email' : 'tel'}
            maxLength={recoverBy === 'email' ? 120 : 16} required
            className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-gray-400"
          />
          {recoverValue.trim() && !recoverValid && (
            <p className="text-xs text-red-600 mt-1">
              {recoverBy === 'email' ? 'Escribe un correo válido.' : 'El celular debe tener 10 dígitos.'}
            </p>
          )}
        </div>

        {recoverError && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{recoverError}</p>}

        <button
          type="submit" disabled={recoverBusy || !recoverValid}
          className="w-full bg-gray-900 text-white rounded-xl py-3 font-medium hover:bg-gray-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {recoverBusy ? 'Enviando…' : 'Enviarme el enlace'}
        </button>
        <p className="text-center text-sm text-gray-500">
          <button type="button" onClick={() => setMode('enroll')} className="underline">← Volver al registro</button>
        </p>
      </form>
    )
  }

  // Enrollment form
  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail.trim())
  const phoneOk = !!normalizeMxPhone(customerPhone)
  const canSubmit = customerName.trim().length > 0 && emailOk && phoneOk
  return (
    <form onSubmit={handleSubmit} className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 space-y-4">
      <h2 className="text-lg font-bold text-gray-800">Únete al programa</h2>
      <p className="text-sm text-gray-500 -mt-2">{copy.tagline}</p>

      <div>
        <label className="block text-sm font-medium text-gray-700 mb-1">Nombre *</label>
        <input
          type="text" value={customerName} onChange={(e) => setCustomerName(e.target.value)}
          className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-gray-400"
          placeholder="Tu nombre" autoComplete="name" required
        />
      </div>

      <div>
        <label className="block text-sm font-medium text-gray-700 mb-1">Correo *</label>
        <input
          type="email" value={customerEmail} onChange={(e) => setCustomerEmail(e.target.value)}
          className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-gray-400"
          placeholder="tucorreo@ejemplo.com" autoComplete="email" required
        />
        {customerEmail.trim() && !emailOk && <p className="text-xs text-red-600 mt-1">Escribe un correo válido.</p>}
      </div>

      <div>
        <label className="block text-sm font-medium text-gray-700 mb-1">Celular (10 dígitos) *</label>
        <input
          type="tel" inputMode="numeric" value={customerPhone} onChange={(e) => setCustomerPhone(e.target.value)}
          className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-gray-400"
          placeholder="55 1234 5678" autoComplete="tel" maxLength={16} required
        />
        {customerPhone.trim() && !phoneOk
          ? <p className="text-xs text-red-600 mt-1">El celular debe tener 10 dígitos.</p>
          : <p className="text-xs text-gray-400 mt-1">Con tu celular podemos sumarte puntos si algún día olvidas tu teléfono.</p>}
      </div>

      <div>
        <label className="block text-sm font-medium text-gray-700 mb-1">Fecha de nacimiento</label>
        <input
          type="date" value={birthDate} onChange={(e) => setBirthDate(e.target.value)}
          className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-gray-400"
          max={new Date().toISOString().slice(0, 10)}
        />
      </div>

      <p className="text-xs text-gray-400">El correo es necesario para recuperar tu tarjeta si cambias de teléfono.</p>
      {/* Only while the store has "Cerca del local" on. PENDING LEGAL REVIEW (see NEARBY_PRIVACY_NOTE). */}
      {nearbyEnabled && <p className="text-xs text-gray-400" data-testid="nearby-privacy-note">{NEARBY_PRIVACY_NOTE}</p>}

      {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</p>}
      {!canSubmit && !submitting && (
        <p className="text-xs text-gray-400 text-center">Completa tu nombre, correo y celular para continuar.</p>
      )}

      <button
        type="submit" disabled={submitting || !canSubmit}
        className="w-full bg-gray-900 text-white rounded-xl py-3 font-medium hover:bg-gray-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {submitting ? 'Creando tu tarjeta…' : 'Crear mi tarjeta'}
      </button>

      <p className="text-center text-sm text-gray-500">
        ¿O quieres{' '}
        <button type="button" onClick={() => { setMode('recover'); setError(null) }} className="underline text-gray-700">
          recuperar tu tarjeta
        </button>
        ?
      </p>
    </form>
  )
}
