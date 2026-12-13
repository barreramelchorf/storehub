'use client'
/**
 * The ONE card search of Lealtad (.kiro/specs/loyalty-search.md): used by the scanner tab, the POS loyalty window and the
 * cashier's Cards tab. By name or phone, live (300 ms after the last key, no Enter), cancelling the search before. It only
 * finds cards: what to do with one (stamp, add to a sale, hand it over) comes from `renderAction`. Finding a card never
 * redeems or spends: that is only with the QR.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api } from '@/lib/api'
import { createLiveSearch, type LiveSearchState } from '@/lib/live-search'
import { parseCardSearchText, formatMoney, isMoneyType, couponState, discountExpired, COUPON_STATE_LABELS } from '@storehub/schemas'

export interface CardSearchResult {
  id: string
  customerName: string
  phoneLast4: string | null
  status: 'active' | 'blocked' | 'voided' | string
  points: number
  balanceCents: number | null
  usesLeft: number | null
  expiresAt: string | null
  program: { id: string; name: string; cardType: string; active: boolean } | null
  /** Short reason the card cannot be handed over ("Cupón usado", "Bloqueada"…), or null. */
  delivery: string | null
}

/** Stamps, coupon and discount cards of an inactive program cannot be stamped or added to a sale (the server answers 409). */
export function programUsable(card: Pick<CardSearchResult, 'program'>): boolean {
  if (!card.program) return false
  return card.program.active || isMoneyType(card.program.cardType)
}

export const BALANCE_HIDDEN = 'Saldo: se ve al escanear el QR'

/** Gift and cashback card whose balance the server did not send: the screen offers no "Ver saldo" for it. */
export function balanceHidden(card: Pick<CardSearchResult, 'balanceCents' | 'program'>): boolean {
  return isMoneyType(card.program?.cardType) && card.balanceCents == null
}

export function cardSummary(m: CardSearchResult): string {
  const type = m.program?.cardType
  // The server gives no balance by name or phone to users without loyalty.manage (null): it is seen when scanning the QR.
  if (isMoneyType(type)) return m.balanceCents == null ? BALANCE_HIDDEN : `Saldo ${formatMoney(m.balanceCents)}`
  if (type === 'discount') return discountExpired(m) ? 'Descuento vencido' : 'Descuento vigente'
  if (type === 'coupon') return `Cupón ${COUPON_STATE_LABELS[couponState(m)].toLowerCase()}`
  return `${m.points} pts`
}

const TOO_MANY = 'Hiciste muchas búsquedas seguidas. Espera unos minutos e intenta de nuevo.'
function errorMessage(err: any): string {
  // The API's rate limiter answers in English ("Too Many Requests"); the search guard's text is already Spanish.
  if (err?.status === 429) return err.message && err.message !== 'Too Many Requests' ? err.message : TOO_MANY
  return err?.message && err.status && err.status < 500 ? err.message : 'No se pudo buscar. Intenta de nuevo.'
}

export function CardSearch({ token, renderAction, includeInactive = false, autoFocus = false, label = 'Nombre o celular', hint, emptyText }: {
  token: string
  /** What the screen does with a result. `disabled` is true while the list belongs to an older text. */
  renderAction: (card: CardSearchResult, ctx: { disabled: boolean }) => ReactNode
  /** Also list blocked and voided cards (Cards tab); the scanner and the POS only want active ones. */
  includeInactive?: boolean
  autoFocus?: boolean
  label?: string
  hint?: string
  emptyText?: string
}) {
  const [text, setText] = useState('')
  const [state, setState] = useState<LiveSearchState<CardSearchResult>>({ status: 'idle', items: [], stale: false, message: null })
  const tokenRef = useRef(token)
  tokenRef.current = token

  const search = useMemo(() => createLiveSearch<CardSearchResult>({
    fetcher: async (q, signal) => {
      const res = await api(`/api/admin/loyalty/cards/search?q=${encodeURIComponent(q)}${includeInactive ? '&inactive=1' : ''}`, { token: tokenRef.current, signal })
      return res.items ?? []
    },
    problem: (q) => { const p = parseCardSearchText(q); return p.kind === 'error' ? p.message : null },
    errorMessage,
    onChange: setState,
  }), [includeInactive])
  useEffect(() => () => search.dispose(), [search])

  const noResults = state.status === 'done' && state.items.length === 0
  return (
    <div>
      <label className="block text-sm font-medium text-gray-700 mb-1" htmlFor="card-search-input">{label}</label>
      {hint && <p className="text-xs text-gray-400 mb-2">{hint}</p>}
      <input
        id="card-search-input" data-testid="card-search-input" type="text" autoComplete="off" autoCapitalize="none" spellCheck={false}
        autoFocus={autoFocus} maxLength={60} value={text}
        onChange={(e) => { setText(e.target.value); search.setText(e.target.value) }}
        placeholder="Ej. María López o 55 1234 5678"
        className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-gray-400"
      />
      <div aria-live="polite" className="mt-2 space-y-2">
        {state.status === 'hint' && <p className="text-xs text-gray-400" data-testid="card-search-hint">{state.message}</p>}
        {state.status === 'loading' && state.items.length === 0 && <p className="text-xs text-gray-400">Buscando…</p>}
        {state.status === 'error' && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2" data-testid="card-search-error">{state.message}</p>}
        {noResults && <p className="text-sm text-gray-500" data-testid="card-search-empty">{emptyText ?? 'No hay ninguna tarjeta activa con ese nombre o celular.'}</p>}
        {state.items.length > 0 && (state.status === 'done' || state.status === 'loading') && (
          <ul className={`space-y-2 ${state.stale ? 'opacity-60' : ''}`} data-testid="card-search-results">
            {state.items.map((m) => (
              <li key={m.id} className="flex items-center justify-between gap-2 border border-gray-100 rounded-lg p-3" data-testid="card-search-result">
                <div className="min-w-0">
                  <p className="font-medium text-gray-800 truncate">{m.customerName}</p>
                  <p className="text-xs text-gray-400">
                    {m.phoneLast4 && <span data-testid="card-search-phone">····{m.phoneLast4} · </span>}
                    {m.program?.name ? `${m.program.name} · ` : ''}{cardSummary(m)}
                    {m.status === 'blocked' && <span className="ml-1 text-red-600 font-medium">· Bloqueada</span>}
                    {m.status === 'voided' && <span className="ml-1 text-red-600 font-medium">· Anulada</span>}
                    {m.program && !m.program.active && <span className="ml-1 text-amber-600 font-medium">· Programa inactivo</span>}
                  </p>
                </div>
                <div className="shrink-0">{renderAction(m, { disabled: state.stale })}</div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
