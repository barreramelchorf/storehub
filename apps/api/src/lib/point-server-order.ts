/**
 * Server-side Point orders (batch L21, decision D-5).
 *
 * Until now the browser chose the amount of the Point charge and, after the terminal approved it, sent the cart to
 * register-sale; L06 only DETECTED a charge smaller than the cart. With the internal flag `point_server_order` ON (feature_flags table)
 * the order is reversed, like Stripe Terminal / Square / Clover do it:
 *   1. charge receives the CART (never an amount). The server prices it with the same functions as the counter sale and
 *      register-sale (priceSaleItems, applyActiveCampaigns, prizes, resolveManualDiscount with the cashier limit),
 *      FREEZES the result in a `point_orders` row and charges the terminal exactly that total;
 *   2. register-sale receives only the Mercado Pago order id, verifies the payment and registers from the frozen row.
 * Nothing the browser sends after the charge can change what was agreed, and a closed browser leaves the row behind for
 * the worker (reconcilePointOrders) to register.
 *
 * "The Point charge is final" (AGENTS.md) still holds AFTER the terminal approves: registration never refuses a paid
 * order (less paid than agreed is registered and audited; more paid is tip).
 */

import crypto from 'node:crypto'
import { featureFlagOn } from './feature-flags.js'
import { db, sales, saleItems, products, auditLog, pointOrders, loyaltyPrizeProofs } from '@storehub/db'
import { and, eq, inArray, sql, lt, asc, gt } from 'drizzle-orm'
import { formatMoney } from '@storehub/schemas'
import { pointMockEnabled, createMockOrder } from './point-mock.js'
import { verifyPointOrder } from './point-orders.js'
import {
  priceSaleItems, applyActiveCampaigns, checkSaleQuantities, resolveManualDiscount, discountLimitFor,
  MANUAL_DISCOUNT_DENIED, manualDiscountOverLimitMessage, type PricedSaleItem,
} from './sale-pricing.js'
import { parseSaleCards, applyRewardUnits, type ScanReceipt } from './loyalty/pos-logic.js'
import { linkSaleCards, claimPrizeProof } from './loyalty/pos.js'

type Log = { warn: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void; info?: (obj: object, msg: string) => void }
export type PointOrderRow = typeof pointOrders.$inferSelect
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

// ───────────────────────────── switch and messages ─────────────────────────────

/**
 * The store's flag: internal (feature_flags table, set with scripts/feature-flag.mjs; read with a 5 s cache, see
 * lib/feature-flags.ts). OFF unless the row says so; a store without POS never has it. Nothing in tenants.config counts.
 */
export async function pointServerOrderOn(tenantId: string, config: unknown): Promise<boolean> {
  const modules = (config as { modules?: Record<string, unknown> } | null | undefined)?.modules
  if (modules?.pos === false) return false
  return featureFlagOn(tenantId, 'point_server_order')
}

/** A browser that still runs the other flow (cached page, or the switch changed). Nothing was charged. */
export const POINT_RELOAD_ERROR = 'Esta pantalla quedó desactualizada. Recarga la página y vuelve a cobrar. No se cobró nada.'
export const POINT_RELOAD_CODE = 'POINT_RELOAD_REQUIRED'
export const POINT_PAID_NOT_REGISTERED_ERROR = 'El cobro sí se hizo en la terminal. No vuelvas a cobrar: avísale al administrador para registrar la venta.'

// ───────────────────────────── money helpers ─────────────────────────────

const cents = (n: unknown) => Math.round(Number(n) * 100)
const money = (c: number) => c / 100

/** Tip limit: the whole sale or $200, whichever is more. Above it at charge time is refused; above it at the terminal is registered and audited. */
export const MAX_TIP_FLOOR_CENTS = 20_000
export function maxTipCents(baseCents: number): number { return Math.max(baseCents, MAX_TIP_FLOOR_CENTS) }

/** The order is abandoned (nobody can still be paying) after this long; MP's own expiry is 5 minutes (PT5M). */
export const POINT_ORDER_GRACE_MINUTES = 8
/** An order Mercado Pago cannot resolve (not found, still processing) is closed after this long. */
export const POINT_ORDER_MAX_AGE_HOURS = 24
/** A prize held by an open order blocks the same card in another charge only while the order can still be paid. */
const PRIZE_HOLD_MINUTES = 6

function pgCode(e: any): string | undefined { return e?.code ?? e?.cause?.code }

// ───────────────────────────── charge ─────────────────────────────

export interface ChargeBody {
  items?: unknown
  loyaltyCards?: unknown
  discount?: unknown
  tip?: unknown
  onBehalfOfUserId?: unknown
  clientRequestId?: unknown
  expectedTotal?: unknown
}

export type ChargeResult =
  | { ok: true; order: PointOrderRow; reused: boolean }
  | { ok: false; status: number; error: string; code?: string; serverTotal?: number }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const fail = (status: number, error: string, extra: { code?: string; serverTotal?: number } = {}): ChargeResult => ({ ok: false, status, error, ...extra })

interface StoredCard { receipt: ScanReceipt; confirmLate: boolean; rewardIndex?: number; rewardProductId?: string; rewardAmount?: number }

/** What the browser asked for, in a stable form: the same checkout retried gives the same text. */
function fingerprint(b: { items: any[]; cards: any[]; discount: unknown; tip: unknown; onBehalf: unknown }): string {
  const items = b.items.map((i) => ({
    p: i.productId, q: i.quantity,
    m: (Array.isArray(i.modifiers) ? i.modifiers : []).map((m: any) => `${m?.id}:${m?.quantity ?? 1}`).sort(),
  }))
  const cards = b.cards.map((c) => `${c?.token}|${c?.rewardItemIndex ?? ''}|${c?.confirmLate === true}`).sort()
  return crypto.createHash('sha256').update(JSON.stringify({ items, cards, d: cents(b.discount ?? 0), t: cents(b.tip ?? 0), o: b.onBehalf ?? null })).digest('hex')
}

/** Price the cart, freeze it, claim its prizes and charge the terminal. Nothing is charged when this refuses. */
export async function startPointCharge(args: {
  tenantId: string
  config: any
  user: { id: string; permissions: string[] }
  body: ChargeBody
  log: Log
}): Promise<ChargeResult> {
  const { tenantId, config, user, body, log } = args

  // Checkout key (one per cart in the POS): a retry or a double tap finds the live order instead of charging twice.
  const key = typeof body.clientRequestId === 'string' && UUID.test(body.clientRequestId) ? body.clientRequestId : null
  if (body.clientRequestId !== undefined && body.clientRequestId !== null && !key) return fail(400, 'La venta no es válida. Recarga la página y vuelve a intentarlo.')

  const rawItems = body.items
  const shape = checkSaleQuantities(rawItems)
  if (!shape.ok) return fail(400, shape.error)
  const items = (rawItems as any[]).map((i) => ({
    productId: i.productId as string,
    quantity: i.quantity as number,
    // The extra's name only words an error ("el extra «Shot» ya no está"); its price and name in the sale come from the database.
    modifiers: Array.isArray(i.modifiers) ? i.modifiers.map((m: any) => ({ id: m.id as string, quantity: m.quantity as number | undefined, name: typeof m.name === 'string' ? m.name.slice(0, 80) : undefined })) : undefined,
  }))

  // The tip is part of the charge, so it must be a real, reasonable amount.
  const tipRaw = body.tip === undefined || body.tip === null ? 0 : body.tip
  if (typeof tipRaw !== 'number' || !Number.isFinite(tipRaw) || tipRaw < 0) return fail(400, 'La propina no es válida.')
  const tipCents = cents(tipRaw)

  const loyaltyOn = config?.modules?.loyalty === true
  const rawCards = loyaltyOn && Array.isArray(body.loyaltyCards)
    ? (body.loyaltyCards as any[]).filter((c) => c && typeof c === 'object').slice(0, 20)
    : []
  const print = fingerprint({ items, cards: rawCards, discount: body.discount, tip: tipRaw, onBehalf: body.onBehalfOfUserId })

  if (key) {
    const existing = await db.query.pointOrders.findFirst({
      where: (o, { and, eq, inArray }) => and(eq(o.tenantId, tenantId), eq(o.clientRequestId, key), inArray(o.status, ['creating', 'sent', 'registered'])),
    })
    if (existing) {
      if ((existing.audit as any)?.fp !== print) return fail(409, 'Ya hay un cobro en curso para esta venta. Cancélalo en la pantalla de cobro antes de cobrar de nuevo.')
      if (existing.status === 'registered') return fail(409, 'Esta venta ya se cobró y se registró.')
      if (existing.status === 'sent') return { ok: true, order: existing, reused: true }
      // 'creating': the first attempt never learned whether the terminal got it. Asking Mercado Pago again with the same
      // idempotency key (the order id) returns the same order, so it is safe to repeat.
      const sent = await sendToTerminal(existing, config, log)
      if (!sent.ok) return fail(sent.status, sent.error)
      return { ok: true, order: sent.order, reused: true }
    }
  }

  // Terminal configured? Before touching anything.
  const accessToken = config?.payments?.pointAccessToken
  const terminalId = config?.payments?.pointTerminalId
  if (!pointMockEnabled() && (!accessToken || !terminalId)) {
    return fail(400, 'Terminal Point no configurada. Agrega el Access Token y Terminal ID en Configuración → Pagos.')
  }

  // Who the sale belongs to ("cashier on shift", admin/manager only).
  let saleUserId = user.id
  if (typeof body.onBehalfOfUserId === 'string' && body.onBehalfOfUserId && body.onBehalfOfUserId !== user.id) {
    if (!user.permissions.includes('users.manage')) return fail(403, 'No tienes permiso para registrar ventas a nombre de otro usuario')
    const target = UUID.test(body.onBehalfOfUserId) ? await db.query.users.findFirst({
      where: (u, { eq, and }) => and(eq(u.id, body.onBehalfOfUserId as string), eq(u.tenantId, tenantId), eq(u.active, true)),
      with: { role: { columns: { permissions: true } } },
    }) : null
    const perms = (target as any)?.role?.permissions as string[] | undefined
    if (!target || !Array.isArray(perms) || !perms.includes('sales.create')) return fail(400, 'Cajero inválido')
    saleUserId = body.onBehalfOfUserId
  } else if (body.onBehalfOfUserId !== undefined && body.onBehalfOfUserId !== null && typeof body.onBehalfOfUserId !== 'string') {
    return fail(400, 'Cajero inválido')
  }

  // Prices come from the database, never from the browser. Nothing is charged yet, so the stock check is the counter
  // sale's (same function and message, lines of the same product added together). Once the order is PAID the sale is
  // registered from the frozen cart without any stock check (the charge is final, registerPointOrder).
  const priced = await priceSaleItems({ tenantId, items, canOverridePrice: false, honorOverrides: false, lenient: true, enforceStock: true, log })
  if (!priced.ok) return fail(priced.status, priced.error)

  // Cards: nothing is charged yet, so (as at the counter) any problem is refused and the cashier fixes the cart.
  const quantities = priced.items.map((i) => i.quantity)
  const parsed = rawCards.length ? parseSaleCards(rawCards, tenantId, quantities, 'strict') : null
  if (parsed && !parsed.ok) return fail(400, parsed.error)
  const cards = parsed?.ok ? parsed.cards : []
  const rewardUnits = parsed?.ok ? parsed.rewardUnits : quantities.map(() => 0)

  const { campaignItems, rewardDiscount, unitAmount } = applyRewardUnits(priced.items, rewardUnits)
  const { campaignDiscount, appliedCampaigns } = await applyActiveCampaigns({ tenantId, items: campaignItems, log })
  const itemsTotal = Math.round(priced.items.reduce((s, i) => s + i.subtotal, 0) * 100) / 100

  const manual = resolveManualDiscount({
    requested: body.discount === undefined || body.discount === null ? 0 : body.discount,
    maxAmount: itemsTotal - campaignDiscount - rewardDiscount,
    allowed: user.permissions.includes('sales.discount'),
    maxPercent: discountLimitFor(config, user.permissions),
    overLimit: 'refuse',
  })
  if (manual.outcome === 'denied') return fail(403, MANUAL_DISCOUNT_DENIED)
  if (manual.outcome === 'over_limit') return fail(403, manualDiscountOverLimitMessage(manual.limitPercent ?? 0, manual.limitAmount ?? 0))
  if (manual.outcome === 'invalid') return fail(400, 'El descuento no es válido.')

  const baseCents = cents(itemsTotal) - cents(campaignDiscount) - cents(rewardDiscount) - cents(manual.amount)
  const totalCents = baseCents + tipCents
  if (totalCents <= 0) return fail(400, 'Esta venta no tiene nada que cobrar en la terminal. Regístrala con el botón Cobrar.')
  if (tipCents > maxTipCents(baseCents)) return fail(400, `La propina no puede ser mayor a ${formatMoney(maxTipCents(baseCents))}.`)

  // The screen showed a total; if the server's differs (a price changed, a campaign, the weekday) the cashier decides
  // with the server's number. Still before any side effect.
  if (body.expectedTotal !== undefined && body.expectedTotal !== null) {
    const expected = Number(body.expectedTotal)
    if (!Number.isFinite(expected) || cents(expected) !== totalCents) {
      return fail(409, `El total cambió: ahora es ${formatMoney(totalCents)}. Revisa la venta antes de cobrar.`, { code: 'POINT_TOTAL_CHANGED', serverTotal: money(totalCents) })
    }
  }

  // Frozen cart. The id doubles as the Mercado Pago idempotency key and as the owner of the prize claims.
  const id = crypto.randomUUID()
  const names = await db.select({ id: products.id, name: products.name }).from(products)
    .where(and(eq(products.tenantId, tenantId), inArray(products.id, [...new Set(priced.items.map((i) => i.productId))])))
  const nameOf = new Map(names.map((n) => [n.id, n.name]))

  // Prizes: take each scan receipt for this order. A card that no longer has a prize, or a receipt already used, refuses
  // the charge (nothing was charged); the claims taken so far are released.
  const claimed: string[] = []
  const stored: StoredCard[] = []
  for (const c of cards) {
    const sc: StoredCard = { receipt: c.receipt, confirmLate: c.confirmLate }
    if (c.rewardIndex !== undefined) {
      const heldElsewhere = await prizeHeldByOpenOrder(tenantId, c.receipt.c)
      if (heldElsewhere) { await releasePointOrderClaims(tenantId, id); return fail(409, 'El premio de esa tarjeta ya está en otro cobro en curso. Cancélalo o espera unos minutos.') }
      const claim = await claimPrizeProof({ tenantId, cardId: c.receipt.c, scannedAtMs: c.receipt.s, claimedBy: id })
      if (!claim.ok) {
        await releasePointOrderClaims(tenantId, id)
        const card = await db.query.loyaltyCards.findFirst({ where: (k, { eq, and }) => and(eq(k.id, c.receipt.c), eq(k.tenantId, tenantId)), columns: { customerName: true } })
        const who = card?.customerName ? `La tarjeta de ${card.customerName}` : 'La tarjeta'
        return fail(409, claim.reason === 'proof_reused'
          ? `El premio de esa tarjeta ya se usó en otra venta. Vuelve a escanear la tarjeta.`
          : `${who} ya no tiene un premio disponible. Quita el premio de la venta y vuelve a cobrar.`)
      }
      claimed.push(c.receipt.c)
      sc.rewardIndex = c.rewardIndex
      sc.rewardProductId = priced.items[c.rewardIndex].productId
      sc.rewardAmount = unitAmount[c.rewardIndex]
    }
    stored.push(sc)
  }

  let order: PointOrderRow
  try {
    ;[order] = await db.insert(pointOrders).values({
      id, tenantId, userId: user.id, saleUserId, clientRequestId: key, status: 'creating',
      items: priced.items, cards: stored,
      itemsTotal: String(itemsTotal), campaignDiscount: String(campaignDiscount), rewardDiscount: String(rewardDiscount),
      manualDiscount: String(manual.amount), tip: String(money(tipCents)), total: String(money(totalCents)),
      audit: {
        fp: print,
        lines: priced.items.map((i) => ({ productId: i.productId, name: nameOf.get(i.productId) ?? '', quantity: i.quantity, subtotal: i.subtotal })),
        campaigns: appliedCampaigns,
        manual: {
          requested: manual.requested, applied: manual.amount, clamped: manual.outcome === 'clamped', clampedBy: manual.clampedBy,
          percent: manual.percent, limitPercent: manual.limitPercent, limitAmount: manual.limitAmount,
        },
      },
    }).returning()
  } catch (e: any) {
    await releasePointOrderClaims(tenantId, id)
    // Two identical requests at the same instant: the other one owns the charge.
    if (pgCode(e) === '23505') return fail(409, 'Este cobro ya se está enviando a la terminal. Espera unos segundos.')
    throw e
  }

  const sent = await sendToTerminal(order, config, log)
  if (!sent.ok) return fail(sent.status, sent.error)
  return { ok: true, order: sent.order, reused: false }
}

/** Another order that can still be paid holds this card's prize. */
async function prizeHeldByOpenOrder(tenantId: string, cardId: string): Promise<boolean> {
  const rows = await db.select({ id: pointOrders.id }).from(loyaltyPrizeProofs)
    .innerJoin(pointOrders, sql`${pointOrders.id}::text = ${loyaltyPrizeProofs.claimedBy}`)
    .where(and(
      eq(loyaltyPrizeProofs.tenantId, tenantId), eq(loyaltyPrizeProofs.cardId, cardId),
      inArray(pointOrders.status, ['creating', 'sent']),
      gt(pointOrders.createdAt, sql`now() - ${PRIZE_HOLD_MINUTES} * interval '1 minute'`),
    )).limit(1)
  return rows.length > 0
}

/** The terminal side of the charge: the order the server froze, for exactly its total. */
async function sendToTerminal(order: PointOrderRow, config: any, log: Log):
  Promise<{ ok: true; order: PointOrderRow } | { ok: false; status: number; error: string }> {
  const total = Number(order.total)
  const units = (order.items as PricedSaleItem[]).reduce((n, i) => n + i.quantity, 0)
  const description = `Venta POS - ${units} ${units === 1 ? 'producto' : 'productos'}`

  let mpOrderId: string
  let mpStatus: string
  if (pointMockEnabled()) {
    const mock = createMockOrder(total)
    mpOrderId = mock.orderId; mpStatus = mock.status
    log.info?.({ orderId: mpOrderId, total, draft: order.id }, '[point-mock] Order created from a server order (simulator)')
  } else {
    const accessToken = config?.payments?.pointAccessToken
    const terminalId = config?.payments?.pointTerminalId
    try {
      const res = await fetch('https://api.mercadopago.com/v1/orders', {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}`, 'X-Idempotency-Key': order.id },
        body: JSON.stringify({
          type: 'point',
          external_reference: `pos-${order.id}`,
          expiration_time: 'PT5M',
          transactions: { payments: [{ amount: total.toFixed(2) }] },
          config: { point: { terminal_id: terminalId, print_on_terminal: 'no_ticket' }, payment_method: { default_type: 'credit_card' } },
          description,
        }),
      })
      const data: any = await res.json().catch(() => ({}))
      if (!res.ok) {
        if (res.status >= 500) {
          log.error({ status: res.status, draft: order.id }, '[point] Mercado Pago answered 5xx creating the order; the order stays open for a retry')
          return { ok: false, status: 502, error: UNCONFIRMED_ERROR }
        }
        log.error({ status: res.status, data, draft: order.id }, '[point] Failed to create order')
        await closePointOrder(order, 'failed')
        return { ok: false, status: 400, error: data?.message ?? 'Error al enviar cobro a la terminal' }
      }
      mpOrderId = data.id; mpStatus = data.status
      log.info?.({ orderId: mpOrderId, terminalId, total, draft: order.id }, '[point] Server order sent to terminal')
    } catch (e: any) {
      // Timeout or network: Mercado Pago may have created it. The order stays open; a retry with the same checkout key
      // repeats the same idempotent request, and the worker closes it if nobody ever confirms it.
      log.error({ error: e?.message, draft: order.id }, '[point] Error creating order (unconfirmed)')
      return { ok: false, status: 502, error: UNCONFIRMED_ERROR }
    }
  }

  const [updated] = await db.update(pointOrders).set({ mpOrderId, status: 'sent', updatedAt: new Date() })
    .where(and(eq(pointOrders.id, order.id), eq(pointOrders.status, 'creating'))).returning()
  return { ok: true, order: updated ?? { ...order, mpOrderId, status: 'sent' } }
}

const UNCONFIRMED_ERROR = 'No pudimos confirmar que el cobro llegó a la terminal. Revisa la terminal: si no aparece, vuelve a tocar «Terminal». No se registró ninguna venta.'

// ───────────────────────────── lookups and closing ─────────────────────────────

export async function findPointOrder(tenantId: string, mpOrderId: string): Promise<PointOrderRow | undefined> {
  return db.query.pointOrders.findFirst({ where: (o, { and, eq }) => and(eq(o.tenantId, tenantId), eq(o.mpOrderId, mpOrderId)) })
}

/** The prizes taken by an order that will never be paid go back to the card (the scan receipt can be used again). */
export async function releasePointOrderClaims(tenantId: string, orderId: string): Promise<void> {
  await db.delete(loyaltyPrizeProofs).where(and(eq(loyaltyPrizeProofs.tenantId, tenantId), eq(loyaltyPrizeProofs.claimedBy, orderId)))
}

/**
 * An order that was not paid and will not be: canceled by the cashier, expired or refused by Mercado Pago, or never
 * confirmed. Only an order still waiting is closed (a registered one never goes back), and its prizes are released.
 */
export async function closePointOrder(order: Pick<PointOrderRow, 'id' | 'tenantId'>, status: 'canceled' | 'expired' | 'failed'): Promise<boolean> {
  const [closed] = await db.update(pointOrders).set({ status, updatedAt: new Date() })
    .where(and(eq(pointOrders.id, order.id), inArray(pointOrders.status, ['creating', 'sent']))).returning({ id: pointOrders.id })
  if (closed) await releasePointOrderClaims(order.tenantId, order.id)
  return !!closed
}

// ───────────────────────────── registration ─────────────────────────────

export type RegisterResult =
  | { ok: true; saleId: string; duplicate: boolean; loyalty?: Awaited<ReturnType<typeof linkSaleCards>> }

/**
 * Register the sale of a PAID order from its frozen row. Used by register-sale (the browser) and by the worker.
 * The charge is final, so this never refuses:
 *  - paid = agreed total: normal; paid more: the excess is tip (above maxTipCents it is audited as `point_tip_unusual`);
 *  - paid less: registered at what the server priced (the paid amount if that covers the items), audited `point_underpaid`.
 * Sale, lines, stock, audit rows and the order's new state are one transaction; the unique index on
 * sales.point_order_id makes a retry, a double tap and the worker racing the browser all end in the same sale.
 */
export async function registerPointOrder(args: {
  order: PointOrderRow
  paid: number
  via: 'browser' | 'reconcile' | 'admin'
  /** Only with via 'admin': the administrator who registered it from Notificaciones (written to the audit log). */
  registeredBy?: string
  tenantConfig: any
  log: Log
}): Promise<RegisterResult> {
  const { order, paid, via, registeredBy, tenantConfig, log } = args
  const tenantId = order.tenantId
  const mpOrderId = order.mpOrderId!
  const items = order.items as PricedSaleItem[]
  const stored = order.cards as StoredCard[]
  const audit = order.audit as any

  const already = await db.query.sales.findFirst({ where: (s, { eq, and }) => and(eq(s.tenantId, tenantId), eq(s.pointOrderId, mpOrderId)) })
  if (already) {
    await markRegistered(order, already.id, paid, via)
    return { ok: true, saleId: already.id, duplicate: true }
  }

  const itemsTotalC = cents(order.itemsTotal)
  const discountC = cents(order.campaignDiscount) + cents(order.rewardDiscount) + cents(order.manualDiscount)
  const baseC = itemsTotalC - discountC
  const agreedC = cents(order.total)
  const paidC = cents(paid)
  const finalTotalC = paidC >= baseC ? paidC : baseC
  const tipC = finalTotalC - baseC
  const shortfallC = paidC < agreedC ? agreedC - paidC : 0
  const tz = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
  const day = order.createdAt.toLocaleDateString('en-CA', { timeZone: tz })

  let cashSessionId: string | null = null
  if (tenantConfig?.modules?.cashSessions === true) {
    const open = await db.query.cashSessions.findFirst({ where: (c, { eq, and }) => and(eq(c.tenantId, tenantId), eq(c.status, 'open')) })
    cashSessionId = open?.id ?? null
  }

  let sale: typeof sales.$inferSelect
  try {
    sale = await db.transaction(async (tx: Tx) => {
      const [row] = await tx.insert(sales).values({
        tenantId, userId: order.saleUserId, total: String(money(finalTotalC)), discount: String(money(discountC)), tip: String(money(tipC)),
        paymentMethod: 'card', notes: `point:${mpOrderId}`, pointOrderId: mpOrderId, status: 'approved', cashSessionId,
        saleDate: new Date(day + 'T00:00:00.000Z'),
      }).returning()
      await tx.insert(saleItems).values(items.map((i) => ({
        saleId: row.id, productId: i.productId, quantity: i.quantity, unitPrice: String(i.unitPrice),
        originalPrice: String(i.originalPrice), subtotal: String(i.subtotal), modifiers: i.modifiers,
      })))
      // Paid orders never bounce on stock (AGENTS.md): it may go below zero.
      for (const i of items) {
        await tx.update(products).set({ stock: sql`${products.stock} - ${i.quantity}` }).where(and(eq(products.id, i.productId), eq(products.tenantId, tenantId)))
      }
      const row_ = (eventType: string, entityType: string, entityId: string, payload: object) =>
        tx.insert(auditLog).values({ tenantId, userId: order.userId, eventType, entityType, entityId, payload })
      if (Array.isArray(audit?.campaigns) && audit.campaigns.length > 0) {
        await row_('campaign_applied', 'sale', row.id, { campaigns: audit.campaigns, totalCampaignDiscount: Number(order.campaignDiscount) })
      }
      const manual = audit?.manual
      if (manual && Number(order.manualDiscount) > 0) {
        await row_('manual_discount', 'sale', row.id, {
          requested: manual.requested, applied: Number(order.manualDiscount), clamped: manual.clamped, clampedBy: manual.clampedBy,
          percent: manual.percent, limitPercent: manual.limitPercent, limitAmount: manual.limitAmount,
          itemsTotal: Number(order.itemsTotal), campaignDiscount: Number(order.campaignDiscount), rewardDiscount: Number(order.rewardDiscount),
          appliedBy: order.userId, saleUserId: order.saleUserId, orderId: mpOrderId, source: 'server_order',
        })
      }
      if (shortfallC > 0) {
        await row_('point_underpaid', 'sale', row.id, {
          orderId: mpOrderId, paid, registeredTotal: money(finalTotalC), shortfall: money(shortfallC), expectedTotal: money(agreedC),
          source: 'server_order', causes: ['paid_less_than_agreed'],
        })
      }
      if (tipC > maxTipCents(baseC)) {
        await row_('point_tip_unusual', 'sale', row.id, {
          orderId: mpOrderId, tip: money(tipC), limit: money(maxTipCents(baseC)), base: money(baseC), posTip: Number(order.tip), paid, source: 'server_order',
        })
      }
      if (via === 'reconcile') {
        await row_('point_reconciled', 'sale', row.id, {
          orderId: mpOrderId, draftId: order.id, paid, registeredTotal: money(finalTotalC),
          minutesSinceCharge: Math.round((Date.now() - order.createdAt.getTime()) / 60000), reason: 'browser_never_registered',
        })
      }
      if (via === 'admin' && registeredBy) {
        // Who pressed "Registrar venta". The sale itself stays in the name of the cashier who charged (order.saleUserId).
        await tx.insert(auditLog).values({
          tenantId, userId: registeredBy, eventType: 'point_registered_by_admin', entityType: 'sale', entityId: row.id,
          payload: { orderId: mpOrderId, draftId: order.id, registeredBy, cashierId: order.saleUserId, paid, registeredTotal: money(finalTotalC), source: 'notifications' },
        })
      }
      await tx.update(pointOrders).set({ status: 'registered', saleId: row.id, paidAmount: String(paid), registeredVia: via, updatedAt: new Date() })
        .where(eq(pointOrders.id, order.id))
      return row
    })
  } catch (e: any) {
    // Unique index on point_order_id: a concurrent or retried registration of the same order is not an error.
    if (pgCode(e) === '23505') {
      const dup = await db.query.sales.findFirst({ where: (s, { eq, and }) => and(eq(s.tenantId, tenantId), eq(s.pointOrderId, mpOrderId)) })
      if (dup) { await markRegistered(order, dup.id, paid, via); return { ok: true, saleId: dup.id, duplicate: true } }
    }
    throw e
  }
  if (shortfallC > 0) log.error({ orderId: mpOrderId, saleId: sale.id, paid, expected: money(agreedC) }, '[point] Server order registered with LESS money collected than agreed (audit row point_underpaid)')
  log.info?.({ orderId: mpOrderId, saleId: sale.id, total: money(finalTotalC), via }, '[point] Sale registered from a server order')

  // Loyalty: the cards frozen with the order. Never throws; a card problem never undoes a paid sale.
  let loyalty: Awaited<ReturnType<typeof linkSaleCards>> = []
  if (stored.length) {
    loyalty = await linkSaleCards({
      tenantId, sale, attachedBy: order.userId, log: log as any,
      cards: stored.map((c) => ({
        receipt: c.receipt, confirmLate: c.confirmLate,
        reward: c.rewardIndex !== undefined ? { productId: c.rewardProductId!, amount: c.rewardAmount! } : undefined,
      })),
    })
  }
  return { ok: true, saleId: sale.id, duplicate: false, ...(loyalty.length ? { loyalty } : {}) }
}

export type FrozenRegisterResult =
  | { ok: true; saleId: string; duplicate: boolean; loyalty?: Awaited<ReturnType<typeof linkSaleCards>> }
  | { ok: false; kind: 'registered_without_sale' }
  | { ok: false; kind: 'not_paid'; reason: 'not_found' | 'rejected' | 'pending' | 'amount_mismatch' | 'unavailable' }
  | { ok: false; kind: 'failed' }

/**
 * The ONE way to register a frozen order on demand (register-sale from the browser and "Registrar venta" in Notificaciones
 * both call it): it asks Mercado Pago whether the order was really paid (our own label is never trusted, so an order we
 * marked canceled that the terminal did collect is still registered, and one it did not collect never is), then registers
 * from the frozen cart with registerPointOrder. Idempotent: a repeat, a double tap or the worker racing gives the same sale.
 */
export async function registerFrozenPointOrder(args: {
  order: PointOrderRow
  tenantConfig: any
  via: 'browser' | 'admin'
  registeredBy?: string
  log: Log
  onStep?: (name: string) => void
}): Promise<FrozenRegisterResult> {
  const { order, tenantConfig: cfg, via, registeredBy, log, onStep } = args
  const orderId = order.mpOrderId!
  if (order.status === 'registered') {
    if (order.saleId) return { ok: true, saleId: order.saleId, duplicate: true }
    return { ok: false, kind: 'registered_without_sale' } // its sale was removed since: never registered a second time
  }
  const check = await verifyPointOrder({ orderId, accessToken: cfg?.payments?.pointAccessToken, terminalId: cfg?.payments?.pointTerminalId, expectedTotal: 0 })
  onStep?.('verificar con Mercado Pago')
  if (!check.ok) {
    if (check.reason === 'rejected') await closePointOrder(order, 'canceled')
    else if (check.reason !== 'pending') log.warn({ orderId, reason: check.reason }, '[point] register-sale (server order) rejected by order verification')
    return { ok: false, kind: 'not_paid', reason: check.reason }
  }
  try {
    const done = await registerPointOrder({ order, paid: check.amount, via, registeredBy, tenantConfig: cfg, log })
    onStep?.('guardar')
    return done
  } catch (e: any) {
    log.error({ orderId, error: e?.message }, '[point] PAID server order could not be registered; the worker will retry (audit row point_paid_not_registered if it cannot)')
    await auditPaidNotRegistered(order, check.amount, 'register_failed', String(e?.message ?? e).slice(0, 200)).catch(() => {})
    return { ok: false, kind: 'failed' }
  }
}

/** The sale already existed (another request won the race): make the order say so. */
async function markRegistered(order: PointOrderRow, saleId: string, paid: number, via: string) {
  await db.update(pointOrders).set({ status: 'registered', saleId, paidAmount: String(paid), registeredVia: via, updatedAt: new Date() })
    .where(and(eq(pointOrders.id, order.id), inArray(pointOrders.status, ['creating', 'sent', 'canceled', 'expired', 'failed'])))
}

// ───────────────────────────── worker reconcile ─────────────────────────────

/**
 * Orders the browser never came back for. An order still waiting after POINT_ORDER_GRACE_MINUTES (MP's own expiry is
 * 5 minutes, and the browser registers within seconds of the payment, so by then nobody is on the screen) is looked up
 * in Mercado Pago:
 *  - paid -> registered from the frozen cart, audit `point_reconciled`; if even that fails, audit `point_paid_not_registered`
 *    (the existing event: order id, amount, lines) so the administrator registers it by hand;
 *  - canceled or expired -> closed, prizes released;
 *  - still processing / unknown -> left alone, until POINT_ORDER_MAX_AGE_HOURS, then closed as expired (a charge that
 *    never became anything must not hold a prize forever);
 *  - Mercado Pago unreachable -> left alone, the next tick tries again;
 *  - 'creating' with no Mercado Pago id: the charge may or may not have reached the terminal. Closed as failed, with
 *    audit `point_charge_unconfirmed`, so the administrator can look the payment up in the Mercado Pago panel.
 */
export async function reconcilePointOrders(o: {
  log: (msg: string, extra?: Record<string, unknown>) => void
  graceMinutes?: number
  tenantId?: string
  limit?: number
  shouldStop?: () => boolean
}): Promise<{ checked: number; registered: number; closed: number }> {
  const grace = o.graceMinutes ?? POINT_ORDER_GRACE_MINUTES
  const cutoff = new Date(Date.now() - grace * 60_000)
  const rows = await db.select().from(pointOrders)
    .where(and(inArray(pointOrders.status, ['creating', 'sent']), lt(pointOrders.createdAt, cutoff), ...(o.tenantId ? [eq(pointOrders.tenantId, o.tenantId)] : [])))
    .orderBy(asc(pointOrders.createdAt)).limit(o.limit ?? 100)
  const out = { checked: 0, registered: 0, closed: 0 }
  const log: Log = {
    warn: (obj, msg) => o.log(msg, { level: 'warn', ...obj }), error: (obj, msg) => o.log(msg, { level: 'error', ...obj }), info: (obj, msg) => o.log(msg, obj as Record<string, unknown>),
  }
  for (const order of rows) {
    if (o.shouldStop?.()) break
    out.checked++
    try {
      const tenant = await db.query.tenants.findFirst({ where: (t, { eq }) => eq(t.id, order.tenantId), columns: { config: true } })
      const config = (tenant?.config ?? {}) as any
      const ageMs = Date.now() - order.createdAt.getTime()

      if (!order.mpOrderId) {
        if (await closePointOrder(order, 'failed')) {
          out.closed++
          await db.insert(auditLog).values({
            tenantId: order.tenantId, userId: order.userId, eventType: 'point_charge_unconfirmed', entityType: 'point_order', entityId: order.id,
            payload: { draftId: order.id, total: Number(order.total), lines: lineSummary(order) },
          })
        }
        continue
      }

      const v = await verifyPointOrder({ orderId: order.mpOrderId, accessToken: config?.payments?.pointAccessToken, terminalId: config?.payments?.pointTerminalId, expectedTotal: 0 })
      if (v.ok) {
        try {
          await registerPointOrder({ order, paid: v.amount, via: 'reconcile', tenantConfig: config, log })
          out.registered++
        } catch (e: any) {
          log.error({ orderId: order.mpOrderId, error: e?.message }, '[point] reconcile could not register a PAID order')
          await auditPaidNotRegistered(order, v.amount, 'reconcile_failed', String(e?.message ?? e).slice(0, 200))
        }
        continue
      }
      if (v.reason === 'rejected') { if (await closePointOrder(order, 'expired')) out.closed++; continue }
      if (ageMs > POINT_ORDER_MAX_AGE_HOURS * 3_600_000 && v.reason !== 'unavailable') { if (await closePointOrder(order, 'expired')) out.closed++ }
    } catch (e: any) {
      log.error({ orderId: order.mpOrderId, draft: order.id, error: e?.message }, '[point] reconcile error')
    }
  }
  return out
}

function lineSummary(order: PointOrderRow) {
  return ((order.audit as any)?.lines ?? []).slice(0, 50).map((l: any) => ({ name: l.name, quantity: l.quantity }))
}

/** The existing "paid but not registered" row, for an order the server could not register itself. One per order. */
export async function auditPaidNotRegistered(order: PointOrderRow, paid: number, reason: string, detail?: string) {
  const already = await db.query.auditLog.findFirst({
    where: (a, { eq, and }) => and(eq(a.tenantId, order.tenantId), eq(a.eventType, 'point_paid_not_registered'), eq(a.entityId, order.mpOrderId!)),
  })
  if (already) return
  await db.insert(auditLog).values({
    tenantId: order.tenantId, userId: order.userId, eventType: 'point_paid_not_registered', entityType: 'point_order', entityId: order.mpOrderId!,
    payload: { orderId: order.mpOrderId, draftId: order.id, reason, detail, paidAmount: paid, total: Number(order.total), tip: Number(order.tip), lines: lineSummary(order), source: 'server_order' },
  })
}
