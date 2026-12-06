/**
 * Loyalty in the point of sale — pure rules (no DB). Design: .kiro/specs/loyalty-pos.md.
 *
 * Scan receipt: when the cashier scans a card in the POS the server returns a signed receipt (card, how it was read,
 * when). The browser keeps it with the cart or comanda and sends it with the sale. The server signs the time, so the
 * "scanned long before checkout" rule cannot be faked, and only a receipt from the card's QR can redeem (phase 1 rule).
 */
import crypto from 'node:crypto'

export const SCAN_RECEIPT_TTL_MS = 24 * 3600_000 // covers long comandas; an older receipt is rejected
export const LATE_SCAN_MS = 120 * 60_000 // decision 2026-12-05: ask before stamping after 2 h

export interface ScanReceipt {
  /** tenant */ t: string
  /** card id */ c: string
  /** how it was read */ v: 'qr' | 'phone'
  /** the QR held the member code (can redeem); false for phone lookups and old UUID QRs */ r: boolean
  /** scanned at (ms, server clock) */ s: number
}

function key(): Buffer {
  return crypto.createHmac('sha256', process.env.JWT_SECRET ?? 'dev-secret').update('pos-loyalty-scan-receipt-v1').digest()
}

export function signScanReceipt(r: ScanReceipt): string {
  const body = Buffer.from(JSON.stringify(r)).toString('base64url')
  const sig = crypto.createHmac('sha256', key()).update(body).digest('base64url')
  return `${body}.${sig}`
}

/** The receipt if it is ours, for this tenant and not expired; otherwise why not. */
export function verifyScanReceipt(token: unknown, tenantId: string, now = Date.now()): { ok: true; receipt: ScanReceipt } | { ok: false; reason: string } {
  if (typeof token !== 'string' || token.length > 1000) return { ok: false, reason: 'comprobante inválido' }
  const [body, sig, extra] = token.split('.')
  if (!body || !sig || extra !== undefined) return { ok: false, reason: 'comprobante inválido' }
  const expected = crypto.createHmac('sha256', key()).update(body).digest()
  const given = Buffer.from(sig, 'base64url')
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { ok: false, reason: 'comprobante inválido' }
  let r: ScanReceipt
  try { r = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) } catch { return { ok: false, reason: 'comprobante inválido' } }
  if (r.t !== tenantId) return { ok: false, reason: 'la tarjeta es de otra tienda' }
  if (typeof r.s !== 'number' || r.s > now + 60_000) return { ok: false, reason: 'comprobante inválido' }
  if (now - r.s > SCAN_RECEIPT_TTL_MS) return { ok: false, reason: 'el escaneo venció; vuelve a escanear la tarjeta' }
  return { ok: true, receipt: r }
}

/** Decision D6: at least one paid unit per card (2 lattes allow 2 cards). */
export function tooManyCards(cards: number, paidUnits: number): boolean {
  return cards > Math.max(0, paidUnits)
}

/** Scanned more than 2 h before checkout. */
export function isLateScan(scannedAtMs: number, now = Date.now()): boolean {
  return now - scannedAtMs > LATE_SCAN_MS
}

/**
 * Noon (business time zone) of a YYYY-MM-DD day: the moment recorded for the stamp of a backdated sale, so it counts
 * on the sale's day (daily limit, history) and not on the day it was approved.
 */
export function businessNoon(ymd: string, timeZone = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'): Date {
  const guess = new Date(`${ymd}T12:00:00Z`)
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(guess).map((p) => [p.type, p.value]))
  const asLocal = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute))
  return new Date(guess.getTime() - (asLocal - guess.getTime()))
}

export interface ParsedSaleCard { receipt: ScanReceipt; confirmLate: boolean; rewardIndex?: number }

/**
 * Cards sent with a sale → validated list. `quantities` = units of each sale line, in order.
 *  strict (normal checkout, nothing paid yet): any problem rejects the sale so the cashier fixes the cart.
 *  lenient (Point: the terminal already charged): problems never block the sale; bad receipts are dropped, a repeated
 *  card counts once and stamp cards beyond the paid units are dropped, each with a warning for the log.
 * Prize in the sale (part 2): a card may mark ONE unit of a line (`rewardIndex`) as its free product. Only a receipt
 * read from the card's QR can redeem (phase 1 rule). That card gets no stamp (a visit OR a redemption), so the rule
 * "1 paid product per card" counts only stamping cards against the units that are not prizes.
 */
export function parseSaleCards(
  input: Array<{ token: string; confirmLate?: boolean; rewardItemIndex?: number }> | undefined, tenantId: string, quantities: number[],
  mode: 'strict' | 'lenient', now = Date.now(),
): { ok: true; cards: ParsedSaleCard[]; rewardUnits: number[]; warnings: string[] } | { ok: false; error: string } {
  const cards: ParsedSaleCard[] = []
  const warnings: string[] = []
  const rewardUnits = quantities.map(() => 0)
  const fail = (error: string, warning: string) => { if (mode === 'strict') return { ok: false as const, error }; warnings.push(warning); return null }
  for (const item of input ?? []) {
    const v = verifyScanReceipt(item.token, tenantId, now)
    if (!v.ok) { const f = fail(`Tarjeta de lealtad: ${v.reason}.`, v.reason); if (f) return f; continue }
    if (cards.some((c) => c.receipt.c === v.receipt.c)) { const f = fail('La misma tarjeta de lealtad está dos veces en la venta.', 'tarjeta repetida'); if (f) return f; continue }
    const card: ParsedSaleCard = { receipt: v.receipt, confirmLate: item.confirmLate === true }
    if (item.rewardItemIndex !== undefined) {
      const i = item.rewardItemIndex
      if (!v.receipt.r) {
        const f = fail('Para canjear un premio hay que escanear el QR de la tarjeta (no por celular).', 'premio sin QR'); if (f) return f
      } else if (!Number.isInteger(i) || i < 0 || i >= quantities.length || rewardUnits[i] >= quantities[i]) {
        const f = fail('El producto elegido como premio no está en la venta.', 'premio en un producto inválido'); if (f) return f
      } else {
        card.rewardIndex = i
        rewardUnits[i]++
      }
    }
    cards.push(card)
  }
  const paidUnits = quantities.reduce((n, q) => n + q, 0) - rewardUnits.reduce((n, q) => n + q, 0)
  const stamping = cards.filter((c) => c.rewardIndex === undefined)
  if (tooManyCards(stamping.length, paidUnits)) {
    if (mode === 'strict') return { ok: false, error: `Debe haber al menos 1 producto por tarjeta de lealtad (${paidUnits} ${paidUnits === 1 ? 'producto' : 'productos'}, ${stamping.length} tarjetas).` }
    warnings.push(`más tarjetas (${stamping.length}) que productos (${paidUnits})`)
    const drop = new Set(stamping.slice(Math.max(0, paidUnits)).map((c) => c.receipt.c))
    for (let k = cards.length - 1; k >= 0; k--) if (drop.has(cards[k].receipt.c)) cards.splice(k, 1)
  }
  return { ok: true, cards, rewardUnits, warnings }
}

/**
 * Prize units in a priced sale (same code for normal checkout and Point, and mirrored by the POS for the total):
 *  - the free unit is worth the product's catalog price (modifiers are still charged), never more than what that unit
 *    costs in the sale;
 *  - campaigns (NxM, %) run on the sale WITHOUT the free units, so a 2x1 and a prize never discount the same unit.
 */
export function applyRewardUnits<T extends { quantity: number; unitPrice: number; originalPrice: number; subtotal: number }>(
  items: T[], rewardUnits: number[],
): { campaignItems: T[]; rewardDiscount: number; unitAmount: number[] } {
  const unitAmount = items.map((i) => Math.round(Math.min(i.originalPrice, i.unitPrice) * 100) / 100)
  const rewardDiscount = Math.round(items.reduce((sum, _i, k) => sum + (rewardUnits[k] ?? 0) * unitAmount[k], 0) * 100) / 100
  const campaignItems = items
    .map((i, k) => {
      const quantity = i.quantity - (rewardUnits[k] ?? 0)
      return { ...i, quantity, subtotal: Math.round(i.unitPrice * quantity * 100) / 100 }
    })
    .filter((i) => i.quantity > 0)
  return { campaignItems, rewardDiscount, unitAmount }
}
