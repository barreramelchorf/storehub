'use client'
import { useEffect, useRef, useState } from 'react'
import { useParams } from 'next/navigation'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { getAuthStore } from '@/lib/store'
import { api } from '@/lib/api'
import { LIVE_SEARCH_DEBOUNCE_MS } from '@/lib/live-search'
import { QrScanner } from './QrScanner'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { PassPreview } from './PassPreview'
import { LogoUploader } from '@/components/LogoUploader'
import { HandoffModal } from './HandoffModal'
import { CardSearch, programUsable, balanceHidden, type CardSearchResult } from './CardSearch'
import { CouponScanPanel, DiscountScanPanel, IssueDiscountCardModal } from './CouponUi'
import { ExpiryApplySection, EXPIRY_LEGAL_WARNING } from './ExpiryUi'
import { NearbySection } from './NearbyUi'
import { useConfirmDialog } from '@/components/ConfirmDialog'
import { GiftScanPanel, CashbackScanPanel, SellGiftCardModal, BalanceActionModal, VoidWithBalanceModal, cashNotice, cashbackNotice, type BalanceAction } from './MoneyCardUi'
import { formatMoney, parseMoneyToCents, parsePercentToBp, formatPercentBp, cashbackConfigOf, giftConfigOf, couponConfigOf, couponState, cardDeliveryProblem, handoffNeedsManager, formatShortDate, COUPON_STATE_LABELS, discountConfigOf, discountText, discountExpired, isMoneyType, cardTypeOf, CARD_TYPE_LABELS, IMPLEMENTED_CARD_TYPES, defaultNotificationsFor, notificationVariablesFor, type CardType, loyaltyAddonsOf, storeProductsOf, cardTypeAllowed, programCreationProblem, type LoyaltyAddons } from '@storehub/schemas'
import { normalizeMxPhone, normalizeMemberCode, MAX_STAMPS, DEFAULT_STAMP_COLORS, STAMP_ICONS, DEFAULT_STAMP_ICON, getStampIcon,
  resolveNotifications, resolveNoticeSendHour, DEFAULT_NOTICE_SEND_HOUR, renderNotification, NOTIFICATION_VARIABLES, NOTIFICATION_MESSAGE_MAX,
  resolveNearby, nearbyMessageProblem,
  type LoyaltyNotifications, type NotificationContext } from '@storehub/schemas'
import { PageHeader } from '@/components/admin/PageHeader'
import { Tabs } from '@/components/admin/Tabs'

type Tab = 'program' | 'cards' | 'scanner' | 'campaigns'

export default function LoyaltyAdminPage() {
  const params = useParams()
  const slug = params.slug as string
  const token = getAuthStore(slug)(s => s.token)
  const [tab, setTab] = useState<Tab>('scanner')

  if (!token) return null

  // Cashiers only have loyalty.scan: the scanner (add a visit, find by name or phone) and the Cards tab reduced to the
  // search and "Entregar tarjeta"; the card list, campaigns and program settings need loyalty.manage (admin/manager).
  const canManage = (() => {
    try {
      const payload = token.split('.')[1]
      const perms: string[] = JSON.parse(atob(payload + '='.repeat((4 - payload.length % 4) % 4))).permissions ?? []
      return perms.includes('loyalty.manage')
    } catch { return false }
  })()
  const allTabs: { key: Tab; label: string; icon: string }[] = [
    { key: 'scanner', label: 'Escáner', icon: '📷' },
    { key: 'cards', label: 'Tarjetas', icon: '🎟️' },
    { key: 'campaigns', label: 'Campañas', icon: '📣' },
    { key: 'program', label: 'Programa', icon: '⚙️' },
  ]
  // Cashiers get the scanner and a Cards tab with only the search and "Entregar tarjeta" (the server enforces it too).
  const tabs = canManage ? allTabs : allTabs.filter(t => t.key === 'scanner' || t.key === 'cards')
  const current: Tab = canManage ? tab : (tab === 'cards' ? 'cards' : 'scanner')

  return (
    // The title and the tabs have ONE width on every tab (they used to jump from 3xl to 5xl on "Programa"); each tab keeps its
    // own reading width below them. On a phone the container is narrower than both, so nothing changes there.
    <div className="max-w-5xl" data-testid="loyalty-page">
      <PageHeader title="Lealtad" subtitle="Programa de tarjetas en Apple Wallet y Google Wallet." />
      <div className="mb-6">
        <Tabs label="Sección de lealtad" value={current} onChange={setTab} items={tabs} />
      </div>

      {/* Every tab uses the same width as the title and the tabs above (Fernando, 2026-12-19: narrower cards looked inconsistent). */}
      <div data-testid="loyalty-tab-content">
        {current === 'scanner' && <ScannerTab token={token} />}
        {current === 'cards' && (canManage ? <CardsTab token={token} /> : <CashierCardsTab token={token} />)}
        {canManage && current === 'campaigns' && <CampaignsTab token={token} />}
        {canManage && current === 'program' && <ProgramTab token={token} />}
      </div>
    </div>
  )
}

// ─── Scanner tab ─────────────────────────────────────────────────────────────
function ScannerTab({ token }: { token: string }) {
  const [scanning, setScanning] = useState(false)
  const [result, setResult] = useState<any>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // Changing the key empties the search box (after a card was picked or a QR was read).
  const [searchKey, setSearchKey] = useState(0)
  // Prize redemption: only with the code read from the card's QR (never after a phone lookup).
  const [scannedCode, setScannedCode] = useState<string | null>(null)
  const [redeemRequestId, setRedeemRequestId] = useState<string | null>(null) // set while confirming
  const [redeeming, setRedeeming] = useState(false)
  const [redeemed, setRedeemed] = useState<string | null>(null)

  // action 'earn' = the cashier chose "Sumar visita" on a card with a prize (a visit OR a redemption, never both).
  async function handleScan(cardId: string, via: 'qr' | 'phone' = 'qr', action: 'auto' | 'earn' = 'auto') {
    if (busy) return
    setBusy(true)
    setScanning(false)
    setError(null)
    setRedeemRequestId(null)
    setRedeemed(null)
    try {
      const res = await api('/api/admin/loyalty/scan', {
        method: 'POST', token, body: JSON.stringify({ cardId, via, action }),
      })
      setResult(res)
      setScannedCode(via === 'qr' ? cardId : null)
      setSearchKey((k) => k + 1)
    } catch (err: any) {
      setError(err.message ?? 'No se pudo registrar el escaneo')
    } finally {
      setBusy(false)
    }
  }

  async function confirmRedeem() {
    if (!scannedCode || !redeemRequestId || redeeming) return
    setRedeeming(true)
    setError(null)
    try {
      // Same requestId on a retry: the server answers with the first redemption instead of redeeming twice.
      const res = await api('/api/admin/loyalty/redeem', {
        method: 'POST', token, body: JSON.stringify({ code: scannedCode, requestId: redeemRequestId }),
      })
      setResult((prev: any) => ({ ...prev, card: res.card, reward: res.reward, reachedReward: res.reward?.available > 0 }))
      setRedeemed(res.redeemed?.description ?? 'Premio')
      setRedeemRequestId(null)
    } catch (err: any) {
      setError(err.message ?? 'No se pudo canjear el premio')
      if (err?.status && err.status < 500) setRedeemRequestId(null) // definitive answer: close the confirmation
    } finally {
      setRedeeming(false)
    }
  }

  return (
    <div className="space-y-4">
      {!scanning && (
        <button onClick={() => { setScanning(true); setResult(null); setError(null) }}
          className="w-full bg-gray-900 text-white rounded-xl py-3 font-medium hover:bg-gray-800">
          📷 Iniciar escáner
        </button>
      )}
      {scanning && (
        <div className="bg-white rounded-xl border border-gray-100 p-4">
          <QrScanner active={scanning} onScan={handleScan} />
          <button onClick={() => setScanning(false)} className="w-full mt-3 text-sm text-gray-500 hover:text-gray-700">
            Cancelar
          </button>
        </div>
      )}

      <div className="bg-white rounded-xl border border-gray-100 p-4">
        <p className="text-sm font-medium text-gray-700 mb-1">¿No trae su teléfono?</p>
        <CardSearch key={searchKey} token={token} label="Busca la tarjeta por nombre o celular"
          hint="Escribe al menos 3 letras del nombre o 4 dígitos del celular."
          renderAction={(m, { disabled }) => !programUsable(m) ? (
            <span className="text-xs text-gray-400">Programa inactivo</span>
          ) : balanceHidden(m) ? (
            // Gift/cashback balance: the cashier sees it (and charges) by scanning the QR, not from a name search.
            <span className="text-xs text-gray-400 text-right block max-w-[8rem]" data-testid="scan-qr-for-balance">Escanea su QR</span>
          ) : (
            <button onClick={() => handleScan(m.id, 'phone')} disabled={busy || disabled}
              className="text-sm bg-green-600 text-white rounded-lg px-3 py-1.5 hover:bg-green-700 disabled:opacity-50">
              {isMoneyType(m.program?.cardType) ? 'Ver saldo' : m.program?.cardType === 'coupon' ? 'Ver cupón' : m.program?.cardType === 'discount' ? 'Ver descuento' : 'Registrar visita'}
            </button>
          )} />
      </div>

      {busy && <p className="text-center text-gray-500">Registrando…</p>}
      {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</p>}

      {result?.needsInput && result.cardType === 'gift' && (
        <GiftScanPanel key={result.card.id} token={token} result={result} scannedCode={scannedCode}
          onUpdated={(card) => setResult((prev: any) => ({ ...prev, card: { ...prev.card, ...card } }))} />
      )}
      {result?.needsInput && result.cardType === 'discount' && (
        <DiscountScanPanel key={result.card.id} token={token} result={result} scannedCode={scannedCode}
          onUpdated={(card) => setResult((prev: any) => ({ ...prev, card: { ...prev.card, ...card }, recent: null }))} />
      )}
      {result?.needsInput && result.cardType === 'coupon' && (
        <CouponScanPanel key={result.card.id} token={token} result={result} scannedCode={scannedCode}
          onUpdated={(card) => setResult((prev: any) => ({ ...prev, card: { ...prev.card, ...card } }))} />
      )}
      {result?.needsInput && result.cardType === 'cashback' && (
        <CashbackScanPanel key={result.card.id} token={token} result={result} scannedCode={scannedCode}
          onUpdated={(card) => setResult((prev: any) => ({ ...prev, card: { ...prev.card, ...card }, recent: null }))} />
      )}
      {result && !result.needsInput && (
        <div className="bg-white rounded-xl border border-gray-100 p-5 text-center">
          <div className="text-3xl mb-2">{result.needsChoice ? '🎁' : result.alreadyScannedToday ? '🕐' : '✅'}</div>
          <h3 className="font-bold text-gray-800">{result.card.customerName}</h3>
          {result.needsChoice ? (
            <p className="text-green-700 text-sm mt-1">{redeemed ? 'Premio canjeado; no se sumó visita' : 'Tiene premio: canjéalo o suma la visita'}</p>
          ) : result.alreadyScannedToday ? (
            <p className="text-amber-600 text-sm mt-1">{result.message ?? 'Ya se registró una visita hoy'}</p>
          ) : (
            <p className="text-green-600 text-sm mt-1">+{result.earned} punto(s)</p>
          )}
          <p className="text-2xl font-bold text-gray-900 mt-3">{result.card.points} pts</p>
          {redeemed && (
            <p className="mt-3 bg-green-50 text-green-800 rounded-lg px-3 py-2 text-sm font-medium" role="status">
              🎁 Premio entregado: {redeemed}
            </p>
          )}
          {/* Redeem only when this scan added no visit (prize choice or daily cap reached): one or the other. */}
          {result.earned === 0 && result.reward?.available > 0 && (
            <RedeemBox
              reward={result.reward}
              customerName={result.card.customerName}
              scannedCode={scannedCode}
              confirming={!!redeemRequestId}
              redeeming={redeeming}
              onStart={() => { setError(null); setRedeemRequestId(crypto.randomUUID()) }}
              onCancel={() => setRedeemRequestId(null)}
              onConfirm={confirmRedeem}
            />
          )}
          {result.needsChoice && !redeemed && !redeemRequestId && scannedCode && (
            <button onClick={() => handleScan(scannedCode, 'qr', 'earn')} disabled={busy}
              className="mt-2 w-full bg-white border border-gray-300 text-gray-800 rounded-xl py-3 font-medium hover:bg-gray-50 disabled:opacity-50">
              ➕ Sumar visita y guardar el premio
            </button>
          )}
          {result.earned > 0 && result.reward?.available > 0 && (
            <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm" role="status">
              {result.prizeEarnedNow ? '🎉 ¡Completó su tarjeta! ' : '🎁 '}
              {nextVisitPrizeText(result.reward, scannedCode)}
            </p>
          )}
          {!(result.reward?.available > 0) && !redeemed && result.pointsToReward > 0 && (
            <p className="text-gray-400 text-sm mt-2">Le faltan {result.pointsToReward} pts para la recompensa</p>
          )}
        </div>
      )}
    </div>
  )
}

/** After a visit: the prize is redeemed from the next scan of the card's QR, never in the same visit. */
function nextVisitPrizeText(reward: { description: string | null; available: number }, scannedCode: string | null) {
  const prize = reward.description || 'su premio'
  const what = reward.available === 1 ? `Tiene 1 premio (${prize})` : `Tiene ${reward.available} premios (${prize})`
  if (scannedCode && !normalizeMemberCode(scannedCode)) {
    return `${what}. Para canjearlo, su tarjeta debe actualizarse con "Recuperar tarjeta" en la página de registro.`
  }
  return `${what}. Podrá canjearlo en su próxima visita mostrando el QR de su tarjeta.`
}

/**
 * Prize redemption in the scanner result. Only offered when the card was read from its QR: a phone lookup is not
 * enough to give a product away. Cards whose QR still holds the card id (old passes) must update the pass first.
 */
function RedeemBox({ reward, customerName, scannedCode, confirming, redeeming, onStart, onCancel, onConfirm }: {
  reward: { description: string | null; threshold: number | null; available: number }
  customerName: string
  scannedCode: string | null
  confirming: boolean
  redeeming: boolean
  onStart: () => void
  onCancel: () => void
  onConfirm: () => void
}) {
  const prize = reward.description || 'Premio'
  const count = reward.available === 1 ? '1 disponible' : `${reward.available} disponibles`
  const prizes = reward.available === 1 ? '1 premio disponible' : `${reward.available} premios disponibles`
  if (!scannedCode) {
    return (
      <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm">
        🎁 Tiene {prizes}. Para canjearlo, escanea el QR de su tarjeta.
      </p>
    )
  }
  if (!normalizeMemberCode(scannedCode)) {
    return (
      <p className="mt-3 bg-amber-50 text-amber-800 rounded-lg px-3 py-2 text-sm">
        🎁 Tiene {prizes}, pero su tarjeta es de una versión anterior y no se puede canjear. Pide al cliente que la
        actualice con &quot;Recuperar tarjeta&quot; en la página de registro.
      </p>
    )
  }
  if (!confirming) {
    return (
      <button onClick={onStart}
        className="mt-3 w-full bg-green-600 text-white rounded-xl py-3 font-medium hover:bg-green-700">
        🎁 Canjear: {prize} ({count})
      </button>
    )
  }
  return (
    <div className="mt-3 border border-green-200 bg-green-50 rounded-xl p-3 text-left">
      <p className="text-sm text-green-900">
        ¿Entregar <strong>{prize}</strong> a {customerName}? Se descontarán {reward.threshold} sellos y no se puede deshacer.
      </p>
      <div className="flex gap-2 mt-3">
        <button onClick={onConfirm} disabled={redeeming}
          className="flex-1 bg-green-600 text-white rounded-lg py-2 text-sm font-medium hover:bg-green-700 disabled:opacity-50">
          {redeeming ? 'Canjeando…' : 'Confirmar canje'}
        </button>
        <button onClick={onCancel} disabled={redeeming}
          className="flex-1 bg-white border border-gray-200 text-gray-700 rounded-lg py-2 text-sm hover:bg-gray-50 disabled:opacity-50">
          Cancelar
        </button>
      </div>
    </div>
  )
}

// ─── Install state (where the customer has the card) ─────────────────────────
type InstallInfo = { installed: 'yes' | 'no' | 'unknown'; iphone: boolean; android: boolean; appleDevices: number } | undefined

function installLabel(i: InstallInfo) {
  if (!i) return '—'
  return i.installed === 'yes' ? 'Sí' : i.installed === 'no' ? 'No' : 'Por confirmar'
}
function systemLabel(i: InstallInfo) {
  if (!i || i.installed !== 'yes') return '—'
  const parts = []
  if (i.iphone) parts.push(`iPhone${i.appleDevices > 1 ? ` (${i.appleDevices} dispositivos)` : ''}`)
  if (i.android) parts.push('Android')
  return parts.join(' y ')
}
function InstallBadges({ install }: { install: InstallInfo }) {
  if (!install) return null
  const badge = 'inline-block mt-1 mr-1 text-xs rounded-full px-2 py-0.5'
  if (install.installed === 'unknown') return <span className={`${badge} bg-gray-100 text-gray-500`}>por confirmar</span>
  if (install.installed === 'no') return <span className={`${badge} bg-gray-100 text-gray-500`}>sin instalar</span>
  return (
    <>
      {install.iphone && <span className={`${badge} bg-gray-900 text-white`}>iPhone</span>}
      {install.android && <span className={`${badge} bg-green-50 text-green-700`}>Android</span>}
    </>
  )
}

// ─── Cards tab ───────────────────────────────────────────────────────────────
const TX_TYPE_LABEL: Record<string, string> = { earn: 'Visita', redeem: 'Canje', adjust: 'Ajuste', topup: 'Carga', spend: 'Cobro con saldo', reversal: 'Reversa', cashback: 'Cashback', coupon_use: 'Cupón', discount_use: 'Descuento', expire: 'Vencimiento' }
const CARD_STATUS_LABEL: Record<string, { text: string; style: string }> = {
  active: { text: 'Activa', style: 'bg-green-50 text-green-700' },
  blocked: { text: 'Bloqueada', style: 'bg-amber-50 text-amber-700' },
  voided: { text: 'Anulada', style: 'bg-red-50 text-red-600' },
}
const MONTHS_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']

/** "14 de marzo de 1990", or "14 de marzo (sin año)". Parsed by hand: `new Date('YYYY-MM-DD')` shifts a day in some time zones. */
function formatBirthday(birthDate: string | null, yearUnknown: boolean): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(birthDate ?? '')
  if (!m) return '—'
  const day = Number(m[3])
  const month = MONTHS_ES[Number(m[2]) - 1]
  if (!month) return '—'
  return yearUnknown ? `${day} de ${month} (sin año)` : `${day} de ${month} de ${m[1]}`
}
function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' })
}

/** Customer detail: card data, installed-pass info, movement history (paginated) and the card actions. */
function CardDetail({ token, cardId, onClose, onHandOff, onVoid, onBlock, onUnblock, onMoney }: {
  token: string; cardId: string; onClose: () => void
  onHandOff: (c: any) => void; onVoid: (c: any) => void; onBlock: (c: any) => void; onUnblock: (c: any) => void
  onMoney: (a: BalanceAction) => void
}) {
  const [page, setPage] = useState(1)
  const { data: card, isLoading, isError, isFetching } = useQuery({
    queryKey: ['loyalty-card', cardId, page],
    queryFn: () => api(`/api/admin/loyalty/cards/${cardId}?page=${page}&pageSize=${TX_PAGE_SIZE}`, { token }),
    placeholderData: (prev: any) => prev,
  })
  const { data: tenantInfo } = useQuery({ queryKey: ['tenant-config'], queryFn: () => api('/api/public/info', { token }) })
  const addons = loyaltyAddonsOf(tenantInfo?.config)
  const tx = card?.transactions
  const totalPages = tx ? Math.max(1, Math.ceil(tx.total / tx.pageSize)) : 1
  const status = card ? (CARD_STATUS_LABEL[card.status] ?? CARD_STATUS_LABEL.active) : null
  const active = card?.status === 'active'
  const money = isMoneyType(card?.program?.cardType)
  const canTopUp = card?.program?.cardType === 'gift' && card?.program?.active !== false && cardTypeAllowed('gift', addons)
  const coupon = card?.program?.cardType === 'coupon'
  const discount = card?.program?.cardType === 'discount'
  const canCorrect = money && (card?.status === 'active' || card?.status === 'blocked')
  const reversed = new Set<string>((tx?.items ?? []).filter((t: any) => t.reversesTxId).map((t: any) => t.reversesTxId))
  const Row = ({ label, children }: { label: string; children: React.ReactNode }) => (
    <div className="flex justify-between gap-4 py-1.5 text-sm border-b border-gray-50 last:border-0">
      <dt className="text-gray-500">{label}</dt>
      <dd className="text-gray-900 text-right break-all">{children}</dd>
    </div>
  )

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-start sm:items-center justify-center p-4 overflow-y-auto" role="dialog" aria-modal="true" aria-label="Detalle del cliente" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl p-5 sm:p-6 my-auto" onClick={(e) => e.stopPropagation()}>
        {isLoading && <p className="text-gray-500">Cargando…</p>}
        {isError && (
          <div>
            <p className="text-red-600 text-sm">No se pudo cargar el detalle de este cliente.</p>
            <button onClick={onClose} className="mt-4 text-sm text-gray-500 hover:text-gray-700">Cerrar</button>
          </div>
        )}
        {card && status && (
          <>
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-lg font-bold text-gray-900">{card.customerName}</h3>
                <span className={`inline-block mt-1 text-xs rounded-full px-2 py-0.5 ${status.style}`}>{status.text}</span>
              </div>
              <button onClick={onClose} className="text-sm text-gray-500 hover:text-gray-700">Cerrar</button>
            </div>

            <dl className="mt-4 grid grid-cols-1 sm:grid-cols-2 sm:gap-x-8">
              <div>
                <Row label="Correo">{card.customerEmail || '—'}</Row>
                <Row label="Celular">{card.customerPhone || '—'}</Row>
                <Row label="Cumpleaños">{formatBirthday(card.birthDate, card.birthYearUnknown)}</Row>
                <Row label="Código de miembro"><span className="font-mono">{card.memberCode}</span></Row>
                <Row label="Tarjeta instalada">{installLabel(card.install)}</Row>
                <Row label="Sistema">{systemLabel(card.install)}</Row>
              </div>
              <div>
                <Row label="Programa">{card.program?.name ?? '—'}</Row>
                {discount ? (
                  <>
                    <Row label="Descuento"><span data-testid="card-discount-state">{discountExpired(card) ? 'Vencido' : 'Vigente'}</span></Row>
                    <Row label="Vence">{card.expiresAt ? formatShortDate(card.expiresAt, TZ) : 'Sin vencimiento'}</Row>
                    <Row label="Usos registrados">{card.totalVisits}</Row>
                    <Row label="Fecha de alta">{formatDateTime(card.createdAt)}</Row>
                    <Row label="Último uso">{formatDateTime(card.lastScanAt)}</Row>
                  </>
                ) : coupon ? (
                  <>
                    <Row label="Cupón"><span data-testid="card-coupon-state">{COUPON_STATE_LABELS[couponState(card)]}</span></Row>
                    <Row label="Usos disponibles">{card.usesLeft ?? 0}</Row>
                    <Row label="Vence">{card.expiresAt ? formatShortDate(card.expiresAt, TZ) : 'Sin vencimiento'}</Row>
                    <Row label="Fecha de alta">{formatDateTime(card.createdAt)}</Row>
                    <Row label="Último uso">{formatDateTime(card.lastScanAt)}</Row>
                  </>
                ) : money ? (
                  <>
                    <Row label="Saldo"><span className="font-bold" data-testid="card-balance">{formatMoney(card.balanceCents ?? 0)}</span></Row>
                    <Row label="Vence el saldo"><span data-testid="card-balance-expiry">{card.expiresAt ? `${new Date(card.expiresAt).getTime() < Date.now() ? 'Venció el' : ''} ${formatShortDate(card.expiresAt, TZ)}`.trim() : 'No vence'}</span></Row>
                    <Row label="Fecha de alta">{formatDateTime(card.createdAt)}</Row>
                    <Row label="Último movimiento">{formatDateTime(card.lastScanAt)}</Row>
                  </>
                ) : (
                  <>
                    <Row label="Puntos">{card.points}</Row>
                    <Row label="Premios disponibles">{card.prizesAvailable}</Row>
                    <Row label="Visitas">{card.totalVisits}</Row>
                    <Row label="Fecha de alta">{formatDateTime(card.createdAt)}</Row>
                    <Row label="Última visita">{formatDateTime(card.lastScanAt)}</Row>
                  </>
                )}
              </div>
            </dl>

            <div className="mt-4 flex flex-wrap gap-2">
              {money && active && (
                <>
                  {canTopUp && <button onClick={() => onMoney({ kind: 'topup', card })} className="text-sm text-white bg-green-700 hover:bg-green-800 transition-colors rounded-lg px-3 min-h-[40px]">Recargar</button>}
                  <button onClick={() => onMoney({ kind: 'adjust', card })} className="text-sm text-gray-700 hover:bg-gray-50 transition-colors border border-gray-200 rounded-lg px-3 min-h-[40px]">Ajustar saldo</button>
                </>
              )}
              {active && (
                <>
                  {/* Same rule as the server (cardDeliveryProblem): a used/expired coupon or an expired discount is not delivered again. */}
                  {(() => {
                    const problem = cardDeliveryProblem(card, card.program?.cardType, { timeZone: TZ })
                    return problem
                      ? <p className="text-sm text-gray-500 self-center" data-testid="handoff-blocked">{problem.staff}</p>
                      : <button onClick={() => onHandOff(card)} className="text-sm text-white bg-gray-900 hover:bg-gray-800 transition-colors rounded-lg px-3 py-1.5">Entregar tarjeta</button>
                  })()}
                  <button onClick={() => onVoid(card)} className="text-sm text-gray-500 hover:text-red-500 transition-colors border border-gray-200 rounded-lg px-3 py-1.5">Anular</button>
                  <button onClick={() => onBlock(card)} className="text-sm text-gray-500 hover:text-amber-600 transition-colors border border-gray-200 rounded-lg px-3 py-1.5">Bloquear</button>
                </>
              )}
              {card.status === 'blocked' && (
                <button onClick={() => onUnblock(card)} className="text-sm text-gray-500 hover:text-green-700 transition-colors border border-gray-200 rounded-lg px-3 py-1.5">Desbloquear</button>
              )}
            </div>

            <h4 className="mt-6 mb-2 text-sm font-semibold text-gray-900">Historial de movimientos</h4>
            {tx.total === 0 ? (
              <p className="text-sm text-gray-400 py-4 text-center">Todavía no hay movimientos.</p>
            ) : (
              <div className={`overflow-x-auto ${isFetching ? 'opacity-60' : ''}`}>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-gray-500 border-b border-gray-100">
                      <th className="py-1.5 pr-3 font-medium">Fecha</th>
                      <th className="py-1.5 pr-3 font-medium">Tipo</th>
                      <th className="py-1.5 pr-3 font-medium text-right">{money ? 'Monto' : coupon ? 'Usos' : discount ? 'Compra' : 'Puntos'}</th>
                      <th className="py-1.5 pr-3 font-medium text-right">{discount ? 'Ahorro' : 'Saldo'}</th>
                      <th className="py-1.5 pr-3 font-medium">Hecho por</th>
                      <th className="py-1.5 font-medium">Nota</th>
                      {(canCorrect || coupon) && <th className="py-1.5 pl-3 font-medium"><span className="sr-only">Acciones</span></th>}
                    </tr>
                  </thead>
                  <tbody>
                    {tx.items.map((t: any) => {
                      const migrated = t.type === 'adjust' && /migraci[oó]n|importad/i.test(t.note ?? '')
                      return (
                        <tr key={t.id} className="border-b border-gray-50 align-top">
                          <td className="py-1.5 pr-3 whitespace-nowrap text-gray-700">{formatDateTime(t.createdAt)}</td>
                          <td className="py-1.5 pr-3 whitespace-nowrap">{migrated ? 'Migración' : (TX_TYPE_LABEL[t.type] ?? t.type)}</td>
                          {discount ? (
                            <>
                              <td className="py-1.5 pr-3 text-right whitespace-nowrap text-gray-700">{t.purchaseCents != null ? formatMoney(t.purchaseCents) : '—'}</td>
                              <td className="py-1.5 pr-3 text-right whitespace-nowrap text-gray-700">{t.type === 'discount_use' && t.amountCents != null ? formatMoney(t.amountCents) : '—'}</td>
                            </>
                          ) : t.amountCents != null ? (
                            <>
                              <td className={`py-1.5 pr-3 text-right whitespace-nowrap font-medium ${t.amountCents < 0 ? 'text-red-600' : t.amountCents > 0 ? 'text-green-700' : 'text-gray-500'}`}>
                                {t.amountCents > 0 ? `+${formatMoney(t.amountCents)}` : formatMoney(t.amountCents)}
                              </td>
                              <td className="py-1.5 pr-3 text-right whitespace-nowrap text-gray-700">{t.balanceAfterCents != null ? formatMoney(t.balanceAfterCents) : '—'}</td>
                            </>
                          ) : (
                            <>
                              <td className={`py-1.5 pr-3 text-right whitespace-nowrap font-medium ${t.points < 0 ? 'text-red-600' : t.points > 0 ? 'text-green-700' : 'text-gray-500'}`}>
                                {t.points > 0 ? `+${t.points}` : t.points}
                              </td>
                              <td className="py-1.5 pr-3 text-right whitespace-nowrap text-gray-700">{t.balanceAfter}</td>
                            </>
                          )}
                          <td className="py-1.5 pr-3 text-gray-700">{t.performedByName ?? 'Sistema'}</td>
                          <td className="py-1.5 text-gray-500">{t.note || '—'}</td>
                          {coupon && (
                            <td className="py-1.5 pl-3 text-right">
                              {t.type === 'coupon_use' && !reversed.has(t.id) && (card.status === 'active' || card.status === 'blocked') && (
                                <button onClick={() => onMoney({ kind: 'reverse', card, tx: { id: t.id, type: t.type, amountCents: 0 } })}
                                  className="text-xs text-gray-500 hover:text-red-600 border border-gray-200 rounded-lg px-2.5 min-h-[40px]">Devolver uso</button>
                              )}
                            </td>
                          )}
                          {canCorrect && (
                            <td className="py-1.5 pl-3 text-right">
                              {(t.type === 'topup' || t.type === 'cashback' || t.type === 'spend') && !reversed.has(t.id) && (
                                <button onClick={() => onMoney({ kind: 'reverse', card, tx: { id: t.id, type: t.type, amountCents: t.amountCents } })}
                                  className="text-xs text-gray-500 hover:text-red-600 border border-gray-200 rounded-lg px-2.5 min-h-[40px]">Revertir</button>
                              )}
                            </td>
                          )}
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {tx.total > tx.pageSize && (
              <div className="mt-3 flex items-center justify-between text-sm">
                <button onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page <= 1}
                  className="border border-gray-200 rounded-lg px-3 py-1 text-gray-600 disabled:opacity-40">Anterior</button>
                <span className="text-gray-500">Página {page} de {totalPages} · {tx.total} movimientos</span>
                <button onClick={() => setPage((p) => Math.min(totalPages, p + 1))} disabled={page >= totalPages}
                  className="border border-gray-200 rounded-lg px-3 py-1 text-gray-600 disabled:opacity-40">Siguiente</button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

const TX_PAGE_SIZE = 20

/**
 * Cards tab for a cashier (loyalty.scan only): just the search and "Entregar tarjeta". No customer list, no email, no
 * block/void/adjust/top-up/sell buttons; the server rejects those with 403 anyway. Gift and cashback cards (their QR is
 * bearer value) can only be handed over by an administrator or manager.
 */
function CashierCardsTab({ token }: { token: string }) {
  const [toHandOff, setToHandOff] = useState<CardSearchResult | null>(null)
  return (
    <div className="bg-white rounded-xl border border-gray-100 p-4">
      <p className="text-sm text-gray-500 mb-3">Busca al cliente y entrégale su tarjeta para Apple Wallet o Google Wallet.</p>
      <CardSearch token={token} includeInactive label="Nombre o celular del cliente"
        hint="Escribe al menos 3 letras del nombre o 4 dígitos del celular."
        emptyText="No hay ninguna tarjeta con ese nombre o celular."
        renderAction={(m, { disabled }) => m.delivery ? (
          <span className="text-xs text-gray-400" data-testid="handoff-unavailable">{m.delivery}</span>
        ) : handoffNeedsManager(m.program?.cardType) ? (
          <span className="text-xs text-gray-400 text-right block max-w-[9rem]" data-testid="handoff-manager-only">Solo administrador o gerente</span>
        ) : (
          <button onClick={() => setToHandOff(m)} disabled={disabled}
            className="text-sm bg-gray-900 text-white rounded-lg px-3 py-1.5 hover:bg-gray-800 disabled:opacity-50">
            Entregar tarjeta
          </button>
        )} />
      {toHandOff && <HandoffModal token={token} card={toHandOff} onClose={() => setToHandOff(null)} />}
    </div>
  )
}

function CardsTab({ token }: { token: string }) {
  const qc = useQueryClient()
  // Live search in the list: the server is asked 300 ms after the last key (not on every key); the previous list stays
  // on screen meanwhile. React Query keys the answers by text, so a late answer never replaces a newer one.
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  useEffect(() => { const t = setTimeout(() => setSearch(searchInput.trim()), LIVE_SEARCH_DEBOUNCE_MS); return () => clearTimeout(t) }, [searchInput])
  const [programFilter, setProgramFilter] = useState('')
  const [installedFilter, setInstalledFilter] = useState('')
  const [toVoid, setToVoid] = useState<any | null>(null)
  const [toBlock, setToBlock] = useState<any | null>(null)
  const [toUnblock, setToUnblock] = useState<any | null>(null)
  const [toHandOff, setToHandOff] = useState<any | null>(null)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [selling, setSelling] = useState(false)
  const [moneyAction, setMoneyAction] = useState<BalanceAction | null>(null)
  const [toVoidWithBalance, setToVoidWithBalance] = useState<any | null>(null)
  const { data: programs } = useQuery({
    queryKey: ['loyalty-programs'],
    queryFn: () => api('/api/admin/loyalty/programs', { token }),
  })
  const multiple = (programs?.length ?? 0) > 1
  const { data: tenantInfo } = useQuery({ queryKey: ['tenant-config'], queryFn: () => api('/api/public/info', { token }) })
  const addons = loyaltyAddonsOf(tenantInfo?.config)
  // D14: without the types add-on nothing new is sold or handed out.
  const giftPrograms = (programs ?? []).filter((p: any) => p.cardType === 'gift' && p.active && addons.cardTypes)
  const discountPrograms = (programs ?? []).filter((p: any) => p.cardType === 'discount' && p.active && addons.cardTypes)
  const [issuingDiscount, setIssuingDiscount] = useState(false)
  // A card with money cannot be voided with a plain confirmation: the administrator says what happens to the balance.
  const askVoid = (c: any) => ((c.balanceCents ?? 0) > 0 ? setToVoidWithBalance(c) : setToVoid(c))
  const refreshCards = () => { qc.invalidateQueries({ queryKey: ['loyalty-cards'] }); qc.invalidateQueries({ queryKey: ['loyalty-card'] }) }
  const { data, isLoading } = useQuery({
    queryKey: ['loyalty-cards', search, programFilter, installedFilter],
    placeholderData: (prev: any) => prev,
    queryFn: () => api(`/api/admin/loyalty/cards?search=${encodeURIComponent(search)}${programFilter ? `&program=${programFilter}` : ''}${installedFilter ? `&installed=${installedFilter}` : ''}`, { token }),
  })

  const voidCard = useMutation({
    mutationFn: (id: string) => api(`/api/admin/loyalty/cards/${id}/void`, { method: 'POST', token }),
    onSuccess: () => { setToVoid(null); qc.invalidateQueries({ queryKey: ['loyalty-cards'] }); qc.invalidateQueries({ queryKey: ['loyalty-card'] }) },
  })

  const blockCard = useMutation({
    mutationFn: (id: string) => api(`/api/admin/loyalty/cards/${id}/block`, { method: 'POST', token }),
    onSuccess: () => { setToBlock(null); qc.invalidateQueries({ queryKey: ['loyalty-cards'] }); qc.invalidateQueries({ queryKey: ['loyalty-card'] }) },
  })

  const unblockCard = useMutation({
    mutationFn: (id: string) => api(`/api/admin/loyalty/cards/${id}/unblock`, { method: 'POST', token }),
    onSuccess: () => { setToUnblock(null); qc.invalidateQueries({ queryKey: ['loyalty-cards'] }); qc.invalidateQueries({ queryKey: ['loyalty-card'] }) },
  })

  return (
    <div>
      {(giftPrograms.length > 0 || discountPrograms.length > 0) && (
        <div className="flex flex-col sm:flex-row gap-2 mb-3">
          {giftPrograms.length > 0 && (
            <button onClick={() => setSelling(true)} className="w-full sm:w-auto min-h-[44px] bg-gray-900 text-white rounded-lg px-4 text-sm font-medium hover:bg-gray-800">
              🎁 Vender tarjeta de regalo
            </button>
          )}
          {discountPrograms.length > 0 && (
            <button onClick={() => setIssuingDiscount(true)} className="w-full sm:w-auto min-h-[44px] bg-gray-900 text-white rounded-lg px-4 text-sm font-medium hover:bg-gray-800">
              🏷️ Entregar tarjeta de descuento
            </button>
          )}
        </div>
      )}
      <div className="flex flex-col sm:flex-row gap-2 mb-4">
        <input
          type="text" value={searchInput} onChange={(e) => setSearchInput(e.target.value)} data-testid="cards-list-search"
          placeholder="Buscar por nombre, correo o teléfono…"
          className="flex-1 border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-gray-400"
        />
        {multiple && (
          <select
            value={programFilter} onChange={(e) => setProgramFilter(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-gray-400 sm:w-56">
            <option value="">Todos los programas</option>
            {programs.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        )}
        <select
          value={installedFilter} onChange={(e) => setInstalledFilter(e.target.value)} aria-label="Filtrar por instalación"
          className="border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-gray-400 sm:w-48">
          <option value="">Todas</option>
          <option value="yes">Instaladas</option>
          <option value="no">Sin instalar</option>
        </select>
      </div>
      {isLoading && <p className="text-gray-500">Cargando…</p>}
      {data?.items?.length === 0 && <p className="text-gray-400 text-center py-8">No hay tarjetas{installedFilter === 'yes' ? ' instaladas' : installedFilter === 'no' ? ' sin instalar' : ''}{programFilter ? ' en este programa' : ''}.</p>}
      <div className="space-y-2">
        {data?.items?.map((c: any) => {
          const voided = c.status === 'voided'
          const blocked = c.status === 'blocked'
          return (
          <div key={c.id}
            role="button" tabIndex={0} aria-label={`Ver detalle de ${c.customerName}`}
            onClick={() => setDetailId(c.id)}
            onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setDetailId(c.id) } }}
            className={`rounded-xl border p-4 flex items-center justify-between cursor-pointer hover:border-gray-300 transition-colors ${voided || blocked ? 'bg-gray-50 border-gray-200 opacity-70' : 'bg-white border-gray-100'}`}>
            <div>
              <p className="font-medium text-gray-800">
                {c.customerName}
                {voided && <span className="ml-2 text-xs bg-red-50 text-red-600 rounded-full px-2 py-0.5 align-middle">anulada</span>}
                {blocked && <span className="ml-2 text-xs bg-amber-50 text-amber-700 rounded-full px-2 py-0.5 align-middle">bloqueado</span>}
              </p>
              <p className="text-sm text-gray-400">{c.customerPhone || c.customerEmail || '—'}</p>
              <InstallBadges install={c.install} />
              {multiple && c.program?.name && (
                <span className="inline-block mt-1 text-xs bg-gray-100 text-gray-600 rounded-full px-2 py-0.5">
                  🎟️ {c.program.name}
                </span>
              )}
            </div>
            <div className="flex items-center gap-3">
              <div className="text-right">
                {c.program?.cardType === 'discount' ? (
                  <>
                    <p className="font-bold text-gray-900">{discountExpired(c) ? 'Vencido' : 'Vigente'}</p>
                    <p className="text-xs text-gray-400">{c.totalVisits} usos</p>
                  </>
                ) : c.program?.cardType === 'coupon' ? (
                  <>
                    <p className="font-bold text-gray-900">{COUPON_STATE_LABELS[couponState(c)]}</p>
                    <p className="text-xs text-gray-400">cupón</p>
                  </>
                ) : isMoneyType(c.program?.cardType) ? (
                  <>
                    <p className="font-bold text-gray-900">{formatMoney(c.balanceCents ?? 0)}</p>
                    <p className="text-xs text-gray-400">saldo</p>
                  </>
                ) : (
                  <>
                    <p className="font-bold text-gray-900">{c.points} pts</p>
                    <p className="text-xs text-gray-400">{c.totalVisits} visitas</p>
                  </>
                )}
              </div>
              <div className="flex flex-col gap-1" onClick={(e) => e.stopPropagation()}>
                {!voided && !blocked && (
                  <>
                    {cardDeliveryProblem(c, c.program?.cardType, { timeZone: TZ })
                      ? <span className="text-xs text-gray-500 text-center" data-testid="handoff-blocked" title={cardDeliveryProblem(c, c.program?.cardType, { timeZone: TZ })?.staff}>{cardDeliveryProblem(c, c.program?.cardType, { timeZone: TZ })?.short}</span>
                      : <button
                          onClick={() => setToHandOff(c)}
                          title="Muestra un QR para que el cliente agregue su tarjeta a su celular aquí mismo"
                          className="text-xs text-white bg-gray-900 hover:bg-gray-800 transition-colors rounded-lg px-2.5 py-1">
                          Entregar tarjeta
                        </button>}
                    <button
                      onClick={() => askVoid(c)}
                      title="Anular tarjeta: invalida el pase; el cliente puede registrarse de nuevo"
                      className="text-xs text-gray-400 hover:text-red-500 transition-colors border border-gray-200 rounded-lg px-2.5 py-1">
                      Anular
                    </button>
                    <button
                      onClick={() => setToBlock(c)}
                      title="Bloquear cliente: invalida el pase y no podrá volver a registrarse"
                      className="text-xs text-gray-400 hover:text-amber-600 transition-colors border border-gray-200 rounded-lg px-2.5 py-1">
                      Bloquear
                    </button>
                  </>
                )}
                {blocked && (
                  <button
                    onClick={() => setToUnblock(c)}
                    className="text-xs text-gray-500 hover:text-green-700 transition-colors border border-gray-200 rounded-lg px-2.5 py-1">
                    Desbloquear
                  </button>
                )}
              </div>
            </div>
          </div>
          )
        })}
      </div>

      {detailId && (
        <CardDetail
          token={token} cardId={detailId} onClose={() => setDetailId(null)}
          onHandOff={setToHandOff} onVoid={askVoid} onBlock={setToBlock} onUnblock={setToUnblock} onMoney={setMoneyAction}
        />
      )}

      {selling && (
        <SellGiftCardModal token={token} programs={giftPrograms} onClose={() => setSelling(false)}
          onSold={(card) => { setSelling(false); refreshCards(); setToHandOff(card) }} />
      )}
      {issuingDiscount && (
        <IssueDiscountCardModal token={token} programs={discountPrograms} onClose={() => setIssuingDiscount(false)}
          onIssued={(card) => { setIssuingDiscount(false); refreshCards(); setToHandOff(card) }} />
      )}
      {moneyAction && (
        <BalanceActionModal token={token} action={moneyAction} onClose={() => setMoneyAction(null)}
          onDone={() => { setMoneyAction(null); refreshCards() }} />
      )}
      {toVoidWithBalance && (
        <VoidWithBalanceModal token={token} card={toVoidWithBalance} onClose={() => setToVoidWithBalance(null)}
          onDone={() => { setToVoidWithBalance(null); refreshCards() }} />
      )}

      {toHandOff && <HandoffModal token={token} card={toHandOff} onClose={() => setToHandOff(null)} />}

      <ConfirmDialog
        open={!!toVoid}
        title="Anular tarjeta"
        message={`¿Anular la tarjeta de ${toVoid?.customerName}? Su pase quedará invalidado en su teléfono (Apple/Google Wallet) y no podrá acumular más puntos. La tarjeta se conserva en el historial. El cliente podrá registrarse de nuevo (sin recibir otra vez los puntos de bienvenida).`}
        confirmLabel="Anular"
        loading={voidCard.isPending}
        onConfirm={() => toVoid && voidCard.mutate(toVoid.id)}
        onCancel={() => setToVoid(null)}
      />

      <ConfirmDialog
        open={!!toBlock}
        title="Bloquear cliente"
        message={blockCard.isError
          ? (blockCard.error as Error).message
          : `¿Bloquear a ${toBlock?.customerName}? Su pase quedará invalidado y NO podrá volver a registrarse en este programa con el mismo correo o celular. Podrás desbloquearlo después.`}
        confirmLabel="Bloquear"
        loading={blockCard.isPending}
        onConfirm={() => toBlock && blockCard.mutate(toBlock.id)}
        onCancel={() => { setToBlock(null); blockCard.reset() }}
      />

      <ConfirmDialog
        open={!!toUnblock}
        title="Desbloquear cliente"
        message={unblockCard.isError
          ? (unblockCard.error as Error).message
          : `¿Desbloquear a ${toUnblock?.customerName}? Su tarjeta volverá a estar activa y podrá acumular puntos otra vez.`}
        confirmLabel="Desbloquear"
        danger={false}
        loading={unblockCard.isPending}
        onConfirm={() => toUnblock && unblockCard.mutate(toUnblock.id)}
        onCancel={() => { setToUnblock(null); unblockCard.reset() }}
      />
    </div>
  )
}

// ─── Campaigns tab ───────────────────────────────────────────────────────────
function CampaignsTab({ token }: { token: string }) {
  const qc = useQueryClient()
  const [message, setMessage] = useState('')
  const [programId, setProgramId] = useState('')
  const { data: campaigns } = useQuery({
    queryKey: ['loyalty-campaigns'],
    queryFn: () => api('/api/admin/loyalty/campaigns', { token }),
    refetchInterval: 5000,
  })
  const { data: programs } = useQuery({
    queryKey: ['loyalty-programs'],
    queryFn: () => api('/api/admin/loyalty/programs', { token }),
  })
  const activePrograms = (programs ?? []).filter((p: any) => p.active)
  // Auto-select when there's exactly one program.
  const effectiveProgramId = programId || (activePrograms.length === 1 ? activePrograms[0].id : '')
  const { data: info } = useQuery({
    queryKey: ['tenant-config'],
    queryFn: () => api('/api/public/info', { token }),
  })
  const selectedProgram = activePrograms.find((p: any) => p.id === effectiveProgramId)
  // Same example card as the notices section, so the preview reads the same way.
  const example = {
    customerName: 'Ana López',
    businessName: info?.config?.meta?.title || info?.name || 'Tu negocio',
    points: Math.max(0, Math.min(selectedProgram?.rewardThreshold || 3, 3)),
    rewardThreshold: selectedProgram?.rewardThreshold || null,
    rewardDescription: selectedProgram?.rewardDescription || null,
  }
  const { data: audience } = useQuery<{ reachable: number; total: number }>({
    queryKey: ['loyalty-campaign-audience', effectiveProgramId],
    queryFn: () => api(`/api/admin/loyalty/campaigns/audience?program=${effectiveProgramId}`, { token }),
    enabled: !!effectiveProgramId,
  })

  const create = useMutation({
    mutationFn: () => api('/api/admin/loyalty/campaigns', { method: 'POST', token, body: JSON.stringify({ message, programId: effectiveProgramId || undefined }) }),
    onSuccess: () => { setMessage(''); qc.invalidateQueries({ queryKey: ['loyalty-campaigns'] }); qc.invalidateQueries({ queryKey: ['loyalty-campaign-audience'] }) },
  })

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-xl border border-gray-100 p-5">
        <h3 className="font-bold text-gray-800 mb-1">Nueva oferta</h3>
        <p className="text-sm text-gray-500 mb-3">
          {audience
            ? <>Se enviará a <strong>{audience.reachable}</strong> de {audience.total} {audience.total === 1 ? 'tarjeta' : 'tarjetas'}: las que están instaladas en un celular.
                {audience.total > audience.reachable ? ` Las otras ${audience.total - audience.reachable} no tienen dónde recibirla; verán la oferta si instalan su tarjeta.` : ''}</>
            : 'Se enviará a las tarjetas instaladas en un celular.'}
          {' '}Llega como notificación discreta en el pase.
        </p>
        {activePrograms.length > 1 && (
          <select
            value={effectiveProgramId} onChange={(e) => setProgramId(e.target.value)}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 mb-3 focus:outline-none focus:ring-2 focus:ring-gray-400">
            <option value="">Elige el programa…</option>
            {activePrograms.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        )}
        <textarea
          value={message} onChange={(e) => setMessage(e.target.value)} maxLength={200} rows={2}
          placeholder="Ej. 2x1 en cafés hoy 🎉"
          className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-gray-400"
        />
        <p className="text-xs text-gray-400 mt-1">
          Puedes usar{' '}
          {NOTIFICATION_VARIABLES.map((v, i) => (
            <span key={v.key} title={v.help}><code className="text-gray-600">{v.key}</code>{i < NOTIFICATION_VARIABLES.length - 1 ? ', ' : '.'}</span>
          ))}{' '}
          Cada cliente recibe su texto: {'{nombre}'} es el primer nombre registrado.
        </p>
        {/\{\w+\}/.test(message) && (
          <p className="text-xs text-gray-400 mt-1">Ejemplo: <span className="text-gray-600">{renderNotification(message, example)}</span></p>
        )}
        <div className="flex items-center justify-between mt-2">
          <span className="text-xs text-gray-400">{message.length}/200</span>
          <button
            onClick={() => create.mutate()} disabled={!message.trim() || !effectiveProgramId || create.isPending}
            className="bg-gray-900 text-white rounded-lg px-4 py-2 text-sm font-medium hover:bg-gray-800 disabled:opacity-50">
            {create.isPending ? 'Enviando…' : 'Enviar oferta'}
          </button>
        </div>
        {create.isError && <p className="text-sm text-red-600 mt-2">{(create.error as Error).message}</p>}
      </div>

      <div>
        <h3 className="font-bold text-gray-800 mb-2">Historial</h3>
        {campaigns?.length === 0 && <p className="text-gray-400 text-center py-6">Sin campañas todavía.</p>}
        <div className="space-y-2">
          {campaigns?.map((c: any) => (
            <div key={c.id} className="bg-white rounded-xl border border-gray-100 p-4">
              <p className="text-gray-800">{c.message}</p>
              <div className="flex items-center justify-between mt-2 text-xs">
                <span className={`rounded-full px-2 py-0.5 font-medium ${statusStyle(c.status)}`}>{statusLabel(c.status)}</span>
                <span className="text-gray-400">{c.sentCount}/{c.targetCount} enviadas</span>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function statusLabel(s: string) {
  return { pending: 'Pendiente', sending: 'Enviando…', sent: 'Enviada', failed: 'Error' }[s] ?? s
}
function statusStyle(s: string) {
  return {
    pending: 'bg-gray-100 text-gray-600', sending: 'bg-blue-50 text-blue-600',
    sent: 'bg-green-50 text-green-700', failed: 'bg-red-50 text-red-600',
  }[s] ?? 'bg-gray-100 text-gray-600'
}

// ─── Program tab ─────────────────────────────────────────────────────────────
function StampIconGlyph({ id, color, className = 'h-5 w-5' }: { id: string; color: string; className?: string }) {
  const icon = getStampIcon(id)
  return (
    <svg viewBox={`0 0 ${icon.viewBox} ${icon.viewBox}`} className={className} aria-hidden="true"
      {...(icon.stroke ? { fill: 'none', stroke: color, strokeWidth: 2.4, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const } : { fill: color })}
      dangerouslySetInnerHTML={{ __html: icon.body }} />
  )
}

/**
 * Compact stamp-icon chooser: a button with the current icon; the full grid opens in a
 * popover (closes on pick, outside click or Esc). Same SVG data the pass uses.
 */
function StampIconPicker({ value, onChange, color, circle }: { value: string; onChange: (id: string) => void; color: string; circle: string }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const currentId = value || DEFAULT_STAMP_ICON
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey) }
  }, [open])
  return (
    <div ref={ref} className="relative">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-haspopup="dialog" aria-expanded={open}
        className="w-full flex items-center gap-2 border border-gray-300 rounded-lg px-2.5 py-1.5 bg-white hover:border-gray-400 text-sm">
        <span className="h-7 w-7 rounded-full flex items-center justify-center shrink-0" style={{ background: circle }}>
          <StampIconGlyph id={currentId} color={color} className="h-4 w-4" />
        </span>
        <span className="flex-1 text-left truncate">{getStampIcon(currentId).label}</span>
        <span className="text-gray-400 text-xs" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div role="dialog" aria-label="Elegir ícono" className="absolute z-30 mt-1 left-0 w-[19rem] max-w-[calc(100vw-3rem)] bg-white border border-gray-200 rounded-xl shadow-lg p-2">
          <div role="radiogroup" aria-label="Ícono de los sellos" className="grid grid-cols-7 gap-1">
            {STAMP_ICONS.map((icon) => {
              const selected = currentId === icon.id
              return (
                <button key={icon.id} type="button" role="radio" aria-checked={selected} title={icon.label} aria-label={icon.label}
                  onClick={() => { onChange(icon.id); setOpen(false) }}
                  className={`aspect-square rounded-lg flex items-center justify-center border-2 ${selected ? 'border-gray-900' : 'border-transparent hover:bg-gray-50'}`}>
                  <span className="h-8 w-8 rounded-full flex items-center justify-center" style={{ background: circle }}>
                    <StampIconGlyph id={icon.id} color={color} className="h-4 w-4" />
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

function ColorField({ label, value, onChange, placeholder, emptyText = 'hereda' }: {
  label: string; value: string; onChange: (v: string) => void; placeholder?: string; emptyText?: string
}) {
  return (
    <div>
      <label className="block text-xs font-medium text-gray-600 mb-1">{label}</label>
      <div className="flex items-center gap-1.5">
        <input
          type="color"
          value={value || placeholder || '#1f2937'}
          onChange={(e) => onChange(e.target.value)}
          className="h-9 w-9 rounded border border-gray-300 cursor-pointer p-0.5"
          aria-label={`${label} color`}
        />
        {value
          ? <button type="button" onClick={() => onChange('')} className="text-xs text-gray-400 hover:text-gray-600" title="Volver a heredar de la marca">limpiar</button>
          : <span className="text-xs text-gray-400">{emptyText}</span>}
      </div>
    </div>
  )
}

function ProgramTab({ token }: { token: string }) {
  const qc = useQueryClient()
  const slug = useParams().slug as string
  const { data: programs, isLoading } = useQuery({
    queryKey: ['loyalty-programs'],
    queryFn: () => api('/api/admin/loyalty/programs', { token }),
  })
  const { data: info } = useQuery({
    queryKey: ['tenant-config'],
    queryFn: () => api('/api/public/info', { token }),
  })
  const addons = loyaltyAddonsOf(info?.config)
  const multiProgram = addons.multiProgram
  // editing: null = list view; 'new' = create form; object = edit that program
  const [editing, setEditing] = useState<any | null>(null)

  if (isLoading) return <p className="text-gray-500">Cargando…</p>

  if (editing !== null) {
    return <ProgramForm token={token} program={editing === 'new' ? null : editing}
      onDone={() => { setEditing(null); qc.invalidateQueries({ queryKey: ['loyalty-programs'] }) }}
      onCancel={() => setEditing(null)} />
  }

  // Can create a new program while some type is still open (D14: types add-on for the types other than stamps,
  // multi-program add-on for a second program of the same type).
  const canCreate = creatableTypes(programs, addons).length > 0
  const typesRemoved = !addons.cardTypes && (programs ?? []).some((p: any) => cardTypeOf(p.cardType) !== 'stamps')

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-sm text-gray-500">
          {multiProgram
            ? 'Puedes tener varios programas (ej. "Café gratis" y "Postre gratis"), cada uno con su propio QR.'
            : addons.cardTypes ? 'Tu plan incluye un programa de cada tipo de tarjeta.' : 'Tu plan incluye un programa de lealtad.'}
        </p>
        {canCreate && (
          <button onClick={() => setEditing('new')} className="bg-gray-900 text-white rounded-lg px-4 py-2 text-sm font-medium hover:bg-gray-800 whitespace-nowrap">
            + Nuevo programa
          </button>
        )}
      </div>

      {!multiProgram && (programs?.length ?? 0) >= 1 && (
        <div className="bg-blue-50 border border-blue-100 rounded-lg px-4 py-3 text-sm text-blue-800">
          💡 ¿Quieres ofrecer varios programas a la vez? El add-on <strong>Múltiples programas</strong> lo habilita. Contáctanos para activarlo.
        </div>
      )}

      {typesRemoved && (
        <div className="bg-amber-50 border border-amber-100 rounded-lg px-4 py-3 text-sm text-amber-800" data-testid="types-addon-removed">
          {TYPES_REMOVED_NOTICE}
        </div>
      )}

      {programs?.length === 0 && <p className="text-gray-400 text-center py-8">Aún no hay programas. Crea el primero.</p>}

      <div className="space-y-2">
        {programs?.map((p: any) => (
          <div key={p.id} className="bg-white rounded-xl border border-gray-100 p-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="font-medium text-gray-800">
                  {p.name}
                  {cardTypeOf(p.cardType) !== 'stamps' && <span className="ml-2 text-xs bg-blue-50 text-blue-700 rounded-full px-2 py-0.5">{CARD_TYPE_LABELS[cardTypeOf(p.cardType)]}</span>}
                  {!p.active && <span className="ml-2 text-xs bg-gray-100 text-gray-500 rounded-full px-2 py-0.5">inactivo</span>}
                </p>
                <p className="text-sm text-gray-400">
                  {cardTypeOf(p.cardType) === 'discount'
                    ? discountSummary(discountConfigOf(p.typeConfig))
                    : cardTypeOf(p.cardType) === 'coupon'
                    ? couponSummary(couponConfigOf(p.typeConfig))
                    : cardTypeOf(p.cardType) === 'cashback'
                    ? `${formatPercentBp(cashbackConfigOf(p.typeConfig).percentBp)} de cada compra · máximo ${formatMoney(cashbackConfigOf(p.typeConfig).maxOperationCents)} por operación`
                    : cardTypeOf(p.cardType) === 'gift'
                    ? `Máximo ${formatMoney(giftConfigOf(p.typeConfig).maxOperationCents)} por operación${giftConfigOf(p.typeConfig).allowTopUp ? '' : ' · sin recargas'}`
                    : <>{p.pointsPerVisit} pt/visita{p.rewardThreshold ? ` · ${p.rewardDescription ?? 'recompensa'} a los ${p.rewardThreshold}` : ''}</>}
                </p>
              </div>
              <button onClick={() => setEditing(p)} className="text-sm text-gray-600 underline">Editar</button>
            </div>
            <div className="flex items-center gap-3 mt-3 pt-3 border-t border-gray-100 text-xs">
              {!cardTypeAllowed(p.cardType, addons) ? (
                <span className="text-amber-700">Sin el add-on de tipos de tarjeta: solo se usa el saldo y los cupones vigentes.</span>
              ) : cardTypeOf(p.cardType) === 'gift' ? (
                <span className="text-gray-500">Estas tarjetas no se registran solas: se venden en la pestaña Tarjetas → «Vender tarjeta de regalo».</span>
              ) : cardTypeOf(p.cardType) === 'discount' && discountConfigOf(p.typeConfig).enrollment === 'staff' ? (
                <span className="text-gray-500">Estas tarjetas las entrega tu negocio: pestaña Tarjetas → «Entregar tarjeta de descuento».</span>
              ) : (
                <>
                <a href={`/t/${slug}/loyalty?program=${p.id}`} target="_blank" rel="noopener noreferrer" className="text-gray-600 underline">Página de registro</a>
                <a href={`/t/${slug}/loyalty-qr?program=${p.id}`} target="_blank" rel="noopener noreferrer" className="text-gray-600 underline">🖨️ Cartel con QR</a>
                </>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

type NotifKey = keyof LoyaltyNotifications
const NOTIFICATION_ROWS: { key: NotifKey; title: string; when: string; scheduled?: boolean }[] = [
  { key: 'earn', title: 'Al comprar', when: 'Cada visita que suma puntos.' },
  { key: 'prize', title: 'Al alcanzar la recompensa', when: 'La visita con la que llega a la meta.' },
  { key: 'redeem', title: 'Al canjear el premio', when: 'Cuando se le entrega su premio en caja.' },
  { key: 'birthday', title: 'Cumpleaños', when: 'El día de su cumpleaños (si lo dio al registrarse).', scheduled: true },
  { key: 'inactive', title: 'Recordatorio de última visita', when: 'Cuando no viene en cierto número de días.', scheduled: true },
  { key: 'expiring', title: 'Antes de que venza el saldo', when: 'Unos días antes de la fecha de vencimiento (solo si el saldo vence).', scheduled: true },
]

/** On/off + editable (prefilled) message per notice, with a live example of the final text. */
function NotificationsSection({ value, onChange, example, sendHour, onSendHourChange, programId, token, cardType }: {
  cardType: CardType
  value: LoyaltyNotifications
  onChange: (v: LoyaltyNotifications) => void
  example: NotificationContext
  sendHour: number
  onSendHourChange: (h: number) => void
  programId: string | null
  token: string
}) {
  const input = 'w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-gray-400'
  const { data: stats } = useQuery<Record<string, Record<string, number>>>({
    queryKey: ['notice-stats', programId],
    queryFn: () => api(`/api/admin/loyalty/programs/${programId}/notice-stats`, { token }),
    enabled: !!programId,
  })
  const patch = (key: NotifKey, p: Record<string, unknown>) => onChange({ ...value, [key]: { ...value[key], ...p } })
  const money = isMoneyType(cardType)
  const defaults = defaultNotificationsFor(cardType)
  const variables = notificationVariablesFor(cardType)
  // Money cards: "earn" is a load and "redeem" a spend; there is no prize notice.
  const rows = (!money ? NOTIFICATION_ROWS.filter((r) => r.key !== 'expiring') : NOTIFICATION_ROWS)
  const typedRows = (cardType === 'discount'
    ? rows.filter((r) => r.key !== 'prize' && r.key !== 'earn').map((r) => r.key === 'redeem' ? { ...r, title: 'Al registrar un uso', when: 'Cada vez que se registra el descuento en caja.' } : r)
    : cardType === 'coupon'
    ? rows.filter((r) => r.key !== 'prize' && r.key !== 'earn').map((r) => r.key === 'redeem' ? { ...r, title: 'Al usar el cupón', when: 'Cuando se usa el cupón en caja.' } : r)
    : money
    ? rows.filter((r) => r.key !== 'prize').map((r) =>
      r.key === 'earn' ? (cardType === 'cashback' ? { ...r, title: 'Al ganar cashback', when: 'Cada compra que genera cashback.' } : { ...r, title: 'Al cargar saldo', when: 'Cuando se carga o se recarga saldo en la tarjeta.' })
        : r.key === 'redeem' ? { ...r, title: 'Al usar saldo', when: 'Cada vez que se usa saldo en caja.' } : r)
    : rows)
  return (
    <section className="bg-white rounded-xl border border-gray-100 p-5 space-y-4">
      <div>
        <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Notificaciones</h4>
        <p className="text-xs text-gray-400 mt-1">
          Llegan a la pantalla del celular con el nombre de tu negocio. Puedes usar{' '}
          {variables.map((v, i) => (
            <span key={v.key} title={v.help}><code className="text-gray-600">{v.key}</code>{i < variables.length - 1 ? ', ' : '.'}</span>
          ))}
        </p>
      </div>
      <label className="flex items-center gap-2 text-sm text-gray-700">
        Hora de envío de cumpleaños y última visita:
        <select value={sendHour} onChange={(e) => onSendHourChange(Number(e.target.value))}
          className="border border-gray-300 rounded-lg px-2 py-1 text-sm">
          {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
        </select>
        <span className="text-xs text-gray-400">hora de la tienda</span>
      </label>
      <p className="text-xs text-gray-400 -mt-2">
        Los avisos salen a partir de esa hora (hora de tu tienda). Si pasan los días de ausencia, el de última visita sale ese día a partir de la hora elegida, no a la hora en que el cliente vino por última vez.
      </p>
      <p className="text-xs text-gray-400 -mt-2">
        Los avisos programados solo llegan a quien tiene la tarjeta instalada en su celular. En Android llegan como mensaje de la tarjeta (Google permite 3 avisos con notificación por tarjeta al día; los demás quedan en la tarjeta sin notificar).
      </p>
      {typedRows.map(({ key, title, when, scheduled }) => {
        const item = value[key]
        const text = item.message.trim() ? item.message : defaults[key].message
        return (
          <div key={key} className="border-t border-gray-100 pt-4 space-y-2">
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-1" checked={item.enabled} onChange={(e) => patch(key, { enabled: e.target.checked })} />
              <span>
                <span className="text-sm font-medium text-gray-700">{title}</span>
                {scheduled && stats?.[key] && (
                  <span className="ml-2 text-[11px] text-gray-400">
                    Últimos 30 días: {stats[key].sent ?? 0} enviados · {stats[key].skipped_not_installed ?? 0} sin tarjeta instalada
                  </span>
                )}
                <span className="block text-xs text-gray-400">{when}</span>
              </span>
            </label>
            {item.enabled && (
              <div className="pl-6 space-y-2">
                {key === 'expiring' && (
                  <label className="flex items-center gap-2 text-sm text-gray-700">
                    Avisar
                    <input type="number" min={1} max={60} value={value.expiring.days} aria-label="Días de aviso antes del vencimiento"
                      onChange={(e) => patch('expiring', { days: Number(e.target.value) || 7 })}
                      className="w-20 border border-gray-300 rounded-lg px-2 py-1 text-sm" />
                    días antes
                  </label>
                )}
                {key === 'inactive' && (
                  <label className="flex items-center gap-2 text-sm text-gray-700">
                    Si no viene en
                    <input type="number" min={7} max={365} value={value.inactive.days}
                      onChange={(e) => patch('inactive', { days: Number(e.target.value) || 30 })}
                      className="w-20 border border-gray-300 rounded-lg px-2 py-1 text-sm" />
                    días
                  </label>
                )}
                <textarea rows={2} maxLength={NOTIFICATION_MESSAGE_MAX} value={item.message}
                  onChange={(e) => patch(key, { message: e.target.value })} className={input} />
                <div className="flex items-start justify-between gap-3 text-xs text-gray-400">
                  <span>Ejemplo: <span className="text-gray-600">{renderNotification(text, example)}</span></span>
                  <button type="button" onClick={() => patch(key, { message: defaults[key].message })}
                    className="shrink-0 hover:text-gray-600">Restablecer</button>
                </div>
              </div>
            )}
          </div>
        )
      })}
    </section>
  )
}

/**
 * Labeled form field. Must live at module level: defined inside ProgramForm, React saw a new
 * component type on every render and remounted the input, losing focus on every keystroke.
 */
function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-sm font-medium text-gray-700 mb-1">{label}</label>
      {children}
      {hint && <p className="text-xs text-gray-400 mt-1">{hint}</p>}
    </div>
  )
}

const TZ = process.env.NEXT_PUBLIC_TIMEZONE ?? 'America/Mexico_City'

/** "10 % de descuento en bebidas · vence 90 días después del registro · las entrega tu negocio". */
function discountSummary(c: ReturnType<typeof discountConfigOf>): string {
  const parts = [discountText(c)]
  if (c.validity.mode === 'days') parts.push(`vence ${c.validity.days} días después del alta`)
  if (c.validity.mode === 'until') parts.push(`hasta el ${formatShortDate(`${c.validity.until}T18:00:00Z`, TZ)}`)
  parts.push(c.enrollment === 'staff' ? 'las entrega tu negocio' : 'registro abierto')
  return parts.join(' · ')
}

/** "2x1 en cafés · 1 uso · vence 30 días después del registro · tope 100". */
function couponSummary(c: ReturnType<typeof couponConfigOf>): string {
  const parts = [c.description, c.uses === 1 ? '1 uso' : `${c.uses} usos`]
  if (c.validity.mode === 'days') parts.push(`vence ${c.validity.days} días después del registro`)
  if (c.validity.mode === 'until') parts.push(`hasta el ${formatShortDate(`${c.validity.until}T18:00:00Z`, TZ)}`)
  if (c.maxCards) parts.push(`tope ${c.maxCards}`)
  return parts.join(' · ')
}

const TYPE_CHOICES: Partial<Record<CardType, { title: string; help: string }>> = {
  stamps: { title: '⭐ Sellos', help: 'Visitas o compras que dan un premio.' },
  discount: { title: '🏷️ Descuento', help: 'Un descuento permanente para quien tiene la tarjeta.' },
  coupon: { title: '🎟️ Cupón', help: 'Una promoción de uno o pocos usos para atraer clientes.' },
  cashback: { title: '💰 Cashback', help: 'Un porcentaje de cada compra regresa como saldo.' },
  gift: { title: '🎁 Tarjeta de regalo', help: 'Saldo prepagado que se regala y se gasta en caja.' },
}

const TYPES_REMOVED_NOTICE = 'Tu tienda ya no tiene el add-on de tipos de tarjeta. Los clientes siguen usando su saldo y sus cupones y descuentos vigentes, pero ya no se venden, recargan ni entregan tarjetas nuevas, y no se da cashback.'

/** Types a new program can have now (D14), given the programs the store already has. */
function creatableTypes(programs: any[] | undefined, addons: LoyaltyAddons): CardType[] {
  const count = (t: CardType) => (programs ?? []).filter((p: any) => cardTypeOf(p.cardType) === t).length
  return IMPLEMENTED_CARD_TYPES.filter((t) => programCreationProblem(t, addons, count(t)) === null)
}

function ProgramForm({ token, program, onDone, onCancel }: { token: string; program: any | null; onDone: () => void; onCancel: () => void }) {
  // The type is chosen when the program is created and never changes (its cards mean something different per type).
  const [newType, setNewType] = useState<CardType>('stamps')
  const cardType: CardType = program ? cardTypeOf(program.cardType) : newType
  const gift = cardType === 'gift'
  const cashback = cardType === 'cashback'
  const couponType = cardType === 'coupon'
  const discountType = cardType === 'discount'
  const money = gift || cashback
  const nonStamps = money || couponType || discountType
  const dsRules = program && discountType ? discountConfigOf(program.typeConfig) : null
  const [dsPercent, setDsPercent] = useState(String((dsRules?.percentBp ?? 1000) / 100))
  const [dsConditions, setDsConditions] = useState(dsRules?.conditions ?? '')
  const [dsMode, setDsMode] = useState<'none' | 'days' | 'until'>(dsRules?.validity.mode ?? 'none')
  const [dsDays, setDsDays] = useState(String(dsRules?.validity.mode === 'days' ? dsRules.validity.days : 365))
  const [dsUntil, setDsUntil] = useState(dsRules?.validity.mode === 'until' ? dsRules.validity.until : '')
  const [dsEnrollment, setDsEnrollment] = useState<'public' | 'staff'>(dsRules?.enrollment ?? 'public')
  const cpRules = program && couponType ? couponConfigOf(program.typeConfig) : null
  const [cpDescription, setCpDescription] = useState(cpRules?.description ?? '')
  const [cpUses, setCpUses] = useState(String(cpRules?.uses ?? 1))
  const [cpMode, setCpMode] = useState<'none' | 'days' | 'until'>(cpRules?.validity.mode ?? 'none')
  const [cpDays, setCpDays] = useState(String(cpRules?.validity.mode === 'days' ? cpRules.validity.days : 30))
  const [cpUntil, setCpUntil] = useState(cpRules?.validity.mode === 'until' ? cpRules.validity.until : '')
  const [cpMax, setCpMax] = useState(cpRules?.maxCards ? String(cpRules.maxCards) : '')
  const giftRules = giftConfigOf(program?.typeConfig)
  const cbRules = program && cashback ? cashbackConfigOf(program.typeConfig) : { percentBp: 500, minPurchaseCents: 0, maxOperationCents: 200_000 }
  const [maxOperation, setMaxOperation] = useState(((cashback ? cbRules.maxOperationCents : giftRules.maxOperationCents) / 100).toFixed(2))
  const [allowTopUp, setAllowTopUp] = useState(giftRules.allowTopUp)
  const [percent, setPercent] = useState(String(cbRules.percentBp / 100))
  // Balance expiry (gift, cashback): '' = never (default), else months after the last load.
  const storedMonths = program ? (cashback ? cashbackConfigOf(program.typeConfig).expiresMonths : gift ? giftRules.expiresMonths : null) : null
  const [expMonths, setExpMonths] = useState(storedMonths ? String(storedMonths) : '')
  const expMonthsN = expMonths === '' ? null : Number(expMonths)
  const { ask: askExpiry, dialog: expiryDialog } = useConfirmDialog()
  const [minPurchase, setMinPurchase] = useState((cbRules.minPurchaseCents / 100).toFixed(2))
  const [current, setCurrent] = useState<any>(program ? {
    name: program.name, active: program.active, pointsPerVisit: program.pointsPerVisit,
    welcomePoints: program.welcomePoints ?? 1,
    maxScansPerDay: program.maxScansPerDay ?? 1,
    rewardThreshold: program.rewardThreshold ?? '', rewardDescription: program.rewardDescription ?? '',
    branding: program.branding ?? {},
    notifications: resolveNotifications(program.notifications, cardTypeOf(program.cardType)),
    sendHour: resolveNoticeSendHour(program.notifications),
    nearby: (({ enabled, message }) => ({ enabled, message }))(resolveNearby(program.notifications)),
  } : { name: '', active: true, pointsPerVisit: 1, welcomePoints: 1, maxScansPerDay: 1, rewardThreshold: '', rewardDescription: '', branding: {},
    notifications: resolveNotifications({}), sendHour: DEFAULT_NOTICE_SEND_HOUR, nearby: { enabled: false, message: '' } })
  const set = (patch: any) => setCurrent({ ...current, ...patch })
  const pickType = (t: CardType) => { setNewType(t); set({ notifications: resolveNotifications({}, t) }) }
  const maxOperationCents = parseMoneyToCents(maxOperation)
  const percentBp = parsePercentToBp(percent)
  const minPurchaseCents = parseMoneyToCents(minPurchase)
  const cpUsesN = Number(cpUses), cpDaysN = Number(cpDays), cpMaxN = cpMax.trim() === '' ? null : Number(cpMax)
  const couponProblem = !couponType ? null
    : !cpDescription.trim() ? 'Escribe qué da el cupón.'
    : !Number.isInteger(cpUsesN) || cpUsesN < 1 || cpUsesN > 10 ? 'Los usos van de 1 a 10.'
    : cpMode === 'days' && (!Number.isInteger(cpDaysN) || cpDaysN < 1 || cpDaysN > 3650) ? 'Los días de vigencia van de 1 a 3650.'
    : cpMode === 'until' && !/^\d{4}-\d{2}-\d{2}$/.test(cpUntil) ? 'Elige la fecha en que termina la promoción.'
    : cpMaxN !== null && (!Number.isInteger(cpMaxN) || cpMaxN < 1) ? 'El tope de cupones debe ser un número entero mayor a 0, o déjalo vacío.'
    : null
  const dsBp = parsePercentToBp(dsPercent)
  const dsDaysN = Number(dsDays)
  const discountProblem = !discountType ? null
    : dsBp === null || dsBp < 1 || dsBp > 10000 ? 'Escribe un descuento de 0.01 a 100 %.'
    : dsMode === 'days' && (!Number.isInteger(dsDaysN) || dsDaysN < 1 || dsDaysN > 3650) ? 'Los días de vigencia van de 1 a 3650.'
    : dsMode === 'until' && !/^\d{4}-\d{2}-\d{2}$/.test(dsUntil) ? 'Elige la fecha en que termina.'
    : null
  // Store branding (for color inheritance in the preview). Same query key as the
  // admin layout, so it is normally already cached.
  const { data: info } = useQuery({
    queryKey: ['tenant-config'],
    queryFn: () => api('/api/public/info', { token }),
  })
  const thr = current.rewardThreshold === '' ? 0 : Number(current.rewardThreshold) || 0
  // Example card of "Cerca del local". The pass writes the store name (tenants.name), so the preview does too.
  const nearbyExample = {
    customerName: 'Ana López',
    businessName: info?.name || info?.config?.meta?.title || 'Tu negocio',
    points: Math.max(0, Math.min(thr || 3, 3)),
    rewardThreshold: thr || null,
    rewardDescription: current.rewardDescription || null,
    cardType, balanceCents: 25000,
    discountText: discountText({ percentBp: dsBp ?? 1000, conditions: dsConditions.trim() }),
    couponDescription: cpDescription.trim() || 'Tu cupón', usesLeft: Math.max(1, cpUsesN || 1),
    expiresText: couponType ? (cpMode === 'none' ? null : '31 dic 2026') : discountType ? (dsMode === 'none' ? null : '31 dic 2026') : null,
  }
  const nearbyProblem = program && current.nearby.enabled && current.nearby.message.trim() ? nearbyMessageProblem(current.nearby.message.trim(), cardType, nearbyExample) : null
  const giftInvalid = !!nearbyProblem || !!discountProblem || money && (maxOperationCents === null || maxOperationCents < 100)
    || (cashback && (percentBp === null || percentBp < 1 || percentBp > 10000 || minPurchaseCents === null))
    || !!couponProblem

  const posOn = storeProductsOf(info?.config).pos
  // D14: a new program only offers the types the store can create now (add-ons and the programs it already has).
  const { data: allPrograms } = useQuery({ queryKey: ['loyalty-programs'], queryFn: () => api('/api/admin/loyalty/programs', { token }), enabled: !program })
  const allowedTypes = program ? [] : creatableTypes(allPrograms, loyaltyAddonsOf(info?.config))
  const allowedKey = allowedTypes.join()
  useEffect(() => {
    if (!program && allowedTypes.length > 0 && !allowedTypes.includes(newType)) pickType(allowedTypes[0])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowedKey, program])
  const preview = (
    <PassPreview
      businessName={info?.config?.meta?.title || info?.name || ''}
      programName={current.name}
      programBranding={current.branding ?? {}}
      tenantBranding={info?.config?.branding ?? {}}
      cardType={cardType}
      sampleBalanceCents={25000}
      cashbackPercentBp={cashback ? (percentBp ?? undefined) : undefined}
      couponDescription={couponType ? (cpDescription.trim() || 'Tu cupón') : undefined}
      discountPercentBp={discountType ? (dsBp ?? undefined) : undefined}
      discountConditions={discountType ? dsConditions.trim() : undefined}
      couponUses={couponType ? (cpUsesN || 1) : undefined}
      samplePoints={Number(current.welcomePoints) || 0}
      rewardThreshold={current.rewardThreshold === '' ? null : Number(current.rewardThreshold) || null}
      rewardDescription={current.rewardDescription === '' ? null : current.rewardDescription}
    />
  )

  const save = useMutation({
    mutationFn: (confirmExpiry?: boolean) => api(
      program ? `/api/admin/loyalty/programs/${program.id}` : '/api/admin/loyalty/programs',
      {
        method: program ? 'PUT' : 'POST', token,
        body: JSON.stringify({
          name: current.name,
          active: current.active,
          pointsPerVisit: Number(current.pointsPerVisit) || 1,
          welcomePoints: Number(current.welcomePoints) || 0,
          maxScansPerDay: Number(current.maxScansPerDay) || 0,
          rewardThreshold: current.rewardThreshold === '' ? null : Number(current.rewardThreshold),
          rewardDescription: current.rewardDescription === '' ? null : current.rewardDescription,
          branding: current.branding ?? {},
          // "Cerca del local": only existing programs send it (the point is store-wide and the server keeps it).
          notifications: { ...current.notifications, sendHour: current.sendHour, ...(program ? { nearby: { enabled: current.nearby.enabled, message: current.nearby.message.trim() } } : {}) },
          cardType,
          ...(gift ? { typeConfig: { maxOperationCents: maxOperationCents ?? 500000, allowTopUp, expiresMonths: expMonthsN } } : {}),
          ...(cashback ? { typeConfig: { percentBp: percentBp ?? 500, minPurchaseCents: minPurchaseCents ?? 0, maxOperationCents: maxOperationCents ?? 200000, expiresMonths: expMonthsN } } : {}),
          ...(confirmExpiry ? { confirmExpiryChange: true } : {}),
          ...(discountType ? { typeConfig: {
            percentBp: dsBp ?? 1000, conditions: dsConditions.trim(), enrollment: dsEnrollment,
            validity: dsMode === 'days' ? { mode: 'days', days: dsDaysN } : dsMode === 'until' ? { mode: 'until', until: dsUntil } : { mode: 'none' },
          } } : {}),
          ...(couponType ? { typeConfig: {
            description: cpDescription.trim(), uses: cpUsesN, maxCards: cpMaxN,
            validity: cpMode === 'days' ? { mode: 'days', days: cpDaysN } : cpMode === 'until' ? { mode: 'until', until: cpUntil } : { mode: 'none' },
          } } : {}),
        }),
      },
    ),
    onSuccess: onDone,
    // Activating / shortening the expiry of a program whose customers have money: the server asks for an explicit OK.
    onError: async (e: any) => {
      if (e?.code !== 'EXPIRY_CONFIRMATION') return
      const ok = await askExpiry({ title: 'Vencimiento del saldo', message: `${EXPIRY_LEGAL_WARNING} La regla aplica al saldo que se cargue desde ahora; para las tarjetas que ya tienen saldo usa «Vencer el saldo de tarjetas ya entregadas».`, confirmLabel: 'Guardar de todos modos', danger: true })
      if (ok) save.mutate(true)
    },
  })

  const showStamps = thr >= 1 && thr <= MAX_STAMPS
  const brand = (patch: Record<string, string | undefined>) => set({ branding: { ...current.branding, ...patch } })
  const input = 'w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-gray-400'

  return (
    <div className="grid lg:grid-cols-[minmax(0,1fr)_320px] gap-6 items-start">
      <div className="space-y-4 min-w-0">
        <div className="flex items-center justify-between">
          <h3 className="font-bold text-gray-800">{program ? 'Editar programa' : 'Nuevo programa'}</h3>
          <button onClick={onCancel} className="text-sm text-gray-500 hover:text-gray-700">← Volver</button>
        </div>

        {/* Rules */}
        <section className="bg-white rounded-xl border border-gray-100 p-5 space-y-4">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Reglas</h4>
          {!program && allowedTypes.length > 1 && (
            <div>
              <p className="text-sm font-medium text-gray-700 mb-2">Tipo de tarjeta</p>
              <div role="radiogroup" aria-label="Tipo de tarjeta" className="grid sm:grid-cols-2 gap-2">
                {allowedTypes.map((t) => (
                  <button key={t} type="button" role="radio" aria-checked={newType === t} onClick={() => pickType(t)}
                    className={`text-left min-h-[44px] rounded-lg border px-3 py-2 text-sm ${newType === t ? 'border-gray-900 bg-gray-50 font-medium' : 'border-gray-200 text-gray-600 hover:bg-gray-50'}`}>
                    {TYPE_CHOICES[t]?.title}
                    <span className="block text-xs font-normal text-gray-400">{TYPE_CHOICES[t]?.help}</span>
                  </button>
                ))}
              </div>
              <p className="text-xs text-gray-400 mt-1">El tipo no se puede cambiar después.</p>
            </div>
          )}
          {program && cardType !== 'stamps' && <p className="text-xs text-gray-500">Tipo: <strong>{CARD_TYPE_LABELS[cardType]}</strong> (no se puede cambiar).</p>}
          <Field label="Nombre del programa">
            <input type="text" value={current.name} onChange={(e) => set({ name: e.target.value })} placeholder={gift ? 'Ej. Tarjeta de regalo' : cashback ? 'Ej. Cashback' : couponType ? 'Ej. Cupón de bienvenida' : discountType ? 'Ej. Descuento para socios' : 'Ej. Puntos del Café'} className={input} />
          </Field>
          {discountType && (
            <div className="grid sm:grid-cols-2 gap-4">
              <Field label="Descuento (%)" hint="Ej. 10 o 12.5. El cajero lo aplica en la cuenta.">
                <div className="relative">
                  <input type="text" inputMode="decimal" value={dsPercent} onChange={(e) => setDsPercent(e.target.value)} aria-label="Porcentaje de descuento" className={`${input} pr-8`} />
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400" aria-hidden="true">%</span>
                </div>
              </Field>
              <Field label="Condición (opcional)" hint="Se muestra junto al descuento. Ej. «en bebidas». Máximo 60 caracteres.">
                <input type="text" value={dsConditions} maxLength={60} onChange={(e) => setDsConditions(e.target.value)} placeholder="Ej. en bebidas" aria-label="Condición del descuento" className={input} />
              </Field>
              <div className="sm:col-span-2">
                <p className="text-sm font-medium text-gray-700 mb-1">Quién recibe la tarjeta</p>
                <div role="radiogroup" aria-label="Quién recibe la tarjeta" className="grid sm:grid-cols-2 gap-2">
                  {([['public', 'Cualquier cliente que se registre', 'Con el QR y la página de registro, como los sellos.'], ['staff', 'Solo a quien se la entregues', 'Desde Tarjetas → «Entregar tarjeta de descuento» (empleados, socios, clientes VIP).']] as const).map(([k, l, h]) => (
                    <button key={k} type="button" role="radio" aria-checked={dsEnrollment === k} onClick={() => setDsEnrollment(k)}
                      className={`text-left min-h-[44px] rounded-lg border px-3 py-2 text-sm ${dsEnrollment === k ? 'border-gray-900 bg-gray-50 font-medium' : 'border-gray-200 text-gray-600 hover:bg-gray-50'}`}>
                      {l}<span className="block text-xs font-normal text-gray-400">{h}</span>
                    </button>
                  ))}
                </div>
              </div>
              <div className="sm:col-span-2">
                <p className="text-sm font-medium text-gray-700 mb-1">Vigencia</p>
                <div role="radiogroup" aria-label="Vigencia del descuento" className="grid sm:grid-cols-3 gap-2">
                  {([['none', 'Sin vencimiento'], ['days', 'Días desde el alta'], ['until', 'Hasta una fecha']] as const).map(([k, l]) => (
                    <button key={k} type="button" role="radio" aria-checked={dsMode === k} onClick={() => setDsMode(k)}
                      className={`min-h-[44px] rounded-lg border px-3 text-sm ${dsMode === k ? 'border-gray-900 bg-gray-50 font-medium' : 'border-gray-200 text-gray-600 hover:bg-gray-50'}`}>{l}</button>
                  ))}
                </div>
                {dsMode === 'days' && (
                  <label className="mt-2 flex items-center gap-2 text-sm text-gray-700">
                    Vence
                    <input type="number" min={1} max={3650} value={dsDays} onChange={(e) => setDsDays(e.target.value)} aria-label="Días de vigencia del descuento" className="w-24 border border-gray-300 rounded-lg px-2 min-h-[40px] text-sm" />
                    días después de entregar la tarjeta.
                  </label>
                )}
                {dsMode === 'until' && (
                  <label className="mt-2 flex items-center gap-2 text-sm text-gray-700">
                    Último día:
                    <input type="date" value={dsUntil} onChange={(e) => setDsUntil(e.target.value)} aria-label="Último día del descuento" className="border border-gray-300 rounded-lg px-2 min-h-[40px] text-sm" />
                  </label>
                )}
                <p className="text-xs text-gray-400 mt-1">Vence al final del día, hora de la tienda. Cambiar la vigencia solo aplica a las tarjetas que se entreguen después.</p>
              </div>
              <label className="flex items-center gap-2 text-sm text-gray-700">
                <input type="checkbox" checked={current.active} onChange={(e) => set({ active: e.target.checked })} />
                Programa activo
              </label>
              {discountProblem && <p className="sm:col-span-2 text-xs text-red-600">{discountProblem}</p>}
            </div>
          )}
          {couponType && (
            <div className="grid sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <Field label="Qué da el cupón" hint="Aparece en la tarjeta del cliente y en el escáner. Máximo 60 caracteres.">
                  <input type="text" value={cpDescription} maxLength={60} onChange={(e) => setCpDescription(e.target.value)} placeholder="Ej. 2x1 en cafés" aria-label="Qué da el cupón" className={input} />
                </Field>
              </div>
              <Field label="Usos por cliente" hint="1 = un solo uso.">
                <input type="number" min={1} max={10} value={cpUses} onChange={(e) => setCpUses(e.target.value)} aria-label="Usos por cliente" className={input} />
              </Field>
              <Field label="Tope de cupones (opcional)" hint="Cuántos clientes pueden obtenerlo. Vacío = sin tope.">
                <input type="number" min={1} value={cpMax} onChange={(e) => setCpMax(e.target.value)} placeholder="Sin tope" aria-label="Tope de cupones" className={input} />
              </Field>
              <div className="sm:col-span-2">
                <p className="text-sm font-medium text-gray-700 mb-1">Vigencia</p>
                <div role="radiogroup" aria-label="Vigencia" className="grid sm:grid-cols-3 gap-2">
                  {([['none', 'Sin vencimiento'], ['days', 'Días desde el registro'], ['until', 'Hasta una fecha']] as const).map(([k, l]) => (
                    <button key={k} type="button" role="radio" aria-checked={cpMode === k} onClick={() => setCpMode(k)}
                      className={`min-h-[44px] rounded-lg border px-3 text-sm ${cpMode === k ? 'border-gray-900 bg-gray-50 font-medium' : 'border-gray-200 text-gray-600 hover:bg-gray-50'}`}>{l}</button>
                  ))}
                </div>
                {cpMode === 'days' && (
                  <label className="mt-2 flex items-center gap-2 text-sm text-gray-700">
                    Vence
                    <input type="number" min={1} max={3650} value={cpDays} onChange={(e) => setCpDays(e.target.value)} aria-label="Días de vigencia" className="w-24 border border-gray-300 rounded-lg px-2 min-h-[40px] text-sm" />
                    días después de que el cliente se registra.
                  </label>
                )}
                {cpMode === 'until' && (
                  <label className="mt-2 flex items-center gap-2 text-sm text-gray-700">
                    Último día de la promoción:
                    <input type="date" value={cpUntil} onChange={(e) => setCpUntil(e.target.value)} aria-label="Último día" className="border border-gray-300 rounded-lg px-2 min-h-[40px] text-sm" />
                  </label>
                )}
                <p className="text-xs text-gray-400 mt-1">Vence al final del día, hora de la tienda. Cambiar la vigencia o los usos solo aplica a los cupones que se entreguen después.</p>
              </div>
              <label className="flex items-center gap-2 text-sm text-gray-700">
                <input type="checkbox" checked={current.active} onChange={(e) => set({ active: e.target.checked })} />
                Programa activo
              </label>
              {couponProblem && <p className="sm:col-span-2 text-xs text-red-600">{couponProblem}</p>}
            </div>
          )}
          {cashback && (
            <div className="grid sm:grid-cols-2 gap-4">
              <Field label="Cashback (% de la compra)" hint="Se calcula sobre lo que paga el cliente, sin contar el saldo que usa. Ej. 5 o 2.5.">
                <div className="relative">
                  <input type="text" inputMode="decimal" value={percent} onChange={(e) => setPercent(e.target.value)} aria-label="Porcentaje de cashback" className={`${input} pr-8`} />
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400" aria-hidden="true">%</span>
                </div>
                {(percentBp === null || percentBp < 1 || percentBp > 10000) && <p className="text-xs text-red-600 mt-1">Escribe un porcentaje de 0.01 a 100.</p>}
              </Field>
              <Field label="Compra mínima para ganar cashback" hint="0 = sin mínimo. Abajo de esto la compra no genera cashback.">
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" aria-hidden="true">$</span>
                  <input type="text" inputMode="decimal" value={minPurchase} onChange={(e) => setMinPurchase(e.target.value)} aria-label="Compra mínima" className={`${input} pl-7`} />
                </div>
                {minPurchaseCents === null && <p className="text-xs text-red-600 mt-1">Escribe un monto válido.</p>}
              </Field>
              <Field label="Monto máximo por operación" hint="Evita errores de captura: no se acepta registrar una compra mayor a esto.">
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" aria-hidden="true">$</span>
                  <input type="text" inputMode="decimal" value={maxOperation} onChange={(e) => setMaxOperation(e.target.value)} aria-label="Monto máximo por operación" className={`${input} pl-7`} />
                </div>
                {maxOperationCents === null || maxOperationCents < 100 ? <p className="text-xs text-red-600 mt-1">Escribe un monto válido, de $1.00 en adelante.</p> : null}
              </Field>
              <label className="flex items-center gap-2 text-sm text-gray-700 sm:pt-7">
                <input type="checkbox" checked={current.active} onChange={(e) => set({ active: e.target.checked })} />
                Programa activo
              </label>
              <p className="sm:col-span-2 text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2">{cashbackNotice(posOn)}</p>
            </div>
          )}
          {gift && (
            <div className="grid sm:grid-cols-2 gap-4">
              <Field label="Monto máximo por operación" hint="Evita errores de captura: no se acepta cargar ni cobrar más que esto de una vez.">
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" aria-hidden="true">$</span>
                  <input type="text" inputMode="decimal" value={maxOperation} onChange={(e) => setMaxOperation(e.target.value)} aria-label="Monto máximo por operación" className={`${input} pl-7`} />
                </div>
                {giftInvalid && <p className="text-xs text-red-600 mt-1">Escribe un monto válido, de $1.00 en adelante.</p>}
              </Field>
              <label className="flex items-center gap-2 text-sm text-gray-700 sm:pt-7">
                <input type="checkbox" checked={allowTopUp} onChange={(e) => setAllowTopUp(e.target.checked)} />
                Permitir recargar las tarjetas
              </label>
              <label className="flex items-center gap-2 text-sm text-gray-700">
                <input type="checkbox" checked={current.active} onChange={(e) => set({ active: e.target.checked })} />
                Programa activo
              </label>
              <p className="sm:col-span-2 text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2">{cashNotice(posOn)}</p>
            </div>
          )}
          {money && (
            <div className="border-t border-gray-100 pt-4">
              <Field label="Vencimiento del saldo" hint="Lo recomendado es que no venza. Si vence, cada carga o cashback renueva la fecha de toda la tarjeta y el cliente recibe un aviso antes.">
                <select value={expMonths} onChange={(e) => setExpMonths(e.target.value)} aria-label="Vencimiento del saldo" className={input}>
                  <option value="">No vence (recomendado)</option>
                  {[1, 3, 6, 12, 18, 24, 36].map((m) => <option key={m} value={String(m)}>{m === 1 ? '1 mes' : `${m} meses`} después de la última carga</option>)}
                </select>
              </Field>
              {expMonthsN !== null && (storedMonths === null || expMonthsN < storedMonths) && (
                <p className="mt-2 text-xs font-medium text-red-700" data-testid="expiry-rule-warning">{EXPIRY_LEGAL_WARNING}</p>
              )}
            </div>
          )}
          {!nonStamps && <div className="grid sm:grid-cols-2 gap-4">
            <Field label="Meta de premio (puntos)" hint={showStamps ? `Se muestran ${thr} sellos en la tarjeta.` : `De 1 a ${MAX_STAMPS} se muestran sellos; más, solo el número.`}>
              <input type="number" min={1} value={current.rewardThreshold} onChange={(e) => set({ rewardThreshold: e.target.value })} placeholder="Ej. 10" className={input} />
            </Field>
            <Field label="Premio">
              <input type="text" value={current.rewardDescription} onChange={(e) => set({ rewardDescription: e.target.value })} placeholder="Ej. Café gratis" className={input} />
            </Field>
            <Field label="Puntos por visita">
              <input type="number" min={1} value={current.pointsPerVisit} onChange={(e) => set({ pointsPerVisit: e.target.value })} className={input} />
            </Field>
            <Field label="Puntos de bienvenida" hint="Al registrarse. 1 = empieza con su primera visita.">
              <input type="number" min={0} value={current.welcomePoints} onChange={(e) => set({ welcomePoints: e.target.value })} className={input} />
            </Field>
            <Field label="Máx. escaneos por día" hint="1 = una vez al día (evita abuso), 0 = sin límite.">
              <input type="number" min={0} value={current.maxScansPerDay} onChange={(e) => set({ maxScansPerDay: e.target.value })} className={input} />
            </Field>
            <label className="flex items-center gap-2 text-sm text-gray-700 sm:pt-7">
              <input type="checkbox" checked={current.active} onChange={(e) => set({ active: e.target.checked })} />
              Programa activo
            </label>
          </div>}
        </section>

        {/* Appearance */}
        <section className="bg-white rounded-xl border border-gray-100 p-5 space-y-4">
          <div>
            <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Apariencia</h4>
            <p className="text-xs text-gray-400 mt-1">Lo que dejes vacío se hereda de los colores de tu tienda.</p>
          </div>
          <div>
            <p className="text-sm font-medium text-gray-700 mb-2">Logo</p>
            <LogoUploader
              value={current.branding?.logoUrl || undefined} token={token} endpoint="/api/admin/loyalty/logo" trimEndpoint="/api/admin/loyalty/logo/trim"
              previewColor={current.branding?.bgColor || info?.config?.branding?.primaryColor || '#1f2937'}
              unsaved={(current.branding?.logoUrl || '') !== (program?.branding?.logoUrl || '')}
              onChange={(url) => brand({ logoUrl: url })}
              help={info?.config?.branding?.logoUrl ? 'Si no subes uno, la tarjeta usa el logo de tu tienda.' : 'Si no subes uno, la tarjeta mostrará el dibujo de sellos.'}
            />
          </div>
          <div className="border-t border-gray-100 pt-4">
            <p className="text-sm font-medium text-gray-700 mb-2">Tarjeta</p>
            <div className="grid grid-cols-3 gap-3">
              <ColorField label="Fondo" value={current.branding?.bgColor ?? ''} onChange={(v) => brand({ bgColor: v || undefined })} />
              <ColorField label="Texto" value={current.branding?.fgColor ?? ''} onChange={(v) => brand({ fgColor: v || undefined })} />
              <ColorField label="Etiquetas" value={current.branding?.labelColor ?? ''} onChange={(v) => brand({ labelColor: v || undefined })} />
            </div>
          </div>
          {!nonStamps && <div className="border-t border-gray-100 pt-4">
            <p className="text-sm font-medium text-gray-700 mb-1">Sellos</p>
            {showStamps ? (
              <div className="grid sm:grid-cols-[12rem_1fr] gap-4 items-start">
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1">Ícono</label>
                  <StampIconPicker value={current.branding?.stampIcon ?? ''}
                    color={current.branding?.stampFilledColor || DEFAULT_STAMP_COLORS.filled}
                    circle={current.branding?.stampCircleColor || DEFAULT_STAMP_COLORS.circle}
                    onChange={(id) => brand({ stampIcon: id === DEFAULT_STAMP_ICON ? undefined : id })} />
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <ColorField label="Fondo" emptyText="tarjeta" placeholder={current.branding?.bgColor}
                    value={current.branding?.stampBgColor ?? ''} onChange={(v) => brand({ stampBgColor: v || undefined })} />
                  <ColorField label="Círculos" emptyText="crema" placeholder={DEFAULT_STAMP_COLORS.circle}
                    value={current.branding?.stampCircleColor ?? ''} onChange={(v) => brand({ stampCircleColor: v || undefined })} />
                  <ColorField label="Ganado" emptyText="dorado" placeholder={DEFAULT_STAMP_COLORS.filled}
                    value={current.branding?.stampFilledColor ?? ''} onChange={(v) => brand({ stampFilledColor: v || undefined })} />
                  <ColorField label="Pendiente" emptyText="arena" placeholder={DEFAULT_STAMP_COLORS.empty}
                    value={current.branding?.stampEmptyColor ?? ''} onChange={(v) => brand({ stampEmptyColor: v || undefined })} />
                </div>
              </div>
            ) : (
              <p className="text-xs text-gray-400">Pon una meta de 1 a {MAX_STAMPS} puntos para mostrar sellos en la tarjeta.</p>
            )}
          </div>}
        </section>

        {/* Notifications */}
        <NotificationsSection
          value={current.notifications}
          onChange={(notifications) => set({ notifications })}
          sendHour={current.sendHour}
          onSendHourChange={(sendHour) => set({ sendHour })}
          programId={program?.id ?? null}
          token={token}
          cardType={cardType}
          example={{
            customerName: 'Ana López',
            businessName: info?.config?.meta?.title || info?.name || 'Tu negocio',
            points: Math.max(0, Math.min(thr || 3, 3)),
            rewardThreshold: thr || null,
            rewardDescription: current.rewardDescription || null,
            cardType, balanceCents: 25000, amountCents: 5000,
            discountText: discountText({ percentBp: dsBp ?? 1000, conditions: dsConditions.trim() }),
            couponDescription: cpDescription.trim() || 'Tu cupón', usesLeft: Math.max(0, (cpUsesN || 1) - 1),
            expiresText: couponType ? (cpMode === 'none' ? null : '31 dic 2026') : discountType ? (dsMode === 'none' ? null : '31 dic 2026') : money ? '31 dic 2026' : null,
          }}
        />

        {program && (
          <NearbySection
            token={token}
            cardType={cardType}
            value={current.nearby}
            onChange={(nearby) => set({ nearby })}
            example={nearbyExample}
          />
        )}

        {program && money && <ExpiryApplySection token={token} programId={program.id} />}

        <div className="lg:hidden bg-white rounded-xl border border-gray-100 p-5">{preview}</div>

        <div className="flex items-center gap-3">
          <button onClick={() => save.mutate(false)} disabled={save.isPending || !current.name.trim() || giftInvalid || (expMonthsN !== null && (!Number.isInteger(expMonthsN) || expMonthsN < 1 || expMonthsN > 120))}
            className="bg-gray-900 text-white rounded-lg px-5 py-2 text-sm font-medium hover:bg-gray-800 disabled:opacity-50">
            {save.isPending ? 'Guardando…' : 'Guardar'}
          </button>
          {save.isError && (save.error as any)?.code !== 'EXPIRY_CONFIRMATION' && <span className="text-sm text-red-600">{(save.error as Error).message}</span>}
          {expiryDialog}
        </div>
      </div>

      {/* Always visible while scrolling the form (needs no overflow on the admin <main>). */}
      <div className="hidden lg:block sticky top-6 bg-white rounded-xl border border-gray-100 p-5">{preview}</div>
    </div>
  )
}
