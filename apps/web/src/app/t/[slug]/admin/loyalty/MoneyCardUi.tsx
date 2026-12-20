'use client'
/**
 * Money card screens of the loyalty admin (gift cards and cashback) (.kiro/specs/loyalty-card-types.md): spend the balance in the scanner, sell a
 * card, reload / correct / undo a movement, and void a card that still has money. Amounts are typed as text and parsed
 * with the same functions the API uses (@storehub/schemas); the API stays the authority on every rule.
 * Each operation carries a `requestId` (one per attempt, kept on a retry) so a double tap or a flaky network never moves
 * money twice. Confirmations use ConfirmDialog, never the browser's confirm().
 */
import { useState, type ReactNode } from 'react'
import { api } from '@/lib/api'
import { useStoreProducts } from '@/lib/use-store-products'
import { useConfirmDialog } from '@/components/ConfirmDialog'
import { formatMoney, parseMoneyToCents, parseSignedMoneyToCents, amountProblem, cashbackOutcome, formatPercentBp, formatShortDate, DEFAULT_GIFT_MAX_OPERATION_CENTS, DEFAULT_CASHBACK_MAX_OPERATION_CENTS, GIFT_SPEND_ONLY, CASHBACK_SPEND_ONLY } from '@storehub/schemas'

/** Shown wherever money enters or leaves a gift card (decision D5: the cash drawer is not connected yet). */
export const CASH_NOTICE = 'El dinero de las tarjetas de regalo no aparece en el corte de caja ni en los reportes de ventas. Si cobras una recarga en efectivo, llévala aparte.'
/** Same notice for a Loyalty-only store: it has no cash cut or sales reports to mention. */
export const CASH_NOTICE_LOYALTY_ONLY = 'StoreHub no lleva tu caja: el dinero que cobras por las tarjetas de regalo anótalo en tu control de ingresos, como cualquier otro cobro.'
export const cashNotice = (pos: boolean) => (pos ? CASH_NOTICE : CASH_NOTICE_LOYALTY_ONLY)

const TZ = process.env.NEXT_PUBLIC_TIMEZONE ?? 'America/Mexico_City'

/** "Vence el 31 dic 2026" / "El saldo venció el …" under the balance (money cards with an expiry). */
function BalanceExpiry({ expiresAt }: { expiresAt?: string | null }) {
  if (!expiresAt) return null
  const past = new Date(expiresAt).getTime() < Date.now()
  return <p className={`text-sm mt-1 ${past ? 'text-red-700 font-medium' : 'text-gray-500'}`} data-testid="balance-expiry">{past ? 'El saldo venció el' : 'Vence el'} {formatShortDate(expiresAt, TZ)}</p>
}

/** Cashback: the balance is a discount the cashier applies by hand, so only the difference is charged. */
export const CASHBACK_NOTICE = 'El saldo que usa el cliente no se registra en el corte de caja ni en las ventas: cobra solo la diferencia y regístrala como siempre.'
export const CASHBACK_NOTICE_LOYALTY_ONLY = 'El saldo que usa el cliente es un descuento que aplicas tú: cobra solo la diferencia, como siempre.'
export const cashbackNotice = (pos: boolean) => (pos ? CASHBACK_NOTICE : CASHBACK_NOTICE_LOYALTY_ONLY)

export const inputClass = 'w-full border border-gray-300 rounded-lg px-3 min-h-[44px] text-base focus:outline-none focus:ring-2 focus:ring-gray-400'
export const primaryBtn = 'min-h-[44px] bg-gray-900 text-white rounded-lg px-4 text-sm font-medium hover:bg-gray-800 disabled:opacity-50'
export const secondaryBtn = 'min-h-[44px] bg-white border border-gray-200 text-gray-700 rounded-lg px-4 text-sm hover:bg-gray-50 disabled:opacity-50'

/** A definitive server answer (4xx) means nothing was written: the next attempt gets a new key. */
const definitive = (e: any) => !!e?.status && e.status < 500

export function Overlay({ label, children, onClose }: { label: string; children: ReactNode; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-start sm:items-center justify-center p-4 overflow-y-auto" role="dialog" aria-modal="true" aria-label={label} onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-5 sm:p-6 my-auto" onClick={(e) => e.stopPropagation()}>{children}</div>
    </div>
  )
}

function MoneyField({ label, value, onChange, hint, signed, autoFocus }: { label: string; value: string; onChange: (v: string) => void; hint?: string; signed?: boolean; autoFocus?: boolean }) {
  return (
    <label className="block">
      <span className="block text-sm font-medium text-gray-700 mb-1">{label}</span>
      <div className="relative">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" aria-hidden="true">$</span>
        <input type="text" inputMode={signed ? 'text' : 'decimal'} autoComplete="off" autoFocus={autoFocus} value={value} onChange={(e) => onChange(e.target.value)}
          placeholder="0.00" aria-label={label} className={`${inputClass} pl-7`} />
      </div>
      {hint && <span className="block text-xs text-gray-400 mt-1">{hint}</span>}
    </label>
  )
}

// ─── Scanner: a gift card was read ──────────────────────────────────────────

/** Balance and "Usar saldo" for a scanned gift card. Spending needs the code read from the QR (never a phone lookup). */
export function GiftScanPanel({ token, result, scannedCode, onUpdated, hideSpendOnlyNote = false }: {
  token: string
  result: { card: { customerName: string; balanceCents: number; status: string; expiresAt?: string | null }; canSpend: boolean; spendOnly?: boolean; programName?: string; config?: { maxOperationCents?: number } }
  scannedCode: string | null
  onUpdated: (card: any) => void
  /** The read-only Loyalty screen already says, once, that only existing balance can be used. */
  hideSpendOnlyNote?: boolean
}) {
  const [amount, setAmount] = useState('')
  const [requestId, setRequestId] = useState(() => crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState<{ spent: number; left: number } | null>(null)
  const { ask, dialog } = useConfirmDialog()
  const balance = result.card.balanceCents
  const max = result.config?.maxOperationCents ?? DEFAULT_GIFT_MAX_OPERATION_CENTS
  const canSpend = result.canSpend && !!scannedCode && result.card.status === 'active'

  async function spend() {
    setError('')
    const cents = parseMoneyToCents(amount)
    const problem = amountProblem(cents, max)
    if (problem || cents === null) { setError(problem ?? 'Monto inválido'); return }
    if (cents > balance) { setError(`El saldo (${formatMoney(balance)}) no alcanza para ${formatMoney(cents)}.`); return }
    const ok = await ask({
      title: 'Cobrar con saldo',
      message: `Se descontarán ${formatMoney(cents)} del saldo de ${result.card.customerName}. Le quedarán ${formatMoney(balance - cents)}. No se puede deshacer desde aquí.`,
      confirmLabel: 'Descontar',
    })
    if (!ok) return
    setBusy(true)
    try {
      const res = await api('/api/admin/loyalty/operate', { method: 'POST', token, body: JSON.stringify({ code: scannedCode, requestId, op: 'spend', amount: cents / 100 }) })
      setDone({ spent: cents, left: res.card.balanceCents })
      onUpdated(res.card)
      setAmount('')
      setRequestId(crypto.randomUUID())
    } catch (e: any) {
      setError(e?.message ?? 'No se pudo descontar el saldo')
      if (definitive(e)) setRequestId(crypto.randomUUID())
    } finally { setBusy(false) }
  }

  return (
    <div className="bg-white rounded-xl border border-gray-100 p-5 text-center">
      <div className="text-3xl mb-2" aria-hidden="true">🎁</div>
      <h3 className="font-bold text-gray-800">{result.card.customerName}</h3>
      <p className="text-xs text-gray-400">{result.programName ?? 'Tarjeta de regalo'}</p>
      <p className="text-xs uppercase tracking-wide text-gray-500 mt-3">Saldo</p>
      <p className="text-4xl font-bold text-gray-900" data-testid="gift-balance">{formatMoney(balance)}</p>
      <BalanceExpiry expiresAt={result.card.expiresAt} />
      {result.card.status !== 'active' && <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm">Esta tarjeta no está activa; no se puede usar el saldo.</p>}
      {result.spendOnly && !hideSpendOnlyNote && result.card.status === 'active' && <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm">{GIFT_SPEND_ONLY}</p>}
      {done && (
        <p className="mt-3 bg-green-50 text-green-800 rounded-lg px-3 py-2 text-sm font-medium" role="status">
          ✅ Se descontaron {formatMoney(done.spent)}. Saldo: {formatMoney(done.left)}
        </p>
      )}
      {result.card.status === 'active' && !canSpend && (
        <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm">Para usar el saldo, escanea el QR de su tarjeta. Con el número de celular solo se puede consultar.</p>
      )}
      {canSpend && (
        <div className="mt-4 text-left space-y-3">
          <MoneyField label="Monto a descontar" value={amount} onChange={(v) => { setAmount(v); setError('') }} hint={`Máximo por operación: ${formatMoney(max)}`} />
          <div className="flex gap-2">
            <button type="button" onClick={() => setAmount((Math.min(balance, max) / 100).toFixed(2))} disabled={busy || balance <= 0} className={`${secondaryBtn} flex-1`}>
              Usar todo ({formatMoney(Math.min(balance, max))})
            </button>
            <button type="button" onClick={spend} disabled={busy || !amount.trim()} className={`${primaryBtn} flex-1`}>
              {busy ? 'Descontando…' : 'Usar saldo'}
            </button>
          </div>
          {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2" role="alert">{error}</p>}
          <p className="text-xs text-gray-400">Si la compra es mayor al saldo, descuenta el saldo y cobra la diferencia por otro medio.</p>
        </div>
      )}
      {dialog}
    </div>
  )
}

// ─── Sell a gift card ───────────────────────────────────────────────────────

export function SellGiftCardModal({ token, programs, onClose, onSold }: {
  token: string
  programs: Array<{ id: string; name: string; typeConfig?: { maxOperationCents?: number } }>
  onClose: () => void
  onSold: (card: { id: string; customerName: string; balanceCents: number }) => void
}) {
  const { pos } = useStoreProducts(token)
  const [programId, setProgramId] = useState(programs[0]?.id ?? '')
  const [amount, setAmount] = useState('')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [requestId, setRequestId] = useState(() => crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { ask, dialog } = useConfirmDialog()
  const max = programs.find((p) => p.id === programId)?.typeConfig?.maxOperationCents ?? DEFAULT_GIFT_MAX_OPERATION_CENTS

  async function sell() {
    setError('')
    const cents = parseMoneyToCents(amount)
    const problem = amountProblem(cents, max)
    if (problem || cents === null) { setError(problem ?? 'Monto inválido'); return }
    const ok = await ask({
      title: 'Vender tarjeta de regalo',
      message: `Se creará una tarjeta con ${formatMoney(cents)} de saldo. Confirma que ya cobraste ese monto.`,
      confirmLabel: 'Crear tarjeta',
    })
    if (!ok) return
    setBusy(true)
    try {
      const res = await api('/api/admin/loyalty/gift-cards', {
        method: 'POST', token,
        body: JSON.stringify({ programId, requestId, amount: cents / 100, customerName: name.trim() || undefined, customerEmail: email.trim() || undefined, customerPhone: phone.trim() || undefined }),
      })
      onSold(res.card)
    } catch (e: any) {
      setError(e?.message ?? 'No se pudo crear la tarjeta')
      if (definitive(e)) setRequestId(crypto.randomUUID())
    } finally { setBusy(false) }
  }

  return (
    <Overlay label="Vender tarjeta de regalo" onClose={onClose}>
      <h3 className="text-lg font-bold text-gray-900">Vender tarjeta de regalo</h3>
      <div className="mt-4 space-y-3">
        {programs.length > 1 && (
          <label className="block">
            <span className="block text-sm font-medium text-gray-700 mb-1">Programa</span>
            <select value={programId} onChange={(e) => setProgramId(e.target.value)} className={inputClass}>
              {programs.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
        )}
        <MoneyField label="Monto de la tarjeta" value={amount} onChange={setAmount} hint={`Máximo por operación: ${formatMoney(max)}`} autoFocus />
        <label className="block">
          <span className="block text-sm font-medium text-gray-700 mb-1">Nombre (opcional)</span>
          <input type="text" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} placeholder="Quién la recibe" className={inputClass} />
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
        <p className="text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2">{cashNotice(pos)}</p>
        {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2" role="alert">{error}</p>}
        <div className="flex gap-2 pt-1">
          <button type="button" onClick={sell} disabled={busy || !amount.trim() || !programId} className={`${primaryBtn} flex-1`}>{busy ? 'Creando…' : 'Crear tarjeta'}</button>
          <button type="button" onClick={onClose} disabled={busy} className={`${secondaryBtn} flex-1`}>Cancelar</button>
        </div>
      </div>
      {dialog}
    </Overlay>
  )
}

// ─── Reload, correct, undo ──────────────────────────────────────────────────

const TX_WORD: Record<string, string> = { topup: 'la carga', cashback: 'el cashback', spend: 'el cobro', coupon_use: 'el uso del cupón' }

export type BalanceAction =
  | { kind: 'topup'; card: { id: string; customerName: string; balanceCents: number } }
  | { kind: 'adjust'; card: { id: string; customerName: string; balanceCents: number } }
  | { kind: 'reverse'; card: { id: string; customerName: string }; tx: { id: string; type: string; amountCents: number } }

export function BalanceActionModal({ token, action, onClose, onDone }: { token: string; action: BalanceAction; onClose: () => void; onDone: () => void }) {
  const { pos } = useStoreProducts(token)
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [requestId, setRequestId] = useState(() => crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { ask, dialog } = useConfirmDialog()
  const name = action.card.customerName

  async function submit() {
    setError('')
    let path = ''
    let body: Record<string, unknown> = {}
    let message = ''
    if (action.kind === 'topup') {
      const cents = parseMoneyToCents(amount)
      const problem = amountProblem(cents, DEFAULT_GIFT_MAX_OPERATION_CENTS * 20) // the server applies the program's own limit
      if (problem || cents === null) { setError(problem ?? 'Monto inválido'); return }
      path = `/api/admin/loyalty/cards/${action.card.id}/topup`
      body = { requestId, amount: cents / 100 }
      message = `Se sumarán ${formatMoney(cents)} a la tarjeta de ${name}. Quedará con ${formatMoney(action.card.balanceCents + cents)}. Confirma que ya cobraste ese monto.`
    } else if (action.kind === 'adjust') {
      const cents = parseSignedMoneyToCents(amount)
      if (cents === null || cents === 0) { setError('Escribe un monto distinto de cero, por ejemplo 50 o -50'); return }
      if (!note.trim()) { setError('Escribe el motivo del ajuste'); return }
      if (action.card.balanceCents + cents < 0) { setError(`El saldo (${formatMoney(action.card.balanceCents)}) no alcanza para quitar ${formatMoney(-cents)}.`); return }
      path = `/api/admin/loyalty/cards/${action.card.id}/balance-adjust`
      body = { amount: cents / 100, note: note.trim() }
      message = `Se ${cents > 0 ? 'sumarán' : 'quitarán'} ${formatMoney(Math.abs(cents))} ${cents > 0 ? 'a' : 'de'} la tarjeta de ${name}. Quedará con ${formatMoney(action.card.balanceCents + cents)}.`
    } else {
      if (!note.trim()) { setError('Escribe el motivo'); return }
      path = `/api/admin/loyalty/movements/${action.tx.id}/reverse`
      body = { note: note.trim() }
      message = action.tx.type === 'coupon_use'
        ? 'Se devolverá el uso del cupón al cliente. Quedará registrado en el historial.'
        : `Se revertirá ${TX_WORD[action.tx.type] ?? 'el movimiento'} de ${formatMoney(Math.abs(action.tx.amountCents))}. Quedará registrado en el historial.`
    }
    if (!(await ask({ title: 'Confirmar', message, confirmLabel: 'Confirmar' }))) return
    setBusy(true)
    try {
      await api(path, { method: 'POST', token, body: JSON.stringify(body) })
      onDone()
    } catch (e: any) {
      setError(e?.message ?? 'No se pudo registrar')
      if (definitive(e)) setRequestId(crypto.randomUUID())
    } finally { setBusy(false) }
  }

  const title = action.kind === 'topup' ? 'Recargar saldo' : action.kind === 'adjust' ? 'Ajustar saldo' : action.tx.type === 'coupon_use' ? 'Devolver uso del cupón' : 'Revertir movimiento'
  return (
    <Overlay label={title} onClose={onClose}>
      <h3 className="text-lg font-bold text-gray-900">{title}</h3>
      <p className="text-sm text-gray-500 mt-1">{name}{'balanceCents' in action.card ? ` · Saldo actual ${formatMoney(action.card.balanceCents)}` : ''}</p>
      <div className="mt-4 space-y-3">
        {action.kind === 'topup' && <MoneyField label="Monto a recargar" value={amount} onChange={setAmount} autoFocus />}
        {action.kind === 'adjust' && <MoneyField label="Monto (usa - para quitar)" value={amount} onChange={setAmount} signed autoFocus />}
        {action.kind === 'reverse' && action.tx.type === 'coupon_use' && (
          <p className="text-sm text-gray-700 bg-gray-50 rounded-lg px-3 py-2">Úsalo si el cupón se marcó como usado por error. Si el cupón ya venció, no se puede devolver.</p>
        )}
        {action.kind === 'reverse' && action.tx.type !== 'coupon_use' && (
          <p className="text-sm text-gray-700 bg-gray-50 rounded-lg px-3 py-2">
            {action.tx.type === 'topup' ? 'Carga' : action.tx.type === 'cashback' ? 'Cashback' : 'Cobro'} de {formatMoney(Math.abs(action.tx.amountCents))}. {action.tx.type === 'spend' ? 'El dinero vuelve al saldo.' : 'Solo se quita lo que todavía queda de saldo.'}
          </p>
        )}
        {action.kind !== 'topup' && (
          <label className="block">
            <span className="block text-sm font-medium text-gray-700 mb-1">Motivo (obligatorio)</span>
            <input type="text" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="Ej. Se cobró dos veces" className={inputClass} />
          </label>
        )}
        {action.kind === 'topup' && <p className="text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2">{cashNotice(pos)}</p>}
        {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2" role="alert">{error}</p>}
        <div className="flex gap-2 pt-1">
          <button type="button" onClick={submit} disabled={busy} className={`${primaryBtn} flex-1`}>{busy ? 'Guardando…' : 'Continuar'}</button>
          <button type="button" onClick={onClose} disabled={busy} className={`${secondaryBtn} flex-1`}>Cancelar</button>
        </div>
      </div>
      {dialog}
    </Overlay>
  )
}

// ─── Void a card that still has money ───────────────────────────────────────

const VOID_REASONS = [
  { key: 'refunded', label: 'Le devolví el dinero al cliente' },
  { key: 'transferred', label: 'Pasé el saldo a otra tarjeta' },
  { key: 'accepted_loss', label: 'Dar de baja el saldo (el cliente lo pierde)' },
] as const

export function VoidWithBalanceModal({ token, card, onClose, onDone }: {
  token: string; card: { id: string; customerName: string; balanceCents: number }; onClose: () => void; onDone: () => void
}) {
  const [reason, setReason] = useState<(typeof VOID_REASONS)[number]['key']>('refunded')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit() {
    setBusy(true); setError('')
    try {
      await api(`/api/admin/loyalty/cards/${card.id}/void`, { method: 'POST', token, body: JSON.stringify({ balance: { reason, note: note.trim() || undefined } }) })
      onDone()
    } catch (e: any) { setError(e?.message ?? 'No se pudo anular la tarjeta') } finally { setBusy(false) }
  }
  return (
    <Overlay label="Anular tarjeta con saldo" onClose={onClose}>
      <h3 className="text-lg font-bold text-gray-900">Anular tarjeta con saldo</h3>
      <p className="text-sm text-gray-700 mt-2">
        La tarjeta de <strong>{card.customerName}</strong> tiene <strong>{formatMoney(card.balanceCents)}</strong>. Al anularla el saldo queda en $0.00 y su pase deja de servir. Indica qué pasó con ese dinero:
      </p>
      <fieldset className="mt-3 space-y-2">
        {VOID_REASONS.map((r) => (
          <label key={r.key} className="flex items-center gap-3 min-h-[44px] border border-gray-200 rounded-lg px-3 text-sm text-gray-800 cursor-pointer">
            <input type="radio" name="void-reason" checked={reason === r.key} onChange={() => setReason(r.key)} />
            {r.label}
          </label>
        ))}
      </fieldset>
      <label className="block mt-3">
        <span className="block text-sm font-medium text-gray-700 mb-1">Nota (opcional)</span>
        <input type="text" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} className={inputClass} />
      </label>
      {error && <p className="mt-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2" role="alert">{error}</p>}
      <div className="flex gap-2 mt-4">
        <button type="button" onClick={submit} disabled={busy} className="flex-1 min-h-[44px] bg-red-600 text-white rounded-lg px-4 text-sm font-medium hover:bg-red-700 disabled:opacity-50">{busy ? 'Anulando…' : 'Anular tarjeta'}</button>
        <button type="button" onClick={onClose} disabled={busy} className={`${secondaryBtn} flex-1`}>Cancelar</button>
      </div>
    </Overlay>
  )
}

// ─── Scanner: a cashback card was read ──────────────────────────────────────

type CashbackCfg = { percentBp: number; minPurchaseCents: number; maxOperationCents?: number }

/** Register a purchase on a scanned cashback card: the cashier types the total and, optionally, the balance used. */
export function CashbackScanPanel({ token, result, scannedCode, onUpdated, hideSpendOnlyNote = false }: {
  token: string
  result: { card: { customerName: string; balanceCents: number; status: string; expiresAt?: string | null }; canSpend: boolean; spendOnly?: boolean; programName?: string; config?: CashbackCfg; recent?: { createdAt: string; type: string; amountCents: number | null; purchaseCents: number | null } | null }
  scannedCode: string | null
  onUpdated: (card: any) => void
  /** The read-only Loyalty screen already says, once, that only existing balance can be used. */
  hideSpendOnlyNote?: boolean
}) {
  const { pos } = useStoreProducts(token)
  const [purchase, setPurchase] = useState('')
  const [useBalance, setUseBalance] = useState('')
  const [requestId, setRequestId] = useState(() => crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState<{ toPay: number; earned: number; used: number; left: number } | null>(null)
  const { ask, dialog } = useConfirmDialog()
  const [mountedAt] = useState(() => Date.now())
  const balance = result.card.balanceCents
  const cfg = result.config ?? { percentBp: 500, minPurchaseCents: 0 }
  const max = cfg.maxOperationCents ?? DEFAULT_CASHBACK_MAX_OPERATION_CENTS
  const canSpend = result.canSpend && !!scannedCode && result.card.status === 'active'

  const p = parseMoneyToCents(purchase)
  const u = useBalance.trim() === '' ? 0 : parseMoneyToCents(useBalance)
  // D11: a deactivated program no longer gives cashback; the balance can still be used.
  const spendOnly = !!result.spendOnly
  const outcomeOf = (purchaseCents: number, usedCents: number) => {
    const o = cashbackOutcome(cfg, purchaseCents, usedCents)
    return spendOnly ? { ...o, earnedCents: 0 } : o
  }
  const outcome = p !== null && p > 0 && u !== null && u <= p ? outcomeOf(p, u) : null
  const recentMin = result.recent && !done ? Math.max(0, Math.round((mountedAt - new Date(result.recent.createdAt).getTime()) / 60000)) : null

  async function register() {
    setError('')
    const problem = amountProblem(p, max)
    if (problem || p === null) { setError(problem ?? 'Monto inválido'); return }
    if (u === null) { setError('Escribe un monto válido para el saldo que se usa'); return }
    if (u > p) { setError('El saldo que se usa no puede ser mayor que el total de la compra.'); return }
    if (u > balance) { setError(`El saldo (${formatMoney(balance)}) no alcanza para usar ${formatMoney(u)}.`); return }
    const o = outcomeOf(p, u)
    if (spendOnly && u === 0) { setError(CASHBACK_SPEND_ONLY); return }
    if (u === 0 && o.earnedCents === 0) {
      setError(p < cfg.minPurchaseCents ? `La compra mínima para ganar cashback es ${formatMoney(cfg.minPurchaseCents)}.` : 'Esta compra es muy pequeña para generar cashback.')
      return
    }
    const lines = [
      `Compra de ${formatMoney(p)}${u > 0 ? `; usa ${formatMoney(u)} de saldo` : ''}.`,
      `Cobra ${formatMoney(o.toPayCents)} al cliente.`,
      o.earnedCents > 0 ? `Gana ${formatMoney(o.earnedCents)} de cashback.` : 'Esta compra no genera cashback.',
      `Saldo final: ${formatMoney(balance - u + o.earnedCents)}.`,
      ...(recentMin !== null ? [`Atención: hace ${recentMin} min ya se registró otra compra en esta tarjeta.`] : []),
    ]
    if (!(await ask({ title: 'Registrar compra', message: lines.join(' '), confirmLabel: 'Registrar' }))) return
    setBusy(true)
    try {
      const res = await api('/api/admin/loyalty/operate', {
        method: 'POST', token,
        body: JSON.stringify({ code: scannedCode, requestId, op: 'purchase', amount: p / 100, ...(u > 0 ? { useBalance: u / 100 } : {}) }),
      })
      setDone({ toPay: res.operation.toPayCents ?? o.toPayCents, earned: res.operation.earnedCents, used: res.operation.usedCents, left: res.card.balanceCents })
      onUpdated(res.card)
      setPurchase(''); setUseBalance('')
      setRequestId(crypto.randomUUID())
    } catch (e: any) {
      setError(e?.message ?? 'No se pudo registrar la compra')
      if (definitive(e)) setRequestId(crypto.randomUUID())
    } finally { setBusy(false) }
  }

  return (
    <div className="bg-white rounded-xl border border-gray-100 p-5 text-center">
      <div className="text-3xl mb-2" aria-hidden="true">💰</div>
      <h3 className="font-bold text-gray-800">{result.card.customerName}</h3>
      <p className="text-xs text-gray-400">{result.programName ?? 'Cashback'} · {formatPercentBp(cfg.percentBp)} de cada compra</p>
      <p className="text-xs uppercase tracking-wide text-gray-500 mt-3">Saldo</p>
      <p className="text-4xl font-bold text-gray-900" data-testid="cashback-balance">{formatMoney(balance)}</p>
      <BalanceExpiry expiresAt={result.card.expiresAt} />
      {result.card.status !== 'active' && <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm">Esta tarjeta no está activa; no se puede registrar la compra.</p>}
      {spendOnly && !hideSpendOnlyNote && result.card.status === 'active' && <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm">{CASHBACK_SPEND_ONLY}</p>}
      {recentMin !== null && (
        <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm" role="status">
          Hace {recentMin} min ya se registró una compra en esta tarjeta. Revisa que no sea la misma.
        </p>
      )}
      {done && (
        <div className="mt-3 bg-green-50 text-green-800 rounded-lg px-3 py-2 text-sm font-medium space-y-0.5" role="status">
          <p>✅ Compra registrada. Cobra {formatMoney(done.toPay)} al cliente.</p>
          {done.earned > 0 && <p>Cashback ganado: {formatMoney(done.earned)}</p>}
          <p>Saldo: {formatMoney(done.left)}</p>
        </div>
      )}
      {result.card.status === 'active' && !canSpend && (
        <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm">Para registrar una compra, escanea el QR de su tarjeta. Con el número de celular solo se puede consultar.</p>
      )}
      {canSpend && (
        <div className="mt-4 text-left space-y-3">
          <MoneyField label="Total de la compra" value={purchase} onChange={(v) => { setPurchase(v); setError('') }} hint={`Máximo por operación: ${formatMoney(max)}${cfg.minPurchaseCents > 0 ? ` · mínimo para cashback: ${formatMoney(cfg.minPurchaseCents)}` : ''}`} />
          <MoneyField label="Saldo que usa (opcional)" value={useBalance} onChange={(v) => { setUseBalance(v); setError('') }} />
          <button type="button" onClick={() => p && p > 0 && setUseBalance((Math.min(balance, p) / 100).toFixed(2))} disabled={busy || balance <= 0 || !p} className={`${secondaryBtn} w-full`}>
            Usar saldo disponible ({formatMoney(Math.min(balance, p ?? balance))})
          </button>
          {outcome && (
            <p className="text-sm text-gray-700 bg-gray-50 rounded-lg px-3 py-2" data-testid="cashback-preview">
              Cobrar <strong>{formatMoney(outcome.toPayCents)}</strong> · Gana <strong>{formatMoney(outcome.earnedCents)}</strong> de cashback
            </p>
          )}
          <button type="button" onClick={register} disabled={busy || !purchase.trim()} className={`${primaryBtn} w-full`}>
            {busy ? 'Registrando…' : 'Registrar compra'}
          </button>
          {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2" role="alert">{error}</p>}
          <p className="text-xs text-gray-400">{cashbackNotice(pos)}</p>
        </div>
      )}
      {dialog}
    </div>
  )
}
