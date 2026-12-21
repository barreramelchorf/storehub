'use client'
import { useState, useEffect, useRef } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { getAuthStore } from '@/lib/store'
import { useParams } from 'next/navigation'
import { DatePicker } from '@/components/DatePicker'
import { computePosTotal } from '@/lib/pos-totals'
import { calculateCampaignDiscount, readCampaignsResponse } from '@/lib/pos-campaigns'
import { registerPointSale } from '@/lib/point-register'
import { buildServerChargeBody, readPendingPointOrder } from '@/lib/point-server-order'
import { PosLoyaltyModal, type PosCard } from './PosLoyaltyModal'
import { PosCartActions } from './PosCartActions'
import { useConfirmDialog } from '@/components/ConfirmDialog'
import { rewardPlan, lineKey } from '@/lib/pos-rewards'
import { CashMovementDialog } from './CashMovementDialog'
import { ActionSheet } from './ActionSheet'
import { formatMoney, maxDiscountCents } from '@storehub/schemas/money'
import { CASH_MOVEMENT_CATEGORY_LABELS, closeSummaryRows } from '@storehub/schemas/cash-movements'

interface CartItem { productId: string; name: string; price: number; quantity: number; modifiers?: Array<{ id: string; name: string; price: number; quantity?: number }> }
// saleDate: YYYY-MM-DD only when picked by hand for that comanda; absent = today (kept current by the minute timer).
interface Comanda { id: string; name: string; cart: CartItem[]; discount: number; tip: number; paymentMethod: string; notes?: string; fromSplit?: boolean; loyalty?: PosCard[]; saleDate?: string }
interface ComandasState { comandas: Comanda[]; activeId: string }

const CART_KEY = 'storehub-cart'
const COMANDAS_KEY = 'storehub-comandas'
const POS_EXTRAS_KEY = 'storehub-pos-extras'
const POS_LOYALTY_KEY = 'storehub-pos-loyalty'
// The Point charge in progress (server orders): lets a reload or a closed tab come back to the same payment screen.
const POINT_PENDING_KEY = 'storehub-point-pending'
// Decision 2026-12-05: a card scanned more than 2 h before checkout asks before adding the stamp (same as the server).
const LATE_SCAN_MS = 120 * 60_000

// Legacy single-cart helpers (used when multicomanda is OFF)
/** Today's date (YYYY-MM-DD) in the business time zone, at the moment it is called. */
function businessToday(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: process.env.NEXT_PUBLIC_TIMEZONE ?? 'America/Mexico_City' })
}
/** "2026-12-04" → "jueves 4 de diciembre". */
function formatDay(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00Z`)
  return Number.isNaN(d.getTime()) ? ymd : d.toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })
}
function loadPosLoyalty(): PosCard[] { try { return JSON.parse(localStorage.getItem(POS_LOYALTY_KEY) ?? '[]') } catch { return [] } }
function savePosLoyalty(cards: PosCard[]) { if (cards.length) localStorage.setItem(POS_LOYALTY_KEY, JSON.stringify(cards)); else localStorage.removeItem(POS_LOYALTY_KEY) }
function minutesAgo(iso: string): number { return Math.round((Date.now() - new Date(iso).getTime()) / 60_000) }
function agoLabel(min: number): string { return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min` }
function loadCart(): CartItem[] { try { return JSON.parse(localStorage.getItem(CART_KEY) ?? '[]') } catch { return [] } }
function saveCart(cart: CartItem[]) { localStorage.setItem(CART_KEY, JSON.stringify(cart)) }
function loadPosExtras(): { discount: number; tip: number; paymentMethod: string } {
  try { return JSON.parse(localStorage.getItem(POS_EXTRAS_KEY) ?? 'null') ?? { discount: 0, tip: 0, paymentMethod: 'cash' } } catch { return { discount: 0, tip: 0, paymentMethod: 'cash' } }
}
function savePosExtras(extras: { discount: number; tip: number; paymentMethod: string }) { localStorage.setItem(POS_EXTRAS_KEY, JSON.stringify(extras)) }
function clearPosExtras() { localStorage.removeItem(POS_EXTRAS_KEY) }

// Multi-comanda helpers
function generateId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6) }
function loadComandas(): ComandasState {
  try {
    const raw = JSON.parse(localStorage.getItem(COMANDAS_KEY) ?? 'null')
    if (raw && raw.comandas?.length > 0) return raw
  } catch {}
  const initial: Comanda = { id: generateId(), name: 'Comanda 1', cart: [], discount: 0, tip: 0, paymentMethod: 'cash' }
  return { comandas: [initial], activeId: initial.id }
}
function saveComandas(state: ComandasState) { localStorage.setItem(COMANDAS_KEY, JSON.stringify(state)) }

export default function POSPage() {
  const params = useParams(); const token = getAuthStore(params.slug as string)(s => s.token)!
  const queryClient = useQueryClient()

  // Permissions from token — only admin/manager (users.manage) can pick a cashier
  const permissions: string[] = (() => {
    try {
      const payload = token.split('.')[1]
      const padded = payload + '='.repeat((4 - payload.length % 4) % 4)
      return JSON.parse(atob(padded)).permissions ?? []
    } catch { return [] }
  })()
  const canManageCashier = permissions.includes('users.manage')
  // Manual discount needs sales.discount (the server enforces it; this only hides the control). The profile is read from
  // the database, so a permission or limit changed mid-shift shows up without a new login; the token is the fallback.
  const { data: profile } = useQuery({ queryKey: ['profile'], queryFn: () => api('/api/admin/profile', { token }), enabled: !!token })
  const canDiscount: boolean = profile?.discount ? profile.discount.allowed === true : permissions.includes('sales.discount')
  // Cashier limit, whole percent of the sale (null = none: administrador and gerente). The server enforces it too.
  const discountLimitPercent: number | null = canDiscount && typeof profile?.discount?.limitPercent === 'number' ? profile.discount.limitPercent : null

  const [search, setSearch] = useState('')
  const [mobileCartOpen, setMobileCartOpen] = useState(false)
  // Without the permission the discount is always 0, whatever is saved in the browser or in a comanda.
  const [discountValue, setDiscount] = useState(0)
  // What the cashier typed. `discount` (defined with the totals, below) is what is actually applied: never above the limit.
  const discountTyped = canDiscount ? discountValue : 0
  const [tip, setTip] = useState(0)
  const [paymentMethod, setPaymentMethod] = useState('cash')
  const [paidWith, setPaidWith] = useState('')
  // serverOrder: the server priced and froze this charge (internal flag point_server_order); total is then ITS total.
  const [pointModal, setPointModal] = useState<{ orderId: string; status: string; serverOrder?: boolean; total?: number } | null>(null)
  const [tipReminderAction, setTipReminderAction] = useState<'checkout' | 'point' | null>(null)
  const [tipReminderAmount, setTipReminderAmount] = useState('')

  const [saleDate, setSaleDate] = useState('')
  // true only when the cashier picked a date by hand. Otherwise the sale is always "today" at the moment of the
  // sale: the counter PC stays on for days with the POS open, and a date set when the page loaded went stale
  // overnight (prod 2026-12: sales saved with the previous day's date).
  const [saleDateTouched, setSaleDateTouched] = useState(false)
  const [notes, setNotes] = useState('')
  const [notesModalOpen, setNotesModalOpen] = useState(false)
  const [confirmAction, setConfirmAction] = useState<{ title: string; message: string; onConfirm: () => void } | null>(null)
  const [printingBill, setPrintingBill] = useState(false)
  const [selectedCashierId, setSelectedCashierId] = useState<string>('')
  const [toast, setToast] = useState<string>('')
  // Themed questions (Xalli colors) instead of the browser's confirm()/alert().
  const { ask, dialog: confirmDialog } = useConfirmDialog()
  // Loyalty cards of the single cart (multicomanda keeps them in each comanda).
  const [singleLoyalty, setSingleLoyalty] = useState<PosCard[]>([])
  const [loyaltyModalOpen, setLoyaltyModalOpen] = useState(false)
  // Card whose actions are open (sheet), and card waiting for the cashier to tap the product that goes free.
  const [cardSheet, setCardSheet] = useState<string | null>(null)
  // Descuento and Fecha are rarely used (Xalli, Nov-Dec 2026: discount in 2% of sales): folded under "Más opciones".
  // Discount and date: set from "Más" (Acciones de la venta) in a small dialog; shown as tags above the total.
  const [discountModalOpen, setDiscountModalOpen] = useState(false)
  const [discountDraft, setDiscountDraft] = useState('')
  const [dateModalOpen, setDateModalOpen] = useState(false)
  const [choosingRewardFor, setChoosingRewardFor] = useState<string | null>(null)
  // One key per checkout: a retry or double click of the same checkout cannot register a second sale.
  const checkoutKey = useRef<string | null>(null)
  // Cards sent with the Point charge in progress (the sale is registered when the terminal confirms).
  const pointLoyalty = useRef<Array<{ token: string; confirmLate?: boolean }> | undefined>(undefined)
  const [openCashModal, setOpenCashModal] = useState(false)
  const [closeCashModal, setCloseCashModal] = useState(false)
  const [cashMovementModal, setCashMovementModal] = useState<false | 'in' | 'out'>(false)
  const [cashSheetOpen, setCashSheetOpen] = useState(false)
  const [openFloat, setOpenFloat] = useState('')
  const [closeCount, setCloseCount] = useState('')
  const [closeReport, setCloseReport] = useState<any>(null)

  // Multicomanda state
  const [comandasState, setComandasState] = useState<ComandasState>({ comandas: [], activeId: '' })
  const [comandasLoaded, setComandasLoaded] = useState(false)
  const [editingName, setEditingName] = useState<string | null>(null)
  const renameRef = useRef<HTMLInputElement>(null)

  // Split-comanda state: when active, each cart line shows a stepper for how many
  // units to move to a brand-new comanda. selection maps cart index -> qty to move.
  const [splitMode, setSplitMode] = useState(false)
  const [splitSelection, setSplitSelection] = useState<Record<number, number>>({})

  // Single cart state (used when multicomanda OFF)
  const [singleCart, setSingleCart] = useState<CartItem[]>([])
  const [singleCartLoaded, setSingleCartLoaded] = useState(false)

  // Modifier modal state
  const [modifierModal, setModifierModal] = useState<{ product: any; groups: any[] } | null>(null)
  // option id -> quantity (0/absent = not selected). Extras are repeatable (e.g. "shot extra" ×2).
  const [selectedModifiers, setSelectedModifiers] = useState<Record<string, number>>({})

  // Load tenant config for multicomanda flag
  const { data: tenantConfig } = useQuery({
    queryKey: ['tenant-config'],
    queryFn: () => api('/api/public/info', { token }),
    enabled: !!token,
  })
  const multicomandaEnabled = tenantConfig?.config?.modules?.multicomanda ?? false
  const modifiersEnabled = tenantConfig?.config?.modules?.modifiers ?? false

  // Active campaigns for discount preview (backend recomputes authoritatively on sale)
  // The server also says which weekday it is for the store (DC-9), refreshed every minute so it follows midnight.
  const { data: campaignsData } = useQuery({
    queryKey: ['pos-campaigns'], queryFn: async () => readCampaignsResponse(await api('/api/public/campaigns?withDay=1', { token })),
    enabled: !!token, refetchInterval: 60_000,
  })
  const campaigns = campaignsData?.campaigns

  // Point simulator status (staging only)
  const { data: pointMock } = useQuery({ queryKey: ['point-mock-status'], queryFn: () => api('/api/admin/point/mock-status', { token }), enabled: !!token })
  const mockEnabled = pointMock?.mockEnabled ?? false
  // Internal flag (D-5), answered by the server with the Point status: the server decides the Point charge amount from the
  // cart. Read again when the window regains focus; a screen with an old answer gets a "recarga" from the server, never a charge.
  const pointServerOrder = pointMock?.serverOrder === true

  // Cashier-on-shift selector (admin/manager only)
  const { data: cashiers } = useQuery({ queryKey: ['cashiers'], queryFn: () => api('/api/admin/users/cashiers', { token }), enabled: !!token && canManageCashier })

  // Cash sessions
  const cashSessionsEnabled = tenantConfig?.config?.modules?.cashSessions ?? false
  const { data: currentCashSession, refetch: refetchCashSession } = useQuery({
    queryKey: ['cash-session-current'],
    queryFn: () => api('/api/admin/cash-session/current', { token }),
    enabled: !!token && cashSessionsEnabled,
  })
  const { data: cashHistory } = useQuery({
    queryKey: ['cash-session-last-close'],
    queryFn: () => api('/api/admin/cash-session/last-close', { token }),
    enabled: !!token && cashSessionsEnabled && openCashModal,
  })
  const cashSessionOpen = !!currentCashSession
  // Gate: block cobro only when the module is on AND no session is open
  const cashGateBlocked = cashSessionsEnabled && !cashSessionOpen
  // Defined before the cart JSX that passes them as handlers.
  const openDiscount = () => { setDiscountDraft(discountTyped > 0 ? String(discountTyped) : ''); setDiscountModalOpen(true) }
  const resetSaleDate = () => { setSaleDateTouched(false); setSaleDate(businessToday()) }

  const requireCashAmount = tenantConfig?.config?.modules?.requireCashAmount ?? false
  const tipReminderEnabled = tenantConfig?.config?.modules?.tipReminder ?? false

  // Date shown in the picker: today, refreshed every minute and when the tab comes back, unless picked by hand.
  useEffect(() => {
    if (saleDateTouched) return
    const refresh = () => setSaleDate(businessToday())
    refresh()
    const timer = setInterval(refresh, 60_000)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', refresh); window.removeEventListener('focus', refresh) }
  }, [saleDateTouched])

  // Load single cart
  useEffect(() => { setSingleCart(loadCart()); setSingleLoyalty(loadPosLoyalty()); setSingleCartLoaded(true) }, [])
  useEffect(() => { if (singleCartLoaded) savePosLoyalty(singleLoyalty) }, [singleLoyalty, singleCartLoaded])

  // Persist the cashier-on-shift selection across sales
  useEffect(() => { try { setSelectedCashierId(localStorage.getItem('storehub-cashier') ?? '') } catch {} }, [])
  useEffect(() => { try { if (selectedCashierId) localStorage.setItem('storehub-cashier', selectedCashierId); else localStorage.removeItem('storehub-cashier') } catch {} }, [selectedCashierId])

  // Temporary toast feedback (auto-dismiss)
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(''), 3000); return () => clearTimeout(t) }, [toast])

  // Prefill opening float with the previous close count (editable)
  useEffect(() => {
    if (openCashModal && cashHistory?.closingCount != null && openFloat === '') {
      setOpenFloat(String(Number(cashHistory.closingCount)))
    }
  }, [openCashModal, cashHistory])
  useEffect(() => { if (singleCartLoaded) saveCart(singleCart) }, [singleCart, singleCartLoaded])

  // Load multicomanda state
  useEffect(() => { setComandasState(loadComandas()); setComandasLoaded(true) }, [])
  useEffect(() => { if (comandasLoaded) saveComandas(comandasState) }, [comandasState, comandasLoaded])

  // Focus rename input
  useEffect(() => { if (editingName && renameRef.current) renameRef.current.focus() }, [editingName])

  const { data } = useQuery({ queryKey: ['products', search], queryFn: () => api(`/api/admin/products?search=${search}&pageSize=500`, { token }) })

  // Determine active cart based on mode
  const activeComanda = comandasState.comandas.find(c => c.id === comandasState.activeId)

  // Extras persistence: single cart uses localStorage, multicomanda stores per-comanda
  useEffect(() => {
    if (!multicomandaEnabled) {
      const extras = loadPosExtras()
      setDiscount(extras.discount)
      setTip(extras.tip)
      setPaymentMethod(extras.paymentMethod)
    }
  }, [multicomandaEnabled])
  useEffect(() => { if (!multicomandaEnabled) savePosExtras({ discount: discountTyped, tip, paymentMethod }) }, [discountTyped, tip, paymentMethod, multicomandaEnabled])
  useEffect(() => {
    if (multicomandaEnabled && activeComanda) {
      setDiscount(activeComanda.discount ?? 0)
      setTip(activeComanda.tip ?? 0)
      setPaymentMethod(activeComanda.paymentMethod ?? 'cash')
      // Each comanda has its own notes (they used to be shared by every comanda).
      setNotes(activeComanda.notes ?? '')
      // And its own date: a date picked for one comanda used to apply to every comanda (and to whichever was charged first).
      if (activeComanda.saleDate) { setSaleDate(activeComanda.saleDate); setSaleDateTouched(true) }
      else { setSaleDateTouched(false); setSaleDate(businessToday()) }
    }
  }, [comandasState.activeId, multicomandaEnabled])
  useEffect(() => {
    if (multicomandaEnabled && comandasLoaded) {
      setComandasState(prev => ({
        ...prev,
        comandas: prev.comandas.map(c => c.id === prev.activeId ? { ...c, discount: discountTyped, tip, paymentMethod, notes, saleDate: saleDateTouched ? saleDate : undefined } : c),
      }))
    }
  }, [discountTyped, tip, paymentMethod, notes, saleDate, saleDateTouched])

  const cart = multicomandaEnabled ? (activeComanda?.cart ?? []) : singleCart

  const setCart = (updater: CartItem[] | ((prev: CartItem[]) => CartItem[])) => {
    if (multicomandaEnabled) {
      setComandasState(prev => ({
        ...prev,
        comandas: prev.comandas.map(c =>
          c.id === prev.activeId
            ? { ...c, cart: typeof updater === 'function' ? updater(c.cart) : updater }
            : c
        ),
      }))
    } else {
      setSingleCart(typeof updater === 'function' ? updater(singleCart) : updater)
    }
  }

  // ─── Loyalty cards in the cart / comanda (.kiro/specs/loyalty-pos.md) ───
  const loyaltyOn = tenantConfig?.config?.modules?.loyalty === true && permissions.includes('loyalty.scan')
  const cartLoyalty: PosCard[] = multicomandaEnabled ? (activeComanda?.loyalty ?? []) : singleLoyalty
  const setCartLoyalty = (updater: (prev: PosCard[]) => PosCard[]) => {
    if (multicomandaEnabled) {
      setComandasState(prev => ({ ...prev, comandas: prev.comandas.map(c => c.id === prev.activeId ? { ...c, loyalty: updater(c.loyalty ?? []) } : c) }))
    } else {
      setSingleLoyalty(prev => updater(prev))
    }
  }
  // Cards only make sense with products: an emptied cart (or a stale saved list) drops them, so they never ride
  // along into the next customer's sale.
  useEffect(() => {
    if (!(multicomandaEnabled ? comandasLoaded : singleCartLoaded)) return
    if (cart.length === 0 && cartLoyalty.length > 0) setCartLoyalty(() => [])
  }, [cart.length, cartLoyalty.length, comandasLoaded, singleCartLoaded])
  // Choosing the free product only makes sense while that card is still in the sale.
  useEffect(() => { if (choosingRewardFor && !cartLoyalty.some(c => c.cardId === choosingRewardFor)) setChoosingRewardFor(null) }, [cartLoyalty, choosingRewardFor])
  // A changed cart is a new checkout (new key); the same cart retried keeps its key.
  useEffect(() => { checkoutKey.current = null }, [cart, cartLoyalty.length])
  const getCheckoutKey = () => (checkoutKey.current ??= crypto.randomUUID())

  /**
   * Cards to send with the sale, after the cashier's checks. null = the cashier must fix something (nothing is sent).
   * 1 product per card (units count); scanned > 2 h ago → ask; "No" removes that card from the sale.
   */
  const prepareLoyalty = async (): Promise<{ loyaltyCards?: Array<{ token: string; confirmLate?: boolean }> } | null> => {
    if (!loyaltyOn || cartLoyalty.length === 0) return {}
    const plan = rewardPlan(cart, cartLoyalty)
    if (plan.tooManyCards) {
      await ask({
        title: 'Faltan productos para las tarjetas',
        message: `Debe haber al menos 1 producto por tarjeta de lealtad: hay ${plan.paidUnits} ${plan.paidUnits === 1 ? 'producto' : 'productos'}${plan.rewardDiscount > 0 ? ' pagados' : ''} y ${plan.stampingCards} tarjetas para sumar sello. Quita una tarjeta o agrega productos.`,
        confirmLabel: 'Entendido', hideCancel: true,
      })
      return null
    }
    const keep: Array<{ token: string; confirmLate?: boolean; rewardItemIndex?: number }> = []
    const drop: string[] = []
    for (const c of cartLoyalty) {
      const reward = plan.rewardIndex.has(c.cardId) ? { rewardItemIndex: plan.rewardIndex.get(c.cardId) } : {}
      const late = Date.now() - new Date(c.scannedAt).getTime() > LATE_SCAN_MS
      if (!late) { keep.push({ token: c.token, ...reward }); continue }
      const yes = await ask({
        title: 'Tarjeta escaneada hace tiempo',
        message: `La tarjeta de ${c.customerName} se escaneó hace ${agoLabel(minutesAgo(c.scannedAt))}. ¿Sumar el sello en esta venta?`,
        confirmLabel: 'Sí, sumar el sello', cancelLabel: 'No, quitar la tarjeta',
      })
      if (yes) keep.push({ token: c.token, confirmLate: true, ...reward })
      else drop.push(c.cardId)
    }
    if (drop.length) {
      setCartLoyalty(prev => prev.filter(c => !drop.includes(c.cardId)))
      // A removed card took its prize with it: the total changed, so the cashier checks it before charging.
      if (cartLoyalty.some(c => drop.includes(c.cardId) && c.rewardLineKey)) {
        await ask({ title: 'Se quitó un premio', message: 'La tarjeta que quitaste tenía un premio aplicado. Revisa el total y vuelve a cobrar.', confirmLabel: 'Entendido', hideCancel: true })
        return null
      }
    }
    return keep.length ? { loyaltyCards: keep } : {}
  }
  const loyaltyToast = (results: any[] | undefined) => {
    if (!results?.length) return
    const label: Record<string, string> = { stamped: 'sello sumado', daily_limit: 'ya tenía su sello de hoy', late: 'sin sello', inactive: 'tarjeta inactiva', pending: 'sello al aprobarse la venta', redeemed: 'premio canjeado', reward_unavailable: 'ya no tenía premio (avisa al administrador)' }
    setToast('🎟️ ' + results.map(r => `${(r.customerName ?? 'Tarjeta').split(' ')[0]}: ${label[r.status] ?? 'sin sello'}`).join(' · '))
  }
  /** Start a Point charge: same loyalty checks as Cobrar, BEFORE the terminal charges. `tipValue`: the tip of THIS charge (the state is not updated yet when the tip reminder calls). */
  const chargePoint = async (amount: number, tipValue: number = tip) => {
    const prep = await prepareLoyalty()
    if (!prep) return
    pointLoyalty.current = prep.loyaltyCards
    try {
      if (pointServerOrder) { await chargePointByServer(amount, tipValue, prep.loyaltyCards); return }
      const res = await api('/api/admin/point/charge', { method: 'POST', token, body: JSON.stringify({ amount, description: `Venta POS - ${itemCount} productos`, items: cart }) })
      setPointModal({ orderId: res.orderId, status: 'created' })
    } catch (e: any) { await ask({ title: 'No se pudo enviar a la terminal', message: e.message ?? 'Error', confirmLabel: 'Entendido', hideCancel: true }) }
  }
  /**
   * D-5: the server prices the cart and charges the terminal ITS total. The screen's total travels only as a check: if
   * the server's differs (a price changed, an offer, the day) the cashier is asked with the server's number, and only
   * that number can be charged.
   */
  const chargePointByServer = async (shownTotal: number, tipValue: number, loyaltyCards: Array<{ token: string; confirmLate?: boolean; rewardItemIndex?: number }> | undefined) => {
    const send = (expectedTotal: number) => api('/api/admin/point/charge', {
      method: 'POST', token,
      body: JSON.stringify(buildServerChargeBody({
        cart, loyaltyCards, discount, tip: tipValue, expectedTotal, clientRequestId: getCheckoutKey(),
        ...(canManageCashier && selectedCashierId ? { onBehalfOfUserId: selectedCashierId } : {}),
      })),
    })
    let res: any
    try { res = await send(shownTotal) } catch (e: any) {
      if (e?.code !== 'POINT_TOTAL_CHANGED' || typeof e.serverTotal !== 'number') throw e
      const yes = await ask({
        title: 'El total cambió',
        message: `En pantalla el total es ${formatMoney(Math.round(shownTotal * 100))}, pero ahora es ${formatMoney(Math.round(e.serverTotal * 100))} (un precio u oferta cambió). ¿Cobrar ${formatMoney(Math.round(e.serverTotal * 100))} en la terminal?`,
        confirmLabel: `Sí, cobrar ${formatMoney(Math.round(e.serverTotal * 100))}`, cancelLabel: 'No',
      })
      if (!yes) return
      res = await send(e.serverTotal)
    }
    const total = Number(res.total)
    try { localStorage.setItem(`${POINT_PENDING_KEY}:${params.slug}`, JSON.stringify({ orderId: res.orderId, total, at: Date.now(), ...(multicomandaEnabled && { comandaId: comandasState.activeId }) })) } catch {}
    setPointModal({ orderId: res.orderId, status: 'created', serverOrder: true, total })
  }
  const clearPendingPoint = () => { try { localStorage.removeItem(`${POINT_PENDING_KEY}:${params.slug}`) } catch {} }
  // A charge left open by a reload or a closed tab: back to its payment screen, so the sale is registered and the cart
  // is not charged a second time. Whatever the flag says now: a frozen order registers even if the flag was turned off.
  const resumedPoint = useRef(false)
  useEffect(() => {
    if (resumedPoint.current || !comandasLoaded || !singleCartLoaded) return
    resumedPoint.current = true
    let pending = null
    try { pending = readPendingPointOrder(localStorage.getItem(`${POINT_PENDING_KEY}:${params.slug}`)) } catch {}
    if (!pending) { clearPendingPoint(); return }
    if (multicomandaEnabled && pending.comandaId && comandasState.comandas.some(c => c.id === pending!.comandaId)) {
      setComandasState(prev => ({ ...prev, activeId: pending!.comandaId! }))
    }
    setPointModal({ orderId: pending.orderId, status: 'created', serverOrder: true, total: pending.total })
  }, [comandasLoaded, singleCartLoaded])

  const openCashMutation = useMutation({
    mutationFn: (floatAmount: number) => api('/api/admin/cash-session/open', { method: 'POST', body: JSON.stringify({ openingFloat: floatAmount }), token }),
    onSuccess: () => { setOpenCashModal(false); setOpenFloat(''); refetchCashSession(); setToast('🧰 Caja abierta') },
  })

  const closeCashMutation = useMutation({
    mutationFn: (count: number) => api('/api/admin/cash-session/close', { method: 'POST', body: JSON.stringify({ closingCount: count }), token }),
    onSuccess: (report: any) => { setCloseReport(report); setCloseCount(''); refetchCashSession() },
  })

  const saleMutation = useMutation({
    mutationFn: (body: any) => api('/api/admin/sales', { method: 'POST', body: JSON.stringify(body), token }),
    onSuccess: (res: any) => {
      checkoutKey.current = null
      loyaltyToast(res?.loyalty)
      if (!multicomandaEnabled) setSingleLoyalty([])
      if (multicomandaEnabled) {
        // Close the active comanda
        setComandasState(prev => {
          const remaining = prev.comandas.filter(c => c.id !== prev.activeId)
          if (remaining.length === 0) {
            const newComanda: Comanda = { id: generateId(), name: 'Comanda 1', cart: [], discount: 0, tip: 0, paymentMethod: 'cash' }
            return { comandas: [newComanda], activeId: newComanda.id }
          }
          return { comandas: remaining, activeId: remaining[0].id }
        })
      } else {
        setSingleCart([])
      }
      setDiscount(0); setTip(0); setPaidWith(''); setMobileCartOpen(false); setNotes('')
      // A hand-picked date applies to that sale only: the next one starts on today again.
      setSaleDateTouched(false); setSaleDate(businessToday())
      clearPosExtras()
      queryClient.invalidateQueries({ queryKey: ['products'] })
    },
  })

  const addToCart = (p: any) => {
    if (modifiersEnabled && p.hasModifiers) {
      // Fetch modifiers and show modal
      api(`/api/admin/products/${p.id}/modifiers`, { token }).then(groups => {
        if (groups.length > 0) {
          setModifierModal({ product: p, groups })
          setSelectedModifiers({})
        } else {
          addToCartDirect(p)
        }
      }).catch(() => addToCartDirect(p))
      return
    }
    addToCartDirect(p)
  }

  const addToCartDirect = (p: any, modifiers?: Array<{ id: string; name: string; price: number; quantity?: number }>) => {
    setCart(prev => {
      // If item has modifiers, it's always a new line (different combo = different item)
      if (modifiers && modifiers.length > 0) {
        const modKey = modifiers.map(m => `${m.id}:${m.quantity ?? 1}`).sort().join(',')
        const existing = prev.find(i => i.productId === p.id && i.modifiers?.map(m => `${m.id}:${m.quantity ?? 1}`).sort().join(',') === modKey)
        if (existing) return prev.map(i => i === existing ? { ...i, quantity: i.quantity + 1 } : i)
        const modifiersTotal = modifiers.reduce((s, m) => s + m.price * (m.quantity ?? 1), 0)
        return [...prev, { productId: p.id, name: p.name, price: Number(p.price) + modifiersTotal, quantity: 1, modifiers }]
      }
      // No modifiers — same logic as before
      const existing = prev.find(i => i.productId === p.id && !i.modifiers?.length)
      if (existing) return prev.map(i => i === existing ? { ...i, quantity: i.quantity + 1 } : i)
      return [...prev, { productId: p.id, name: p.name, price: Number(p.price), quantity: 1 }]
    })
  }

  const handleAddWithModifiers = () => {
    if (!modifierModal) return
    const selected = Object.entries(selectedModifiers)
      .filter(([_, qty]) => qty > 0)
      .map(([id, qty]) => {
        for (const g of modifierModal.groups) {
          const opt = g.options.find((o: any) => o.id === id)
          if (opt) return { id: opt.id, name: opt.name, price: Number(opt.price), quantity: qty }
        }
        return null
      })
      .filter(Boolean) as Array<{ id: string; name: string; price: number; quantity: number }>

    addToCartDirect(modifierModal.product, selected)
    setModifierModal(null)
  }

  const handleAddWithoutModifiers = () => {
    if (!modifierModal) return
    addToCartDirect(modifierModal.product)
    setModifierModal(null)
  }

  const removeFromCart = (index: number) => setCart(prev => prev.filter((_, i) => i !== index))
  const updateQty = (index: number, qty: number) => {
    if (qty <= 0) return removeFromCart(index)
    setCart(prev => prev.map((item, i) => i === index ? { ...item, quantity: qty } : item))
  }

  const subtotal = cart.reduce((s, i) => s + i.price * i.quantity, 0)
  // Loyalty prizes in the cart (same rules as the server, lib/pos-rewards.ts): free units leave the campaigns.
  const rewards = rewardPlan(cart, loyaltyOn ? cartLoyalty : [])
  // Campaign promos only apply to simple (non-split) comandas — splitting a bill
  // would create ambiguity over which half earns a NxM/percentage offer.
  const campaignResult = (multicomandaEnabled && activeComanda?.fromSplit)
    ? { totalDiscount: 0, applied: [] }
    : calculateCampaignDiscount(rewards.campaignCart, campaigns ?? [], campaignsData?.dayOfWeek)
  // The discount that is applied: what was typed, never above the cashier's limit (the same rule as the server,
  // maxDiscountCents). The base is the items after offers and prizes, so a cart that shrinks after the discount was
  // typed lowers the applied amount instead of getting the sale refused.
  const discountBaseCents = Math.max(Math.round((subtotal - rewards.rewardDiscount - campaignResult.totalDiscount) * 100), 0)
  const discountLimitCents = discountLimitPercent === null ? discountBaseCents : Math.min(discountBaseCents, maxDiscountCents(discountBaseCents, discountLimitPercent))
  const discount = Math.min(Math.round(discountTyped * 100), discountLimitCents) / 100
  // The limit is worth showing only when it bites (100 % = no limit).
  const showDiscountLimit = discountLimitPercent !== null && discountLimitPercent < 100
  // The prize is a discount like the others: subtotal stays the full price list.
  const total = computePosTotal(subtotal - rewards.rewardDiscount, discount, campaignResult.totalDiscount, tip)
  const itemCount = cart.reduce((s, i) => s + i.quantity, 0)

  const handleCheckout = async () => {
    // Computed now, not when the page loaded. Without a hand-picked date the sale is today, whatever the picker shows.
    const today = businessToday()
    const isToday = !saleDateTouched || saleDate === today || !saleDate
    if (!isToday && !(await ask({
      title: 'La fecha no es hoy',
      message: `Esta venta se registrará con fecha ${formatDay(saleDate)}, no hoy (${formatDay(today)}). ¿Seguro que quieres registrarla en ese día?`,
      confirmLabel: 'Sí, registrar en ese día',
    }))) return
    const loyalty = await prepareLoyalty()
    if (!loyalty) return

    saleMutation.mutate({
      items: cart.map(i => ({
        productId: i.productId,
        quantity: i.quantity,
        unitPrice: i.price,
        ...(i.modifiers?.length && { modifiers: i.modifiers }),
      })),
      paymentMethod, discount, tip,
      ...(notes && { notes }),
      ...(!isToday && { saleDate: new Date(saleDate).toISOString() }),
      ...(canManageCashier && selectedCashierId && { onBehalfOfUserId: selectedCashierId }),
      clientRequestId: getCheckoutKey(),
      ...loyalty,
    })
  }

  // Multicomanda actions
  const addComanda = () => {
    const num = comandasState.comandas.length + 1
    const newComanda: Comanda = { id: generateId(), name: `Comanda ${num}`, cart: [], discount: 0, tip: 0, paymentMethod: 'cash' }
    setComandasState(prev => ({ comandas: [...prev.comandas, newComanda], activeId: newComanda.id }))
  }

  // --- Split comanda ---
  // Next auto-name "Comanda N" avoiding collisions with existing "Comanda <num>" names.
  const nextComandaName = () => {
    let max = comandasState.comandas.length
    for (const c of comandasState.comandas) {
      const m = /^Comanda (\d+)$/.exec(c.name)
      if (m) max = Math.max(max, Number(m[1]))
    }
    return `Comanda ${max + 1}`
  }
  const enterSplitMode = () => { setSplitSelection({}); setSplitMode(true) }
  // "Imprimir cuenta" on the Point terminal (before paying). Same call as before the cart actions were grouped.
  const printBill = async () => {
    setPrintingBill(true)
    try {
      await api('/api/admin/point/print-ticket', {
        method: 'POST', token,
        body: JSON.stringify({
          items: cart.map(i => ({ name: i.name, quantity: i.quantity, price: i.price, modifiers: i.modifiers })),
          total, discount, tip, tenantName: tenantConfig?.name ?? '', isBill: true,
        }),
      })
      setToast('🧾 Cuenta enviada a la terminal')
    } catch (e: any) { alert(e.message ?? 'Error al imprimir la cuenta') }
    finally { setPrintingBill(false) }
  }
  const cancelSplit = () => { setSplitMode(false); setSplitSelection({}) }
  const setSplitQty = (idx: number, qty: number, max: number) => {
    const clamped = Math.max(0, Math.min(qty, max))
    setSplitSelection(prev => {
      const next = { ...prev }
      if (clamped <= 0) delete next[idx]
      else next[idx] = clamped
      return next
    })
  }
  const splitSelectedCount = Object.values(splitSelection).reduce((s, n) => s + n, 0)
  const confirmSplit = () => {
    if (!activeComanda || splitSelectedCount <= 0) return
    // Build the moved items (respecting per-line quantities + modifiers) and
    // the remaining cart for the original comanda.
    const movedItems: CartItem[] = []
    const remainingCart: CartItem[] = []
    activeComanda.cart.forEach((item, idx) => {
      const moveQty = splitSelection[idx] ?? 0
      if (moveQty > 0) movedItems.push({ ...item, quantity: moveQty })
      const keepQty = item.quantity - moveQty
      if (keepQty > 0) remainingCart.push({ ...item, quantity: keepQty })
    })
    if (movedItems.length === 0) return
    const newComanda: Comanda = {
      id: generateId(), name: nextComandaName(), cart: movedItems,
      discount: 0, tip: 0, paymentMethod: 'cash', fromSplit: true,
      // Products split off a sale from another day keep that day.
      ...(saleDateTouched && { saleDate }),
    }
    setComandasState(prev => ({
      ...prev,
      comandas: prev.comandas.map(c =>
        c.id === prev.activeId ? { ...c, cart: remainingCart, fromSplit: true } : c
      ).concat(newComanda),
      activeId: newComanda.id,
    }))
    setSplitMode(false); setSplitSelection({})
    setToast(`✂️ ${movedItems.reduce((s, i) => s + i.quantity, 0)} producto(s) movido(s) a ${newComanda.name}`)
  }

  const switchComanda = (id: string) => {
    setSplitMode(false); setSplitSelection({})
    setComandasState(prev => ({ ...prev, activeId: id }))
  }

  const renameComanda = (id: string, name: string) => {
    setComandasState(prev => ({
      ...prev,
      comandas: prev.comandas.map(c => c.id === id ? { ...c, name: name || c.name } : c),
    }))
    setEditingName(null)
  }

  const closeComanda = (id: string) => {
    setComandasState(prev => {
      const remaining = prev.comandas.filter(c => c.id !== id)
      if (remaining.length === 0) {
        const newComanda: Comanda = { id: generateId(), name: 'Comanda 1', cart: [], discount: 0, tip: 0, paymentMethod: 'cash' }
        return { comandas: [newComanda], activeId: newComanda.id }
      }
      const newActiveId = prev.activeId === id ? remaining[0].id : prev.activeId
      return { comandas: remaining, activeId: newActiveId }
    })
  }

  // Tabs UI component
  const comandaTabs = multicomandaEnabled ? (
    <div className="flex items-center gap-1 overflow-x-auto pb-2 mb-3 border-b border-[var(--color-border)] flex-shrink-0">
      {comandasState.comandas.map(c => (
        // The whole tab switches comanda (it used to be only the name's text); ✏ and ✕ stop the click.
        <div key={c.id} onClick={() => { if (editingName !== c.id) switchComanda(c.id) }} className={`flex min-h-[40px] items-center gap-1 px-3 py-1 rounded-lg text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${c.id === comandasState.activeId ? 'bg-[var(--color-primary)] text-white' : 'bg-[var(--color-surface)] border border-[var(--color-border)] text-[var(--color-text)] hover:border-[var(--color-primary)]'}`}>
          {editingName === c.id ? (
            <input ref={renameRef} defaultValue={c.name} className="bg-transparent border-none outline-none w-20 text-xs"
              onBlur={e => renameComanda(c.id, e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') renameComanda(c.id, (e.target as HTMLInputElement).value) }} />
          ) : (
            <>
              <span>{c.name}</span>
              {c.id === comandasState.activeId && (
                <button onClick={(e) => { e.stopPropagation(); setEditingName(c.id) }} aria-label="Renombrar comanda" className="-my-1 inline-flex h-8 w-8 items-center justify-center rounded-md opacity-70 hover:opacity-100 hover:bg-white/15">✏️</button>
              )}
            </>
          )}
          {c.cart.length > 0 && <span className={`w-4 h-4 rounded-full text-[10px] flex items-center justify-center ${c.id === comandasState.activeId ? 'bg-white/30' : 'bg-[var(--color-primary)] text-white'}`}>{c.cart.reduce((s, i) => s + i.quantity, 0)}</span>}
          {comandasState.comandas.length > 1 && (
            <button onClick={(e) => {
              e.stopPropagation()
              const itemsInComanda = c.cart.reduce((s, i) => s + i.quantity, 0)
              if (itemsInComanda > 0) {
                setConfirmAction({
                  title: 'Cerrar comanda',
                  message: `"${c.name}" tiene ${itemsInComanda} producto(s). Si la cierras se eliminarán. ¿Continuar?`,
                  onConfirm: () => closeComanda(c.id),
                })
              } else {
                closeComanda(c.id)
              }
            }} aria-label={`Cerrar ${c.name}`} className={`-my-1 -mr-2 inline-flex h-8 w-8 items-center justify-center rounded-md text-xs opacity-60 hover:opacity-100 hover:bg-black/5 ${c.id === comandasState.activeId ? 'text-white' : 'text-[var(--color-text)]'}`}>✕</button>
          )}
        </div>
      ))}
      <button onClick={addComanda} className="min-h-[40px] px-3 py-1 rounded-lg text-xs font-medium border border-dashed border-[var(--color-border)] text-[var(--color-text)] hover:border-[var(--color-primary)] hover:text-[var(--color-primary)] whitespace-nowrap transition-colors">
        + Nueva
      </button>
    </div>
  ) : null

  // Products grid
  const productsGrid = (
    <div className="flex flex-col h-full min-h-0">
      <input placeholder="Buscar producto..." value={search} onChange={e => setSearch(e.target.value)} className="input mb-4 flex-shrink-0" />
      <div className="overflow-y-auto flex-1 min-h-0">
        <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3 pb-28 lg:pb-0">
        {data?.items?.map((p: any) => {
          const inCartItems = cart.filter(i => i.productId === p.id)
          const totalQty = inCartItems.reduce((s, i) => s + i.quantity, 0)
          const simpleItem = inCartItems.find(i => !i.modifiers?.length)
          const simpleIdx = simpleItem ? cart.indexOf(simpleItem) : -1
          return (
            <div key={p.id} className={`card overflow-hidden cursor-pointer transition-all hover:border-[var(--color-primary)] hover:shadow-md ${p.stock <= 0 ? 'opacity-40 pointer-events-none' : ''}`}
              onClick={() => addToCart(p)}>
              <div className="relative">
                {p.images?.[0] ? <img src={p.images[0]} alt={p.name} className="w-full h-16 md:h-28 object-cover" /> : <div className="w-full h-16 md:h-28 bg-gray-100 flex items-center justify-center text-xl md:text-2xl">📦</div>}
                {totalQty > 0 && (
                  <span className="absolute top-1 right-1 bg-[var(--color-primary)] text-white text-xs font-bold w-5 h-5 rounded-full flex items-center justify-center">{totalQty}</span>
                )}
              </div>
              <div className="p-2">
                <p className="font-medium text-[11px] md:text-xs text-[var(--color-text-dark)] line-clamp-2 leading-tight">{p.name}</p>
                <div className="flex items-center justify-between mt-1">
                  <p className="text-[var(--color-primary)] font-bold text-xs md:text-sm">${Number(p.price).toFixed(2)}</p>
                  {simpleItem && !p.hasModifiers && (
                    <div className="flex items-center gap-1" onClick={e => e.stopPropagation()}>
                      <button onClick={() => updateQty(simpleIdx, simpleItem.quantity - 1)} className="w-5 h-5 md:w-6 md:h-6 rounded-full bg-[var(--color-surface)] border border-[var(--color-border)] text-[10px] md:text-xs flex items-center justify-center hover:bg-gray-100">−</button>
                      <span className="text-[10px] md:text-xs font-bold w-3 md:w-4 text-center">{simpleItem.quantity}</span>
                      <button onClick={() => updateQty(simpleIdx, simpleItem.quantity + 1)} className="w-5 h-5 md:w-6 md:h-6 rounded-full bg-[var(--color-surface)] border border-[var(--color-border)] text-[10px] md:text-xs flex items-center justify-center hover:bg-gray-100">+</button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )
        })}
        </div>
      </div>
    </div>
  )

  // Cart panel
  const cartContent = (
    <div className="flex flex-col h-full min-h-0">
      {comandaTabs}
      {canManageCashier && cashiers?.length > 0 && (
        <div className="flex items-center gap-2 mb-2 flex-shrink-0">
          <span className="text-xs text-[var(--color-text)] whitespace-nowrap">👤 Cajero:</span>
          <select
            value={selectedCashierId}
            onChange={e => setSelectedCashierId(e.target.value)}
            className="text-xs bg-[var(--color-surface)] border border-[var(--color-border)] rounded-lg px-2 py-1 flex-1 text-[var(--color-text-dark)]"
            title="La venta se registrará a nombre de este cajero"
          >
            <option value="">Yo (usuario actual)</option>
            {cashiers.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
      )}
      <div className="flex items-center justify-between mb-2 flex-shrink-0">
        <h2 className="font-semibold text-[var(--color-text-dark)] text-lg">
          {multicomandaEnabled && activeComanda ? activeComanda.name : 'Resumen de venta'}
        </h2>
        <div className="flex items-center gap-2">
          {cart.length > 0 && (
            <>
              <span className="text-xs text-[var(--color-text)] bg-[var(--color-surface)] px-2 py-1 rounded-full">{itemCount}</span>
              <PosCartActions
                loyalty={loyaltyOn ? () => setLoyaltyModalOpen(true) : undefined}
                loyaltyCount={cartLoyalty.length}
                actions={[
                  ...((tenantConfig?.config?.payments?.pointEnabled || mockEnabled) ? [{ key: 'bill' as const, onClick: printBill, disabled: printingBill }] : []),
                  { key: 'note' as const, onClick: () => setNotesModalOpen(true), active: !!notes },
                  ...(canDiscount ? [{ key: 'discount' as const, onClick: openDiscount, active: discount > 0 }] : []),
                  { key: 'date' as const, onClick: () => setDateModalOpen(true), active: saleDateTouched && saleDate !== businessToday() },
                  ...(multicomandaEnabled && itemCount > 1 && !splitMode ? [{ key: 'split' as const, onClick: enterSplitMode }] : []),
                  { key: 'clear' as const, onClick: () => {
                    if (cart.length > 0) {
                      setConfirmAction({
                        title: 'Vaciar carrito',
                        message: `Se eliminarán ${itemCount} producto(s) de la venta. ¿Continuar?`,
                        onConfirm: () => setCart([]),
                      })
                    }
                  } },
                ]}
              />
            </>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto min-h-[120px] space-y-1">
        {choosingRewardFor && (
          <div className="flex items-center justify-between gap-2 bg-green-50 text-green-800 rounded-lg px-3 py-2 text-xs" role="status">
            <span>🎁 Toca el producto que va gratis para {cartLoyalty.find(c => c.cardId === choosingRewardFor)?.customerName.split(' ')[0]}</span>
            <button onClick={() => setChoosingRewardFor(null)} className="min-h-[40px] px-2 underline">Cancelar</button>
          </div>
        )}
        {cart.length === 0 && (
          <div className="text-center py-8">
            <p className="text-3xl mb-2">🛒</p>
            <p className="text-sm text-[var(--color-text)]">Sin productos en la venta</p>
          </div>
        )}
        {cart.map((item, idx) => {
          const basePrice = item.modifiers?.length ? item.price - item.modifiers.reduce((s, m) => s + m.price * (m.quantity ?? 1), 0) : item.price
          return (
          <div key={`${item.productId}-${idx}`} className="flex items-center justify-between py-2 border-b border-[var(--color-border)] last:border-0">
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-[var(--color-text-dark)] truncate">{item.name} {item.modifiers?.length ? <span className="text-xs text-[var(--color-text)]">${basePrice.toFixed(2)}</span> : null}</p>
              {item.modifiers?.length ? (
                <div className="space-y-0.5">
                  {item.modifiers.map((m, mi) => (
                    <p key={`${m.id}-${mi}`} className="text-[10px] text-[var(--color-primary)]">+ {(m.quantity ?? 1) > 1 ? `${m.name} ×${m.quantity}` : m.name} ${(m.price * (m.quantity ?? 1)).toFixed(2)}</p>
                  ))}
                </div>
              ) : null}
              <p className="text-[11px] text-[var(--color-text)]">${item.price.toFixed(2)} c/u</p>
              {(rewards.rewardUnits[idx] ?? 0) > 0 && (
                <p className="text-[11px] text-green-700">
                  🎁 {rewards.rewardUnits[idx]} gratis · {cartLoyalty.filter(c => rewards.rewardIndex.get(c.cardId) === idx).map(c => c.customerName.split(' ')[0]).join(', ')}
                </p>
              )}
              {choosingRewardFor && item.quantity - (rewards.rewardUnits[idx] ?? 0) > 0 && (
                <button onClick={() => {
                  setCartLoyalty(prev => prev.map(c => c.cardId === choosingRewardFor ? { ...c, rewardLineKey: lineKey(item) } : c))
                  setChoosingRewardFor(null)
                }} className="mt-1 min-h-[40px] px-3 rounded-lg bg-green-600 text-white text-xs font-medium hover:bg-green-700">
                  🎁 Este va gratis
                </button>
              )}
            </div>
            <div className="flex items-center gap-1.5 ml-2">
              {splitMode ? (
                <div className="flex items-center gap-1" title="Unidades a mover a la nueva comanda">
                  <span className="text-[10px] text-[var(--color-text)]">mover</span>
                  <button onClick={() => setSplitQty(idx, (splitSelection[idx] ?? 0) - 1, item.quantity)} className="w-5 h-5 rounded-full bg-[var(--color-surface)] border border-[var(--color-border)] text-[10px] flex items-center justify-center hover:bg-gray-100">−</button>
                  <span className={`text-xs font-bold w-6 text-center ${(splitSelection[idx] ?? 0) > 0 ? 'text-[var(--color-primary)]' : ''}`}>{splitSelection[idx] ?? 0}/{item.quantity}</span>
                  <button onClick={() => setSplitQty(idx, (splitSelection[idx] ?? 0) + 1, item.quantity)} className="w-5 h-5 rounded-full bg-[var(--color-surface)] border border-[var(--color-border)] text-[10px] flex items-center justify-center hover:bg-gray-100">+</button>
                </div>
              ) : (
                <>
                  <button onClick={() => updateQty(idx, item.quantity - 1)} className="w-5 h-5 rounded-full bg-[var(--color-surface)] border border-[var(--color-border)] text-[10px] flex items-center justify-center hover:bg-gray-100">−</button>
                  <span className="text-xs font-bold w-3 text-center">{item.quantity}</span>
                  <button onClick={() => updateQty(idx, item.quantity + 1)} className="w-5 h-5 rounded-full bg-[var(--color-surface)] border border-[var(--color-border)] text-[10px] flex items-center justify-center hover:bg-gray-100">+</button>
                </>
              )}
            </div>
            <p className="text-sm font-bold ml-2 w-14 text-right">
              {(rewards.rewardUnits[idx] ?? 0) > 0 && <span className="block text-[10px] font-normal line-through text-[var(--color-text)]">${(item.price * item.quantity).toFixed(2)}</span>}
              ${(item.price * item.quantity - (rewards.rewardUnits[idx] ?? 0) * rewards.unitAmount[idx]).toFixed(2)}
            </p>
          </div>
          )
        })}
      </div>

      {splitMode && (
        <div className="border-t border-[var(--color-border)] pt-2 mt-1 space-y-2 flex-shrink-0">
          <p className="text-[11px] text-[var(--color-text)]">Elige cuántas unidades mover a una <span className="font-semibold">comanda nueva</span>. El resto queda en <span className="font-semibold">{activeComanda?.name}</span>.</p>
          <div className="flex items-center justify-between text-xs font-medium">
            <span>Seleccionados: <span className="text-[var(--color-primary)] font-bold">{splitSelectedCount}</span> / {itemCount}</span>
          </div>
          <div className="flex gap-2">
            <button onClick={cancelSplit} className="btn-secondary flex-1 py-2 text-sm">Cancelar</button>
            <button onClick={confirmSplit} disabled={splitSelectedCount <= 0 || splitSelectedCount >= itemCount}
              className="btn-primary flex-1 py-2 text-sm disabled:opacity-40"
              title={splitSelectedCount >= itemCount ? 'No puedes mover todos los productos; dejaría la comanda vacía' : ''}>
              ✂️ Dividir a comanda nueva
            </button>
          </div>
          {splitSelectedCount >= itemCount && itemCount > 0 && (
            <p className="text-[10px] text-red-500">No puedes mover todos los productos — la comanda original quedaría vacía.</p>
          )}
        </div>
      )}

      {!splitMode && cart.length > 0 && (
        <div className="border-t border-[var(--color-border)] pt-2 mt-1 space-y-1.5 flex-shrink-0">
          {loyaltyOn && cartLoyalty.length > 0 && (
            <div className="space-y-1">
              <div className="flex flex-wrap gap-1.5">
                {cartLoyalty.map(c => {
                  const redeeming = rewards.rewardIndex.has(c.cardId)
                  const hasPrize = c.rewardAvailable > 0 && c.canRedeem && !redeeming
                  const late = minutesAgo(c.scannedAt) * 60_000 > LATE_SCAN_MS
                  return (
                    <button key={c.cardId} onClick={() => setCardSheet(c.cardId)} aria-label={`Tarjeta de ${c.customerName}`}
                      className={`min-h-[40px] px-3 rounded-full border text-xs flex items-center gap-1 ${redeeming ? 'border-green-300 bg-green-50 text-green-800' : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-dark)]'}`}>
                      🎟️ <span className="font-medium">{c.customerName.split(' ')[0]}</span>
                      <span className="text-[var(--color-text)]">· {c.points} pts</span>
                      {redeeming && <span>· 🎁 canjea</span>}
                      {hasPrize && <span title="Tiene premio">🎁</span>}
                      {late && <span className="text-amber-700" title="Escaneada hace más de 2 h">⏱</span>}
                    </button>
                  )
                })}
              </div>
              {rewards.tooManyCards && (
                <p className="text-[11px] text-amber-700 bg-amber-50 rounded-lg px-2 py-1" role="status">
                  ⚠ Hay {rewards.stampingCards} {rewards.stampingCards === 1 ? 'tarjeta' : 'tarjetas'} para sumar sello y {rewards.paidUnits} {rewards.paidUnits === 1 ? 'producto pagado' : 'productos pagados'}: se necesita al menos 1 producto por tarjeta. Agrega otro producto o quita una tarjeta.
                </p>
              )}
            </div>
          )}
          <div className="grid grid-cols-2 gap-2">
            <div><label className="label text-[10px]">Pago</label>
              <select value={paymentMethod} onChange={e => setPaymentMethod(e.target.value)} className="input py-1 text-sm">
                <option value="cash">Efectivo</option><option value="card">Tarjeta</option><option value="transfer">Transferencia</option>
              </select>
            </div>
            <div><label className="label text-[10px]">Propina</label><input type="number" value={tip || ''} onChange={e => setTip(Number(e.target.value))} className="input py-1 text-sm" placeholder="$0" /></div>
          </div>
          {(() => {
            // Discount and another date change the money or the day of the sale: always visible above the total once
            // set (tap to edit, ✕ to remove). Both are per comanda.
            const notToday = saleDateTouched && saleDate !== businessToday()
            if (!(discount > 0) && !notToday) return null
            const tag = 'inline-flex min-h-[36px] items-center gap-1 rounded-full pl-3 text-xs font-medium'
            const x = 'inline-flex h-9 w-9 items-center justify-center rounded-full hover:bg-black/5'
            return (
              <div className="flex flex-wrap gap-2" data-testid="sale-extras">
                {discount > 0 && (
                  <span className={`${tag} bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200`}>
                    <button type="button" onClick={openDiscount}>Descuento {formatMoney(Math.round(discount * 100))}</button>
                    <button type="button" onClick={() => setDiscount(0)} aria-label="Quitar descuento" className={x}>✕</button>
                  </span>
                )}
                {notToday && (
                  <span className={`${tag} bg-amber-50 text-amber-800 ring-1 ring-amber-300`}>
                    <button type="button" onClick={() => setDateModalOpen(true)}>⚠ Fecha {formatDay(saleDate)} (no es hoy)</button>
                    <button type="button" onClick={resetSaleDate} aria-label="Volver a hoy" className={x}>✕</button>
                  </span>
                )}
              </div>
            )
          })()}

          {campaignResult.applied.length > 0 && (
            <div className="space-y-0.5">
              {campaignResult.applied.map((c, idx) => (
                <div key={idx} className="flex justify-between text-xs text-green-600">
                  <span>🎁 {c.name}</span>
                  <span>-${c.discount.toFixed(2)}</span>
                </div>
              ))}
            </div>
          )}

          <div className="flex justify-between items-center font-bold text-base text-[var(--color-text-dark)] border-t border-[var(--color-border)] pt-2">
            <span>Total</span>
            <span className="text-[var(--color-primary)]">${total.toFixed(2)}</span>
          </div>
          {rewards.rewardDiscount > 0 && (
            <div className="flex justify-between text-xs text-green-600">
              <span>🎟️ Premio de lealtad</span>
              <span>-${rewards.rewardDiscount.toFixed(2)}</span>
            </div>
          )}
          {(discount > 0 || tip > 0 || campaignResult.totalDiscount > 0 || rewards.rewardDiscount > 0) && (
            <div className="flex gap-3 text-[10px] text-[var(--color-text)]">
              <span>Sub: ${subtotal.toFixed(2)}</span>
              {discount > 0 && <span className="text-green-600">-${discount.toFixed(2)}</span>}
              {campaignResult.totalDiscount > 0 && <span className="text-green-600">-${campaignResult.totalDiscount.toFixed(2)} ofertas</span>}
              {rewards.rewardDiscount > 0 && <span className="text-green-600">-${rewards.rewardDiscount.toFixed(2)} premio</span>}
              {tip > 0 && <span>+${tip.toFixed(2)} prop</span>}
            </div>
          )}

          {paymentMethod === 'cash' && (
            <div>
              <div className="flex items-center gap-2">
                <label className="label whitespace-nowrap text-[10px]">Paga con</label>
                <input type="number" value={paidWith} onChange={e => setPaidWith(e.target.value)} className="input py-1 text-sm flex-1" placeholder="$0.00" />
                {paidWith && Number(paidWith) >= total && (
                  <span className="text-sm font-bold text-green-700 whitespace-nowrap">Cambio: ${(Number(paidWith) - total).toFixed(2)}</span>
                )}
              </div>
              {paidWith && Number(paidWith) > 0 && Number(paidWith) < total && (
                <p className="text-[10px] text-red-500 mt-0.5">Faltan ${(total - Number(paidWith)).toFixed(2)}</p>
              )}
            </div>
          )}

          <div className="flex gap-2 pt-1">
            <button onClick={() => {
              if (tipReminderEnabled && tip === 0) { setTipReminderAction('checkout'); setTipReminderAmount(''); return }
              handleCheckout()
            }} disabled={!cart.length || saleMutation.isPending || cashGateBlocked || (paymentMethod === 'cash' && requireCashAmount && (!paidWith || Number(paidWith) < total))}
              className="flex-1 py-2.5 rounded-lg bg-[var(--color-primary)] text-white font-medium text-sm hover:opacity-90 transition-opacity disabled:opacity-50">
              {saleMutation.isPending ? '...' : 'Cobrar'}
            </button>
            {(tenantConfig?.config?.payments?.pointEnabled || mockEnabled) && (
              <button onClick={async () => {
                if (tipReminderEnabled && tip === 0) { setTipReminderAction('point'); setTipReminderAmount(''); return }
                try {
                  await chargePoint(total, tip)
                } catch (e: any) { alert(e.message ?? 'Error al enviar a terminal') }
              }} className="flex-1 py-2.5 rounded-lg bg-[#009ee3] text-white text-sm font-medium hover:bg-[#007eb5] transition-colors">
                {mockEnabled ? '💳 Terminal (test)' : '💳 Terminal'}
              </button>
            )}
          </div>
          {saleMutation.isError && <p className="text-red-500 text-[10px] text-center">{(saleMutation.error as Error).message}</p>}
          {saleMutation.isSuccess && <p className="text-green-600 text-[10px] text-center font-medium">✓ Venta registrada</p>}
        </div>
      )}
    </div>
  )

  // Cash session UI: one "Caja" button (style D, 48 px on a phone) that opens the "Caja" panel: cash in, cash out and
  // close the drawer (red, kept apart at the end). Before, closing was a tap on a green chip that looked like a status.
  // Opening stays as the banner: with the drawer closed it is the only action and sales are blocked anyway.
  const cashButton = cashSessionsEnabled && cashSessionOpen ? (
    <button type="button" onClick={() => setCashSheetOpen(true)} aria-haspopup="dialog" data-testid="cash-sheet-open"
      title={`Caja abierta · fondo ${formatMoney(Math.round(Number(currentCashSession.openingFloat) * 100))}`}
      className="inline-flex h-12 lg:h-10 items-center gap-2 rounded-xl bg-[var(--color-surface)] px-3 text-sm font-semibold text-[var(--color-text-dark)] ring-1 ring-[var(--color-border)] hover:bg-gray-100 whitespace-nowrap">
      <span aria-hidden="true" className="text-lg leading-none">🧰</span>Caja
      <span className="h-2 w-2 rounded-full bg-green-500" aria-label="abierta" />
    </button>
  ) : null
  const cashOpenedAt = currentCashSession?.openedAt ? new Date(currentCashSession.openedAt).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }) : null
  const cashSheet = cashSheetOpen && cashSessionOpen ? (
    <ActionSheet title="Caja" onClose={() => setCashSheetOpen(false)}
      subtitle={`Abierta${cashOpenedAt ? ` a las ${cashOpenedAt}` : ''} · fondo ${formatMoney(Math.round(Number(currentCashSession.openingFloat) * 100))}`}
      rows={[
        { key: 'in', label: 'Entrada de efectivo', hint: 'Metes dinero al cajón (cambio, fondo extra)', emoji: '💵', tone: 'bg-green-100', onClick: () => setCashMovementModal('in'), testId: 'cash-movement-in' },
        { key: 'out', label: 'Salida de efectivo', hint: 'Sacas dinero del cajón (compras, retiros)', emoji: '💸', tone: 'bg-amber-100', onClick: () => setCashMovementModal('out'), testId: 'cash-movement-out' },
        { key: 'close', label: 'Cerrar caja', hint: 'Cuentas el efectivo y terminas el turno', emoji: '🔒', tone: 'bg-red-100', danger: true, testId: 'cash-close-open',
          onClick: () => { setCloseReport(null); setCloseCount(''); setCloseCashModal(true) } },
      ]} />
  ) : null

  const cashClosedBanner = cashSessionsEnabled && !cashSessionOpen ? (
    <div className="flex items-center justify-between gap-2 text-sm bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3 flex-shrink-0">
      <span className="text-amber-700 font-medium">🔒 Caja cerrada — ábrela para vender</span>
      <button onClick={() => { setOpenFloat(''); setOpenCashModal(true) }} className="min-h-[44px] bg-amber-500 text-white px-4 rounded-lg text-sm font-semibold hover:bg-amber-600 whitespace-nowrap">Abrir caja</button>
    </div>
  ) : null

  return (
    <>
      {/* Toast feedback */}
      {toast && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[70] bg-[var(--color-text-dark)] text-white text-sm font-medium px-4 py-2.5 rounded-lg shadow-lg animate-in fade-in slide-in-from-top-2 duration-200">
          {toast}
        </div>
      )}

      {/* Desktop layout */}
      <div className="hidden lg:flex gap-6 h-[calc(100vh-6rem)]">
        <div className="flex-1 flex flex-col min-h-0">
          <div className="flex items-center gap-3 mb-4 flex-shrink-0">
            <h1 className="text-2xl font-bold text-[var(--color-text-dark)]">Punto de Venta</h1>
            {cashButton}
          </div>
          {cashClosedBanner}
          {productsGrid}
        </div>
        <div className="w-96 flex-shrink-0">
          <div className="sticky top-0 card p-5 h-[calc(100vh-6rem)] flex flex-col">
            {cartContent}
          </div>
        </div>
      </div>

      {/* Mobile layout */}
      <div className="lg:hidden flex flex-col h-[calc(100vh-7rem)]">
        <div className="flex items-center gap-2 mb-3 flex-shrink-0">
          <h1 className="text-xl font-bold text-[var(--color-text-dark)]">Punto de Venta</h1>
          <div className="ml-auto">{cashButton}</div>
        </div>
        {cashClosedBanner}
        {/* Mobile comanda tabs */}
        {comandaTabs}
        {productsGrid}

        {/* Floating cart bar */}
        {itemCount > 0 && !mobileCartOpen && (
          <button onClick={() => setMobileCartOpen(true)}
            className="fixed bottom-6 left-4 right-4 md:left-[16rem] bg-[var(--color-primary)] text-white py-3.5 px-6 rounded-xl shadow-lg flex items-center justify-between z-30 hover:opacity-90 transition-opacity">
            <div className="flex items-center gap-2">
              <span className="text-lg">🛒</span>
              <span className="font-medium">{multicomandaEnabled && activeComanda ? activeComanda.name : `${itemCount} producto(s)`}</span>
            </div>
            <span className="font-bold text-lg">${total.toFixed(2)}</span>
          </button>
        )}

        {/* Mobile cart overlay */}
        {mobileCartOpen && (
          <div className="fixed inset-0 z-50 bg-white flex flex-col">
            {/* The summary below already has the title (and the comanda name): this bar only goes back. */}
            <div className="flex items-center px-2 border-b border-[var(--color-border)] flex-shrink-0">
              <button onClick={() => setMobileCartOpen(false)} className="min-h-[44px] px-2 text-sm text-[var(--color-text)] hover:text-[var(--color-text-dark)]">← Volver a productos</button>
            </div>
            <div className="flex-1 p-4 min-h-0 overflow-hidden">
              {cartContent}
            </div>
          </div>
        )}
      </div>

      {/* Open cash session modal */}
      {openCashModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-[60] p-4" onClick={() => setOpenCashModal(false)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-xs p-6" onClick={e => e.stopPropagation()}>
            <h2 className="text-lg font-bold text-[var(--color-text-dark)] mb-1">🧰 Abrir caja</h2>
            <p className="text-xs text-[var(--color-text)] mb-4">Declara el fondo inicial de efectivo con el que empiezas el día.</p>
            <label className="label">Fondo inicial</label>
            <input type="number" min="0" step="0.01" value={openFloat} onChange={e => setOpenFloat(e.target.value)} className="input w-full" placeholder="$0.00" autoFocus />
            <p className="text-[10px] text-[var(--color-text)] mt-1">Sugerido: lo que quedó en el cierre anterior. Edítalo si es distinto.</p>
            <div className="flex gap-2 mt-4">
              <button onClick={() => openCashMutation.mutate(Number(openFloat))} disabled={openFloat === '' || openCashMutation.isPending} className="btn-primary flex-1">{openCashMutation.isPending ? 'Abriendo...' : 'Abrir caja'}</button>
              <button onClick={() => setOpenCashModal(false)} className="btn-secondary">Cancelar</button>
            </div>
            {openCashMutation.isError && <p className="text-red-500 text-xs mt-2">{(openCashMutation.error as Error).message}</p>}
          </div>
        </div>
      )}

      {/* Close cash session modal (blind count) + report */}
      {closeCashModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-[60] p-4" onClick={() => { if (closeReport) { setCloseCashModal(false); setCloseReport(null) } }}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6" onClick={e => e.stopPropagation()}>
            {!closeReport ? (
              <>
                <h2 className="text-lg font-bold text-[var(--color-text-dark)] mb-1">Cerrar caja</h2>
                <p className="text-xs text-[var(--color-text)] mb-4">Cuenta el efectivo físico en la caja e ingrésalo. El sistema calculará si cuadra.</p>
                <label className="label">Efectivo contado</label>
                <input type="number" min="0" step="0.01" value={closeCount} onChange={e => setCloseCount(e.target.value)} className="input w-full" placeholder="$0.00" autoFocus />
                <div className="flex gap-2 mt-4">
                  <button onClick={() => closeCashMutation.mutate(Number(closeCount))} disabled={closeCount === '' || closeCashMutation.isPending} className="btn-primary flex-1">{closeCashMutation.isPending ? 'Cerrando...' : 'Cerrar caja'}</button>
                  <button onClick={() => setCloseCashModal(false)} className="btn-secondary">Cancelar</button>
                </div>
                {closeCashMutation.isError && <p className="text-red-500 text-xs mt-2">{(closeCashMutation.error as Error).message}</p>}
              </>
            ) : (
              <>
                <h2 className="text-lg font-bold text-[var(--color-text-dark)] mb-3">Resumen de cierre</h2>
                <div className="space-y-1.5 text-sm">
                  <div className="flex justify-between"><span className="text-[var(--color-text)]">Fondo inicial</span><span>${Number(closeReport.openingFloat).toFixed(2)}</span></div>
                  <div className="flex justify-between"><span className="text-[var(--color-text)]">Ventas efectivo</span><span>${Number(closeReport.cashSales).toFixed(2)}</span></div>
                  {closeSummaryRows(closeReport.movements).showIn && <div className="flex justify-between"><span className="text-[var(--color-text)]">Entradas de efectivo</span><span>+{formatMoney(closeReport.movements.inCents)}</span></div>}
                  {closeSummaryRows(closeReport.movements).showOut && <div className="flex justify-between"><span className="text-[var(--color-text)]">Salidas de efectivo</span><span>−{formatMoney(closeReport.movements.outCents)}</span></div>}
                  <div className="flex justify-between font-medium border-t border-[var(--color-border)] pt-1.5"><span>Efectivo esperado</span><span>${Number(closeReport.expectedCash).toFixed(2)}</span></div>
                  <div className="flex justify-between"><span className="text-[var(--color-text)]">Efectivo contado</span><span>${Number(closeReport.closingCount).toFixed(2)}</span></div>
                  <div className={`flex justify-between font-bold text-base pt-1.5 ${Number(closeReport.difference) === 0 ? 'text-green-600' : Number(closeReport.difference) > 0 ? 'text-amber-600' : 'text-red-600'}`}>
                    <span>{Number(closeReport.difference) === 0 ? 'Cuadra ✓' : Number(closeReport.difference) > 0 ? 'Sobrante' : 'Faltante'}</span>
                    <span>${Math.abs(Number(closeReport.difference)).toFixed(2)}</span>
                  </div>
                  <div className="pt-2 mt-1 border-t border-[var(--color-border)] text-xs text-[var(--color-text)] space-y-1">
                    <div className="flex justify-between"><span>Tarjeta (informativo)</span><span>${Number(closeReport.cardSales).toFixed(2)}</span></div>
                    <div className="flex justify-between"><span>Transferencia (informativo)</span><span>${Number(closeReport.transferSales).toFixed(2)}</span></div>
                  </div>
                  {closeReport.movements?.items?.length > 0 && (
                    <div className="pt-2 mt-1 border-t border-[var(--color-border)]" data-testid="close-report-movements">
                      <p className="text-xs font-medium text-[var(--color-text-dark)] mb-1">Movimientos de efectivo</p>
                      <ul className="space-y-1">
                        {closeReport.movements.items.map((m: any) => (
                          <li key={m.id} className={`text-xs flex justify-between gap-2 ${m.voidedAt ? 'line-through text-gray-400' : 'text-[var(--color-text)]'}`}>
                            <span className="truncate">{m.direction === 'out' ? '−' : '+'} {CASH_MOVEMENT_CATEGORY_LABELS[m.category]} · {m.reason}{m.voidedAt ? ' (anulado)' : ''}</span>
                            <span className="whitespace-nowrap">{formatMoney(m.amountCents)}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {closeReport.lateClose && <p className="text-[10px] text-amber-600 pt-1">⚠ Cierre tardío (correspondía al día {closeReport.businessDate})</p>}
                </div>
                <button onClick={() => { setCloseCashModal(false); setCloseReport(null) }} className="btn-primary w-full mt-4">Entendido</button>
              </>
            )}
          </div>
        </div>
      )}

      {cashSheet}
      {cashMovementModal && <CashMovementDialog token={token} initialDirection={cashMovementModal} onClose={() => setCashMovementModal(false)} onDone={(m) => setToast(`💵 ${m}`)} />}

      {discountModalOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={() => setDiscountModalOpen(false)}>
          <form className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6" onClick={e => e.stopPropagation()}
            onSubmit={(e) => { e.preventDefault(); const v = Number(discountDraft); setDiscount(Number.isFinite(v) && v > 0 ? (showDiscountLimit ? Math.min(v, discountLimitCents / 100) : v) : 0); setDiscountModalOpen(false) }}>
            <h2 className="text-lg font-bold text-[var(--color-text-dark)] mb-1">💲 Descuento</h2>
            <p className="text-xs text-[var(--color-text)] mb-4" data-testid="discount-help">
              {showDiscountLimit
                ? `Puedes dar hasta ${discountLimitPercent} % en esta venta: ${formatMoney(discountLimitCents)}.`
                : 'Monto en pesos que se resta al total de esta venta'}
            </p>
            <input type="number" inputMode="decimal" min="0" max={showDiscountLimit ? discountLimitCents / 100 : undefined} step="0.01" value={discountDraft}
              onChange={e => {
                // Not even typed above the limit: a bigger number is replaced by the maximum.
                const v = Number(e.target.value)
                setDiscountDraft(Number.isFinite(v) && v * 100 > discountLimitCents && showDiscountLimit ? String(discountLimitCents / 100) : e.target.value)
              }}
              className="input w-full text-lg" placeholder="$0" autoFocus data-testid="discount-input" />
            <div className="flex gap-2 mt-4">
              {discount > 0 && <button type="button" onClick={() => { setDiscount(0); setDiscountModalOpen(false) }} className="flex-1 min-h-[44px] rounded-lg border border-[var(--color-border)] text-sm font-medium">Quitar</button>}
              <button type="submit" className="flex-1 min-h-[44px] rounded-lg bg-[var(--color-primary)] text-white text-sm font-medium hover:opacity-90">Aplicar</button>
            </div>
          </form>
        </div>
      )}

      {dateModalOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={() => setDateModalOpen(false)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6" onClick={e => e.stopPropagation()}>
            <h2 className="text-lg font-bold text-[var(--color-text-dark)] mb-1">🗓️ Fecha de la venta</h2>
            <p className="text-xs text-[var(--color-text)] mb-4">Úsala solo si registras una venta de otro día.{multicomandaEnabled ? ' Solo cambia esta comanda.' : ''}</p>
            <DatePicker value={saleDate} onChange={(v) => { setSaleDate(v); setSaleDateTouched(v !== businessToday()) }} />
            {saleDateTouched && saleDate !== businessToday() && <p className="text-xs text-amber-700 mt-2">⚠ No es hoy: la venta se registrará el {formatDay(saleDate)}</p>}
            <div className="flex gap-2 mt-4">
              {saleDateTouched && <button type="button" onClick={() => { resetSaleDate(); setDateModalOpen(false) }} className="flex-1 min-h-[44px] rounded-lg border border-[var(--color-border)] text-sm font-medium">Usar hoy</button>}
              <button type="button" onClick={() => setDateModalOpen(false)} className="flex-1 min-h-[44px] rounded-lg bg-[var(--color-primary)] text-white text-sm font-medium hover:opacity-90">Listo</button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation modal */}
      {confirmAction && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-[60] p-4" onClick={() => setConfirmAction(null)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-xs p-6" onClick={e => e.stopPropagation()}>
            <h2 className="text-lg font-bold text-[var(--color-text-dark)] mb-1">{confirmAction.title}</h2>
            <p className="text-sm text-[var(--color-text)] mb-4">{confirmAction.message}</p>
            <div className="flex gap-2">
              <button onClick={() => { confirmAction.onConfirm(); setConfirmAction(null) }}
                className="flex-1 py-2.5 rounded-lg bg-red-500 text-white text-sm font-medium hover:bg-red-600 transition-colors">
                Sí, eliminar
              </button>
              <button onClick={() => setConfirmAction(null)}
                className="flex-1 py-2.5 rounded-lg border border-[var(--color-border)] text-sm text-[var(--color-text-dark)] hover:bg-[var(--color-surface)] transition-colors">
                Cancelar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Notes modal */}
      {confirmDialog}
      {cardSheet && (() => {
        const c = cartLoyalty.find(x => x.cardId === cardSheet)
        if (!c) return null
        const redeeming = rewards.rewardIndex.has(c.cardId)
        const options = cart.map((l, k) => ({ l, k })).filter(({ l, k }) => l.quantity - (rewards.rewardUnits[k] ?? 0) > 0)
        const prize = c.rewardDescription || 'premio'
        const close = () => setCardSheet(null)
        const min = minutesAgo(c.scannedAt)
        return (
          <div className="fixed inset-0 bg-black/40 z-50 flex items-end sm:items-center justify-center sm:p-4" onClick={close}>
            <div className="bg-white rounded-t-2xl sm:rounded-xl shadow-xl w-full sm:max-w-sm p-5 space-y-3" onClick={e => e.stopPropagation()}>
              <div>
                <h2 className="text-lg font-bold text-[var(--color-text-dark)]">🎟️ {c.customerName}</h2>
                <p className="text-sm text-[var(--color-text)]">{c.points} pts{c.via === 'phone' ? ' · buscada por celular' : ''}</p>
              </div>
              <ul className="text-xs text-[var(--color-text)] space-y-1">
                {redeeming ? <li className="text-green-700">🎁 Canjea {prize} en esta venta (no suma sello).</li>
                  : c.stampedToday ? <li>Ya tiene su sello de hoy: esta venta no suma otro.</li>
                  : <li>Suma su sello al cobrar.</li>}
                {c.rewardAvailable > 0 && !c.canRedeem && <li className="text-amber-700">Tiene {prize}: para canjearlo escanea el QR de su tarjeta.</li>}
                {min * 60_000 > LATE_SCAN_MS && <li className="text-amber-700">Se escaneó hace {agoLabel(min)}: al cobrar se preguntará si suma el sello.</li>}
              </ul>
              {c.rewardAvailable > 0 && c.canRedeem && !redeeming && options.length > 0 && (
                <button onClick={() => {
                  if (options.length === 1) setCartLoyalty(prev => prev.map(x => x.cardId === c.cardId ? { ...x, rewardLineKey: lineKey(options[0].l) } : x))
                  else setChoosingRewardFor(c.cardId)
                  close()
                }} className="w-full min-h-[44px] rounded-lg bg-green-600 text-white text-sm font-medium hover:bg-green-700">
                  🎁 Usar premio ({prize})
                </button>
              )}
              {redeeming && (
                <button onClick={() => { setCartLoyalty(prev => prev.map(x => x.cardId === c.cardId ? { ...x, rewardLineKey: undefined } : x)); close() }}
                  className="w-full min-h-[44px] rounded-lg border border-[var(--color-border)] text-sm text-[var(--color-text-dark)] hover:bg-[var(--color-surface)]">
                  Quitar premio (sumar sello en su lugar)
                </button>
              )}
              <button onClick={() => { setCartLoyalty(prev => prev.filter(x => x.cardId !== c.cardId)); if (choosingRewardFor === c.cardId) setChoosingRewardFor(null); close() }}
                className="w-full min-h-[44px] rounded-lg border border-red-200 text-sm text-red-600 hover:bg-red-50">
                Quitar tarjeta de la venta
              </button>
              <button onClick={close} className="w-full min-h-[44px] rounded-lg text-sm text-[var(--color-text)] hover:bg-[var(--color-surface)]">Cerrar</button>
            </div>
          </div>
        )
      })()}
      {loyaltyModalOpen && (
        <PosLoyaltyModal token={token} existing={cartLoyalty} stampingCards={rewards.stampingCards} units={rewards.paidUnits}
          onAdd={(card) => { setCartLoyalty(prev => [...prev, card]); setLoyaltyModalOpen(false); setToast(`🎟️ ${card.customerName} agregada a la venta`) }}
          onClose={() => setLoyaltyModalOpen(false)} />
      )}
      {notesModalOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={() => setNotesModalOpen(false)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6" onClick={e => e.stopPropagation()}>
            <h2 className="text-lg font-bold text-[var(--color-text-dark)] mb-1">📝 Notas de la venta</h2>
            <p className="text-xs text-[var(--color-text)] mb-4">Agrega información relevante sobre esta venta</p>
            <textarea
              value={notes}
              onChange={e => setNotes(e.target.value)}
              className="input w-full h-32 resize-none"
              placeholder="Ej: Se cambió leche de almendra por leche normal, cliente pidió extra caliente..."
              autoFocus
            />
            <div className="flex gap-2 mt-4">
              <button onClick={() => setNotesModalOpen(false)} className="flex-1 py-2.5 rounded-lg bg-[var(--color-primary)] text-white text-sm font-medium hover:opacity-90 transition-opacity">
                Guardar
              </button>
              {notes && (
                <button onClick={() => { setNotes(''); setNotesModalOpen(false) }} className="py-2.5 px-4 rounded-lg border border-[var(--color-border)] text-sm text-red-500 hover:bg-red-50 transition-colors">
                  Borrar
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Modifier modal */}
      {modifierModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={() => setModifierModal(null)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6" onClick={e => e.stopPropagation()}>
            <h2 className="text-lg font-bold text-[var(--color-text-dark)] mb-1">{modifierModal.product.name}</h2>
            <p className="text-sm text-[var(--color-text)] mb-4">${Number(modifierModal.product.price).toFixed(2)}</p>

            <button onClick={handleAddWithoutModifiers}
              className="w-full py-3 mb-4 rounded-lg border-2 border-[var(--color-border)] text-sm font-medium text-[var(--color-text-dark)] hover:bg-[var(--color-surface)] transition-colors">
              Agregar sin extras
            </button>

            <div className="space-y-3">
              {modifierModal.groups.map((group: any) => (
                <div key={group.id}>
                  <p className="text-xs font-semibold text-[var(--color-text)] uppercase tracking-wide mb-2">{group.name}</p>
                  <div className="space-y-1.5">
                    {group.options.map((opt: any) => {
                      const qty = selectedModifiers[opt.id] ?? 0
                      return (
                        <div key={opt.id} className={`flex items-center justify-between py-2 px-3 rounded-lg border transition-colors ${qty > 0 ? 'border-[var(--color-primary)]' : 'border-[var(--color-border)]'}`}>
                          <button type="button" onClick={() => setSelectedModifiers(prev => ({ ...prev, [opt.id]: qty > 0 ? 0 : 1 }))}
                            className="flex-1 flex items-center justify-between gap-2 text-left min-w-0">
                            <span className="text-sm text-[var(--color-text-dark)] truncate">{opt.name}</span>
                            {Number(opt.price) > 0 && <span className="text-xs font-medium text-[var(--color-primary)] whitespace-nowrap">+${Number(opt.price).toFixed(2)}</span>}
                          </button>
                          <div className="flex items-center gap-1.5 ml-2 flex-shrink-0">
                            {qty > 0 && (
                              <>
                                <button onClick={() => setSelectedModifiers(prev => ({ ...prev, [opt.id]: qty - 1 }))}
                                  className="w-6 h-6 rounded-full bg-white border border-[var(--color-border)] text-xs flex items-center justify-center hover:bg-gray-100">−</button>
                                <span className="text-xs font-bold w-4 text-center">{qty}</span>
                              </>
                            )}
                            <button onClick={() => setSelectedModifiers(prev => ({ ...prev, [opt.id]: Math.min(10, qty + 1) }))}
                              className="w-6 h-6 rounded-full bg-[var(--color-primary)] text-white text-xs flex items-center justify-center hover:opacity-90">+</button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              ))}
            </div>

            {Object.values(selectedModifiers).some(qty => qty > 0) && (
              <button onClick={handleAddWithModifiers}
                className="w-full py-3 mt-4 rounded-lg bg-[var(--color-primary)] text-white font-medium text-sm hover:opacity-90 transition-opacity">
                Agregar con extras (+${Object.entries(selectedModifiers).filter(([_, qty]) => qty > 0).reduce((s, [id, qty]) => {
                  for (const g of modifierModal.groups) {
                    const opt = g.options.find((o: any) => o.id === id)
                    if (opt) return s + Number(opt.price) * qty
                  }
                  return s
                }, 0).toFixed(2)})
              </button>
            )}
          </div>
        </div>
      )}

      {/* Tip reminder modal */}
      {tipReminderAction && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={() => setTipReminderAction(null)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-xs p-6" onClick={e => e.stopPropagation()}>
            <h2 className="text-lg font-bold text-[var(--color-text-dark)] text-center mb-1">¿Agregar propina?</h2>
            <p className="text-sm text-[var(--color-text)] text-center mb-4">Subtotal: ${subtotal.toFixed(2)}</p>
            <div className="flex gap-2 mb-3">
              {[10, 15, 20].map(pct => (
                <button key={pct} onClick={() => setTipReminderAmount(String(Math.round(subtotal * pct / 100)))}
                  className={`flex-1 py-2 rounded-lg text-sm font-medium border transition-colors ${Number(tipReminderAmount) === Math.round(subtotal * pct / 100) ? 'bg-[var(--color-primary)] text-white border-[var(--color-primary)]' : 'border-[var(--color-border)] text-[var(--color-text-dark)] hover:bg-[var(--color-surface)]'}`}>
                  {pct}%
                </button>
              ))}
            </div>
            <div className="mb-4">
              <input type="number" value={tipReminderAmount} onChange={e => setTipReminderAmount(e.target.value)} className="input w-full text-center" placeholder="$ Otro monto" />
              {tipReminderAmount && <p className="text-xs text-[var(--color-text)] text-center mt-1">Total: ${computePosTotal(subtotal - rewards.rewardDiscount, discount, campaignResult.totalDiscount, Number(tipReminderAmount)).toFixed(2)}</p>}
            </div>
            <div className="space-y-2">
              {tipReminderAmount && Number(tipReminderAmount) > 0 && (
                <button onClick={async () => {
                  setTip(Number(tipReminderAmount))
                  setTipReminderAction(null)
                  // Proceed after a tick so tip state updates
                  setTimeout(async () => {
                    if (tipReminderAction === 'point') {
                      await chargePoint(computePosTotal(subtotal - rewards.rewardDiscount, discount, campaignResult.totalDiscount, Number(tipReminderAmount)), Number(tipReminderAmount))
                    } else { handleCheckout() }
                  }, 100)
                }} className="btn-primary w-full">Cobrar con propina (${tipReminderAmount})</button>
              )}
              <button onClick={async () => {
                setTipReminderAction(null)
                if (tipReminderAction === 'point') {
                  await chargePoint(total, 0)
                } else { handleCheckout() }
              }} className="w-full py-2 rounded-lg border border-[var(--color-border)] text-sm text-[var(--color-text)] hover:bg-[var(--color-surface)]">Sin propina</button>
            </div>
          </div>
        </div>
      )}

      {/* Point terminal modal with polling */}
      {pointModal && (
        <PointPaymentModal
          orderId={pointModal.orderId}
          token={token}
          cart={cart}
          total={pointModal.serverOrder && pointModal.total !== undefined ? pointModal.total : total}
          serverOrder={pointModal.serverOrder === true}
          discount={discount}
          tip={tip}
          tenantName={tenantConfig?.name ?? ''}
          mockEnabled={mockEnabled}
          onBehalfOfUserId={canManageCashier && selectedCashierId ? selectedCashierId : undefined}
          loyaltyCards={pointLoyalty.current}
          onSuccess={() => {
            setPointModal(null)
            clearPendingPoint()
            checkoutKey.current = null
            pointLoyalty.current = undefined
            if (!multicomandaEnabled) setSingleLoyalty([])
            if (multicomandaEnabled) {
              setComandasState(prev => {
                const remaining = prev.comandas.filter(c => c.id !== prev.activeId)
                if (remaining.length === 0) {
                  const newComanda: Comanda = { id: generateId(), name: 'Comanda 1', cart: [], discount: 0, tip: 0, paymentMethod: 'cash' }
                  return { comandas: [newComanda], activeId: newComanda.id }
                }
                return { comandas: remaining, activeId: remaining[0].id }
              })
            } else { setSingleCart([]) }
            setDiscount(0); setTip(0); setPaidWith(''); clearPosExtras()
            queryClient.invalidateQueries({ queryKey: ['products'] })
          }}
          onCancel={() => { setPointModal(null); clearPendingPoint(); checkoutKey.current = null }}
        />
      )}
    </>
  )
}

function PointPaymentModal({ orderId, token, cart, total, serverOrder, discount, tip, tenantName, mockEnabled, onBehalfOfUserId, loyaltyCards, onSuccess, onCancel }: { orderId: string; token: string; cart: any[]; total: number; serverOrder?: boolean; discount: number; tip: number; tenantName: string; mockEnabled?: boolean; onBehalfOfUserId?: string; loyaltyCards?: Array<{ token: string; confirmLate?: boolean }>; onSuccess: () => void; onCancel: () => void }) {
  const [status, setStatus] = useState('created')
  const [error, setError] = useState('')
  // The terminal collected but the sale could not be registered here: the cart is cleared anyway (the server registers it
  // on its own), so it cannot be charged twice.
  const [paidNotice, setPaidNotice] = useState(false)
  const [cancelNote, setCancelNote] = useState('')
  const [terminalTip, setTerminalTip] = useState('')
  const [paid, setPaid] = useState(false)
  const [printing, setPrinting] = useState(false)
  const [printed, setPrinted] = useState(false)
  const [printError, setPrintError] = useState('')

  useEffect(() => {
    let active = true
    const interval = Number(process.env.NEXT_PUBLIC_POINT_POLLING_INTERVAL ?? '3000')

    const poll = async () => {
      try {
        const res = await api(`/api/admin/point/status/${orderId}`, { token })
        if (!active) return
        setStatus(res.status)
        if (res.status === 'processed' || res.paymentStatus === 'processed') {
          // Register the sale. The server verifies the order with Mercado Pago
          // and is idempotent, so retrying is safe. The charge itself is never
          // retried: a definitive rejection shows the server's message as is.
          registerPointSale(api, token, serverOrder ? { orderId } : {
            orderId,
            items: cart.map(i => ({ productId: i.productId, name: i.name, quantity: i.quantity, price: i.price, modifiers: i.modifiers })),
            total, discount, tip, ...(onBehalfOfUserId && { onBehalfOfUserId }),
            ...(loyaltyCards?.length && { loyaltyCards }),
          }).then(result => {
            if (result.ok || !active) return
            if (serverOrder) {
              setPaidNotice(true)
              setError(result.message ?? 'El pago se acreditó en la terminal. La venta se registrará sola en unos minutos. No vuelvas a cobrar; si no aparece en Ventas, avísale al administrador.')
              return
            }
            setError(result.message ?? 'El pago se acreditó en la terminal, pero no se pudo registrar la venta. Avísale al administrador para registrarla manualmente.')
          })
          setPaid(true)
          return
        }
        if (res.status === 'canceled' || res.status === 'expired') {
          setError(res.status === 'expired' ? 'Tiempo de espera agotado' : 'Pago cancelado')
          return
        }
        setTimeout(poll, interval)
      } catch { if (active) setTimeout(poll, interval) }
    }
    setTimeout(poll, interval)
    return () => { active = false }
  }, [orderId])

  const handlePrint = async () => {
    setPrinting(true)
    setPrintError('')
    try {
      await api('/api/admin/point/print-ticket', {
        method: 'POST', token,
        body: JSON.stringify({ items: cart.map(i => ({ name: i.name, quantity: i.quantity, price: i.price, modifiers: i.modifiers })), total, discount, tip, tenantName, paymentMethod: 'card' }),
      })
      setPrinted(true)
    } catch (e: any) {
      setPrintError(e?.message ?? 'Error al imprimir')
    }
    setPrinting(false)
  }

  const handleCancel = async () => {
    try {
      await api(`/api/admin/point/cancel/${orderId}`, { method: 'POST', token })
    } catch (e: any) {
      // Server orders: the customer may have paid at that very moment, or the terminal did not confirm the cancel. The
      // order stays open and the screen keeps waiting, so the payment is not lost.
      if (serverOrder && e?.status === 409) { setCancelNote(e.message ?? 'No se pudo cancelar el cobro.'); return }
    }
    setError('Orden cancelada. Si la terminal aún muestra el cobro, cancélalo desde el botón rojo de la terminal.')
  }

  if (error) {
    return (
      <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
        <div className="bg-white rounded-xl shadow-xl w-full max-w-xs p-6 text-center">
          <p className="text-4xl mb-3">⚠️</p>
          <p className="text-sm font-medium text-[var(--color-text-dark)] mb-4">{error}</p>
          <button onClick={paidNotice ? onSuccess : onCancel} className="btn-primary w-full">Entendido</button>
        </div>
      </div>
    )
  }

  if (paid) {
    return (
      <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
        <div className="bg-white rounded-xl shadow-xl w-full max-w-xs p-6 text-center">
          <p className="text-4xl mb-3">✅</p>
          <h2 className="text-lg font-bold text-[var(--color-text-dark)] mb-2">Pago exitoso</h2>
          <p className="text-sm text-[var(--color-text)] mb-4">${total.toFixed(2)}</p>
          <div className="space-y-2">
            <button onClick={handlePrint} disabled={printing} className="w-full py-2 rounded-lg border border-[var(--color-border)] text-sm text-[var(--color-text-dark)] hover:bg-[var(--color-surface)] disabled:opacity-50">
              {printing ? 'Enviando...' : printed ? '✓ Enviado · Reimprimir' : '🖨️ Imprimir ticket'}
            </button>
            {printed && !printError && <p className="text-[10px] text-[var(--color-text)]">Si no salió (sin papel, etc.), toca de nuevo para reenviar.</p>}
            {printError && <p className="text-red-500 text-xs">{printError}</p>}
            <button onClick={onSuccess} className="btn-primary w-full">Cerrar</button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-xs p-6 text-center">
        <div className="animate-pulse text-4xl mb-3">💳</div>
        <h2 className="text-lg font-bold text-[var(--color-text-dark)] mb-2">Esperando pago...</h2>
        <p className="text-sm text-[var(--color-text)] mb-4">Pide al cliente que pase su tarjeta en la terminal</p>
        <p className="text-xs text-[var(--color-text)] mb-4">Estado: {status}</p>

        {mockEnabled && (
          <div className="mb-3 p-3 rounded-lg border border-dashed border-amber-300 bg-amber-50">
            <p className="text-[10px] font-medium text-amber-700 mb-2">🧪 Simulador (solo staging)</p>
            <div className="flex gap-2">
              <button onClick={() => api(`/api/admin/point/mock-resolve/${orderId}`, { method: 'POST', token, body: JSON.stringify({ outcome: 'paid', ...(Number(terminalTip) > 0 && { amount: Math.round((total + Number(terminalTip)) * 100) / 100 }) }) }).catch(() => {})}
                className="flex-1 py-1.5 rounded-lg bg-green-500 text-white text-xs font-medium hover:bg-green-600">Cliente pagó</button>
              <button onClick={() => api(`/api/admin/point/mock-resolve/${orderId}`, { method: 'POST', token, body: JSON.stringify({ outcome: 'canceled' }) }).catch(() => {})}
                className="flex-1 py-1.5 rounded-lg bg-red-400 text-white text-xs font-medium hover:bg-red-500">Cliente canceló</button>
            </div>
            <input type="number" min="0" value={terminalTip} onChange={e => setTerminalTip(e.target.value)} placeholder="Propina en la terminal $ (opcional)" className="input w-full text-center text-xs mt-2" />
          </div>
        )}
        {cancelNote && <p className="text-xs text-amber-700 mb-3">{cancelNote}</p>}

        <button onClick={handleCancel} className="w-full py-2 rounded-lg border border-[var(--color-border)] text-sm text-[var(--color-text)] hover:bg-[var(--color-surface)]">
          Cancelar
        </button>
      </div>
    </div>
  )
}
