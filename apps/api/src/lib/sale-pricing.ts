/**
 * Server-side sale pricing — the single source of truth for what a sale costs.
 *
 * Used by POST /api/admin/sales (SEC-021) and by the Point register-sale flow
 * (SEC-005). Product and modifier prices always come from the database, never
 * from the browser:
 *  - every line quantity is an integer from 1 to MAX_LINE_QUANTITY and the sale has at most MAX_SALE_UNITS units
 *    (checkSaleQuantities, run first by priceSaleItems so no caller can skip it);
 *  - repeated modifier entries are merged into one with summed quantity,
 *    each entry and each merged total limited to 1..10;
 *  - every modifier option must be active, belong to the tenant and be linked
 *    to the product (or its category);
 *  - with honorOverrides (admin sales), a client price that differs from the
 *    server price requires the sales.override_price permission and a reason;
 *  - the manual (typed) discount is decided by resolveManualDiscount, at the bottom of this file;
 *  - without honorOverrides (Point register-sale), the server price always
 *    wins and overrides are not applicable;
 *  - with lenient (Point register-sale), the payment was already collected by
 *    the terminal and is final: the stock check is skipped (stock may go
 *    negative, logged) and inactive/unlinked products and modifiers are priced
 *    from the DB anyway (logged). Only a product or modifier that does not
 *    exist or belongs to another tenant is rejected (forgery).
 */

import { db } from '@storehub/db'
import { MAX_LINE_QUANTITY, MAX_SALE_UNITS, DEFAULT_CASHIER_DISCOUNT_MAX_PERCENT, maxDiscountCents, formatMoney } from '@storehub/schemas'
import { loadActiveCampaigns } from './campaign-loader.js'
import { calculateCampaigns } from './campaigns.js'

export interface PricingInputItem {
  productId: string
  quantity: number
  unitPrice?: number
  overrideReason?: string | null
  modifiers?: Array<{ id: string; name?: string; price?: number; quantity?: number }>
}

export interface PricedSaleItem {
  productId: string
  quantity: number
  unitPrice: number
  originalPrice: number
  overrideReason: string | null
  modifiers: Array<{ id: string; name: string; price: number; quantity: number }>
  subtotal: number
}

export type PricingResult =
  | { ok: true; items: PricedSaleItem[] }
  | { ok: false; status: number; error: string }

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const INVALID_QUANTITIES_ERROR = `Revisa las cantidades: deben ser números enteros de 1 a ${MAX_LINE_QUANTITY}, con un máximo de ${MAX_SALE_UNITS} piezas por venta.`

/**
 * Shape and quantity check of a cart BEFORE any database work: one place, shared by both sale paths.
 * Rejects non-integer, zero, negative, string and over-limit quantities (negative ones used to raise stock, fractional
 * ones left a sale without lines, 300 million ones took the API down), malformed ids (a non-UUID id would be a 500
 * from Postgres) and extras whose merged quantity is above 10. Pure: no I/O, so Point can call it to tell an
 * invalid cart apart from a forged one before deciding how to answer a PAID order.
 */
export function checkSaleQuantities(items: unknown): { ok: true } | { ok: false; error: string } {
  const invalid = { ok: false as const, error: INVALID_QUANTITIES_ERROR }
  if (!Array.isArray(items) || items.length === 0) return invalid
  let units = 0
  for (const item of items) {
    if (!item || typeof item !== 'object') return invalid
    const { productId, quantity, modifiers } = item as { productId?: unknown; quantity?: unknown; modifiers?: unknown }
    if (typeof productId !== 'string' || !UUID_PATTERN.test(productId)) return invalid
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_LINE_QUANTITY) return invalid
    units += quantity
    if (units > MAX_SALE_UNITS) return invalid
    if (modifiers === undefined || modifiers === null) continue
    if (!Array.isArray(modifiers)) return invalid
    const merged = new Map<string, number>()
    for (const m of modifiers) {
      if (!m || typeof m !== 'object') return invalid
      const { id, quantity: q } = m as { id?: unknown; quantity?: unknown }
      if (typeof id !== 'string' || !UUID_PATTERN.test(id)) return invalid
      const qty = q === undefined ? 1 : q // a missing extra quantity counts as 1 (carts saved before repeatable extras)
      const extraName = typeof (m as any).name === 'string' && (m as any).name ? (m as any).name : id
      const badExtra = { ok: false as const, error: `Cantidad no válida para el extra «${extraName}».` }
      if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1 || qty > 10) return badExtra
      const sum = (merged.get(id) ?? 0) + qty
      if (sum > 10) return badExtra
      merged.set(id, sum)
    }
  }
  return { ok: true }
}

export async function priceSaleItems(args: {
  tenantId: string
  items: PricingInputItem[]
  canOverridePrice: boolean
  honorOverrides: boolean
  lenient?: boolean
  /** Refuse a cart without enough stock. Default: yes unless `lenient`. Point charges that run BEFORE the terminal set it (still lenient on everything else). */
  enforceStock?: boolean
  log?: { warn: (obj: object, msg: string) => void }
}): Promise<PricingResult> {
  const { tenantId, items, canOverridePrice, honorOverrides, lenient = false, log } = args
  const enforceStock = args.enforceStock ?? !lenient
  const priced: PricedSaleItem[] = []
  // Units of each product already in the cart: two lines of the same product must fit in the stock together.
  const inCart = new Map<string, number>()

  const shape = checkSaleQuantities(items)
  if (!shape.ok) return { ok: false, status: 400, error: shape.error }

  for (const item of items) {
    const product = await db.query.products.findFirst({ where: (p, { eq, and }) => and(eq(p.id, item.productId), eq(p.tenantId, tenantId)) })
    if (!product) return { ok: false, status: 400, error: 'Uno de los productos del carrito ya no está disponible. Quítalo y vuelve a agregarlo.' }
    const wanted = (inCart.get(product.id) ?? 0) + item.quantity
    inCart.set(product.id, wanted)
    if (enforceStock && product.stock < wanted) return { ok: false, status: 400, error: `No hay suficiente stock de «${product.name}». Quedan ${Math.max(0, product.stock)}.` }
    if (lenient) {
      // The Point charge is final: register the sale and log discrepancies.
      if (!enforceStock && product.stock < wanted) log?.warn({ productId: product.id, stock: product.stock, requested: item.quantity }, 'Point sale priced with insufficient stock; stock will go negative')
      if (!product.active) log?.warn({ productId: product.id }, 'Point sale priced with an inactive product (deactivated mid-sale)')
    }

    const originalPrice = Number(product.price)

    // Merge repeated entries of the same option into one with the summed
    // quantity (e.g. "extra shot" ×2). A modifier without quantity counts as 1.
    const requestedModifiers = new Map<string, { id: string; name: string; quantity: number }>()
    for (const m of item.modifiers ?? []) {
      const qty = m.quantity ?? 1
      const displayName = m.name || m.id
      if (!Number.isInteger(qty) || qty < 1 || qty > 10) {
        return { ok: false, status: 400, error: `Cantidad no válida para el extra «${displayName}».` }
      }
      const existing = requestedModifiers.get(m.id)
      if (existing) {
        existing.quantity += qty
        if (existing.quantity > 10) {
          return { ok: false, status: 400, error: `Cantidad no válida para el extra «${displayName}».` }
        }
      } else {
        requestedModifiers.set(m.id, { id: m.id, name: displayName, quantity: qty })
      }
    }

    const selectedModifiers: Array<{ id: string; name: string; price: number; quantity: number }> = []
    if (requestedModifiers.size > 0) {
      const options = await db.query.modifierOptions.findMany({
        where: (o, { inArray }) => inArray(o.id, [...requestedModifiers.keys()]),
        with: { group: { with: { productLinks: true, categoryLinks: true } } },
      })
      const optionsById = new Map(options.map(o => [o.id, o]))
      for (const requested of requestedModifiers.values()) {
        const option = optionsById.get(requested.id)
        if (!option) {
          return { ok: false, status: 400, error: `El extra «${requested.name}» ya no está disponible para «${product.name}». Quítalo y vuelve a agregarlo.` }
        }
        const linked = option.group.productLinks.some(link => link.productId === product.id) ||
          option.group.categoryLinks.some(link => link.categoryId === product.categoryId)
        if (lenient) {
          // Forgery is still rejected; anything else (inactive, unlinked
          // mid-sale) is priced from the DB and logged.
          if (option.group.tenantId !== tenantId) {
            return { ok: false, status: 400, error: `El extra «${requested.name}» ya no está disponible para «${product.name}». Quítalo y vuelve a agregarlo.` }
          }
          if (!(option.active && option.group.active && linked)) {
            log?.warn({ optionId: option.id, productId: product.id }, 'Point sale priced with an inactive or unlinked modifier (changed mid-sale)')
          }
        } else {
          const valid = option.active && option.group.active && option.group.tenantId === tenantId && linked
          if (!valid) {
            return { ok: false, status: 400, error: `El extra «${requested.name}» ya no está disponible para «${product.name}». Quítalo y vuelve a agregarlo.` }
          }
        }
        selectedModifiers.push({ id: option.id, name: option.name, price: Number(option.price), quantity: requested.quantity })
      }
    }

    const serverUnitPrice = originalPrice + selectedModifiers.reduce((sum, modifier) => sum + modifier.price * modifier.quantity, 0)
    const hasOverride = honorOverrides && item.unitPrice !== undefined
      && Math.round(item.unitPrice * 100) !== Math.round(serverUnitPrice * 100)
    if (hasOverride) {
      if (!canOverridePrice) {
        if (!item.overrideReason?.trim()) {
          // Usually a stale cart: the price changed while the item was in it
          return { ok: false, status: 403, error: `El precio de «${product.name}» cambió. Quítalo del carrito y vuelve a agregarlo.` }
        }
        return { ok: false, status: 403, error: `No tienes permiso para cambiar el precio de «${product.name}».` }
      }
      if (!item.overrideReason?.trim()) {
        return { ok: false, status: 400, error: `Escribe el motivo del cambio de precio de «${product.name}».` }
      }
    }

    const unitPrice = Math.round((hasOverride ? item.unitPrice! : serverUnitPrice) * 100) / 100
    const subtotal = Math.round(unitPrice * item.quantity * 100) / 100

    priced.push({
      productId: item.productId,
      quantity: item.quantity,
      unitPrice,
      originalPrice,
      overrideReason: hasOverride ? item.overrideReason!.trim() : null,
      modifiers: selectedModifiers,
      subtotal,
    })
  }

  return { ok: true, items: priced }
}

/**
 * Day of the week (0 = Sunday) in the BUSINESS time zone. Campaigns by weekday are decided with this day on the server,
 * and /api/public/campaigns hands it to the POS so both sides agree whatever time zone the browser is in (DC-9).
 */
export function businessDayOfWeek(date: Date = new Date()): number {
  const tz = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'
  const dayStr = date.toLocaleDateString('en-US', { timeZone: tz, weekday: 'short' })
  const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  return dayMap[dayStr] ?? date.getDay()
}

/**
 * Apply active offer campaigns (NxM, percentage) to priced items.
 * Server-side source of truth; failures degrade to no campaign discount.
 */
export async function applyActiveCampaigns(args: {
  tenantId: string
  items: PricedSaleItem[]
  date?: Date
  log?: { warn: (obj: object, msg: string) => void }
}): Promise<{ campaignDiscount: number; appliedCampaigns: Array<{ campaignId: string; name: string; type: string; discount: number }> }> {
  const { tenantId, items, date, log } = args
  try {
    const { resolved, campaignDays } = await loadActiveCampaigns(tenantId)
    if (resolved.length === 0) return { campaignDiscount: 0, appliedCampaigns: [] }
    const dayOfWeek = businessDayOfWeek(date)
    const cartLines = items.map(i => ({ productId: i.productId, unitPrice: i.unitPrice, quantity: i.quantity }))
    const { totalDiscount, results } = calculateCampaigns(cartLines, resolved, dayOfWeek, campaignDays)
    return { campaignDiscount: totalDiscount, appliedCampaigns: results }
  } catch (e) {
    log?.warn({ err: e }, 'Campaign calculation failed; proceeding without campaign discount')
    return { campaignDiscount: 0, appliedCampaigns: [] }
  }
}

export type ManualDiscountOutcome =
  | 'none' // nothing requested (0, missing, or less than one cent)
  | 'applied' // honored as requested
  | 'clamped' // honored, but cut down (see clampedBy)
  | 'over_limit' // above the cashier's percentage limit and the caller asked to refuse: nothing is applied
  | 'denied' // requested by a user without sales.discount: nothing is applied
  | 'invalid' // negative, NaN, Infinity or not a number: nothing is applied

export interface ManualDiscountResult {
  /** Money taken off the sale, in pesos with two decimals. Always 0 <= amount <= maxAmount. */
  amount: number
  /** What the browser asked for, as a number (NaN when it was not one). For the audit log. */
  requested: number
  outcome: ManualDiscountOutcome
  /** Why a 'clamped' amount was cut: the percentage limit, or the total of the sale. null otherwise. */
  clampedBy: 'limit' | 'total' | null
  /** The percentage limit in force (whole percent), null when the user has none. */
  limitPercent: number | null
  /** What that limit allows on THIS sale, in pesos; null when there is no limit. */
  limitAmount: number | null
  /** Applied amount as a percent of the base (items total after campaigns and prizes), two decimals; 0 when the base is 0. */
  percent: number
}

/**
 * Manual (cashier-typed) discount: the ONE place that decides how much of it is honored (SEC-024, owner decision D-3,
 * plus the cashier percentage limit). Pure on purpose, so POST /api/admin/sales and Point's register-sale share it.
 * The caller decides what to do with the outcome: the counter sale answers 403 on 'denied' and 'over_limit'; Point,
 * where the money was already collected, never refuses (overLimit: 'clamp') and registers the sale anyway.
 *  - without sales.discount (allowed = false) nothing is honored;
 *  - the amount is never negative and never above `maxAmount`, which the caller computes AFTER campaigns and loyalty
 *    prizes (items total - campaign discount - prize discount), so the sale total can never go below zero;
 *  - `maxPercent` (whole percent 0..100, null/undefined = no limit) caps the amount at that percent of `maxAmount`,
 *    the same base. It is computed in integer cents and ROUNDED DOWN (maxDiscountCents in @storehub/schemas, shared
 *    with the POS screen). Above it: overLimit 'refuse' gives outcome 'over_limit' with nothing applied, overLimit
 *    'clamp' (default) cuts the amount down to the limit (outcome 'clamped', clampedBy 'limit');
 *  - cents are compared as integers, so 0.1 + 0.2 style float noise cannot push the total below zero.
 */
export function resolveManualDiscount(args: {
  requested: unknown
  maxAmount: number
  allowed: boolean
  maxPercent?: number | null
  overLimit?: 'refuse' | 'clamp'
}): ManualDiscountResult {
  const requested = typeof args.requested === 'number' ? args.requested : Number(args.requested ?? 0)
  const maxCents = Math.max(Math.round((Number.isFinite(args.maxAmount) ? args.maxAmount : 0) * 100), 0)
  const limitPercent = args.maxPercent === null || args.maxPercent === undefined ? null : args.maxPercent
  const limitCents = limitPercent === null ? null : maxDiscountCents(maxCents, limitPercent)
  const base = {
    requested, limitPercent, limitAmount: limitCents === null ? null : limitCents / 100,
  }
  const result = (amountCents: number, outcome: ManualDiscountOutcome, clampedBy: 'limit' | 'total' | null): ManualDiscountResult => ({
    ...base, amount: amountCents / 100, outcome, clampedBy,
    percent: maxCents > 0 ? Math.round((amountCents * 10000) / maxCents) / 100 : 0,
  })
  if (!Number.isFinite(requested) || requested < 0) return result(0, 'invalid', null)
  const requestedCents = Math.round(requested * 100)
  if (requestedCents === 0) return result(0, 'none', null)
  if (!args.allowed) return result(0, 'denied', null)
  // The limit only matters when it is tighter than the total of the sale itself.
  const effectiveMax = limitCents === null ? maxCents : Math.min(maxCents, limitCents)
  if (requestedCents <= effectiveMax) return result(requestedCents, 'applied', null)
  const byLimit = effectiveMax < maxCents
  if (byLimit && args.overLimit === 'refuse') return result(0, 'over_limit', null)
  return result(effectiveMax, 'clamped', byLimit ? 'limit' : 'total')
}

/**
 * The percentage limit that applies to a user, or null when none does. Users who can change prices
 * (`sales.override_price`: administrador, gerente) have no percentage limit, only the cap of the total. Everybody else
 * with `sales.discount` (cashiers) gets the store setting `config.cashierDiscountMaxPercent`, 100 when the store never
 * set it (or the stored value is not a whole number from 0 to 100: it can only come from outside a validated save).
 */
export function discountLimitFor(config: unknown, permissions: readonly string[]): number | null {
  if (permissions.includes('sales.override_price')) return null
  const v = (config && typeof config === 'object' ? (config as Record<string, unknown>).cashierDiscountMaxPercent : undefined)
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100 ? v : DEFAULT_CASHIER_DISCOUNT_MAX_PERCENT
}

export const MANUAL_DISCOUNT_DENIED = 'No tienes permiso para aplicar descuentos. Pídele a un encargado que lo haga.'

/** Counter-sale refusal when the discount is above the cashier's limit. `limitAmount` is what the limit allows on this sale. */
export function manualDiscountOverLimitMessage(limitPercent: number, limitAmount: number): string {
  if (limitPercent <= 0) return 'En esta tienda los cajeros no pueden dar descuentos. Pídele a un encargado que lo haga.'
  return `Puedes dar hasta ${limitPercent} % de descuento en esta venta (${formatMoney(Math.round(limitAmount * 100))}). Pídele a un encargado un descuento mayor.`
}
