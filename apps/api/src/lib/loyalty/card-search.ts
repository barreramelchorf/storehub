/**
 * Card search by customer name or phone (.kiro/specs/loyalty-search.md). One matcher shared by the live search
 * (`GET /api/admin/loyalty/cards/search`, loyalty.scan) and the admin list (`GET /api/admin/loyalty/cards?search=`).
 *
 * Name: every word typed must appear inside the name (any word, any position), ignoring accents and case. Both sides are
 * normalized in SQL with `lower(unaccent(x))`, so the same dictionary applies to the typed text and the stored name
 * (`unaccent` also folds ñ into n: "nino" finds "Niño", decided by the owner). At least one typed word needs 3 letters.
 * Phone (no letters in the text): at least 4 digits. 10 digits (also with +52 / 521) = the whole number; 4 to 9 = the
 * last digits. Compared on the digits of the stored value, so legacy free-format numbers ("55 4578 3005") still match.
 */
import { sql, type SQL } from 'drizzle-orm'
import { cardDeliveryProblem, isMoneyType, parseCardSearchText, type ParsedCardSearch } from '@storehub/schemas'

export const SEARCH_MAX_RESULTS = 10

/** Decide whether the text is a name or a phone and apply the minimums (shared with the screen: @storehub/schemas). */
export const parseCardQuery = parseCardSearchText
export type ParsedCardQuery = ParsedCardSearch

/** Escape LIKE wildcards so "%" or "_" typed by a user match themselves instead of everything. */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

/** Digits of a stored phone, in SQL. */
const phoneDigits = (phone: unknown) => sql`regexp_replace(coalesce(${phone}, ''), '[^0-9]', '', 'g')`

/** SQL condition for a parsed (valid) query over the `customer_name` and `customer_phone` columns of loyalty_cards. */
export function cardMatchSql(q: Exclude<ParsedCardQuery, { kind: 'error' }>, cols: { customerName: unknown; customerPhone: unknown }): SQL {
  if (q.kind === 'phone') {
    return q.whole
      ? sql`right(${phoneDigits(cols.customerPhone)}, 10) = ${q.digits}`
      : sql`right(${phoneDigits(cols.customerPhone)}, ${q.digits.length}) = ${q.digits}`
  }
  const parts = q.words.map((w) => sql`lower(unaccent(${cols.customerName})) like lower(unaccent(${`%${escapeLike(w)}%`})) escape '\\'`)
  return sql.join(parts, sql` and `)
}

/** Last 4 digits of a stored phone, or null. The only part of the number a cashier sees in the results. */
export function phoneLast4(phone: string | null | undefined): string | null {
  const d = String(phone ?? '').replace(/\D/g, '')
  return d.length >= 4 ? d.slice(-4) : null
}

interface SearchRow {
  id: string
  customerName: string
  customerPhone: string | null
  status: string
  points: number
  balanceCents: number | null
  usesLeft: number | null
  expiresAt: Date | string | null
  program: { id: string; name: string; cardType: string; active: boolean } | null
}

/**
 * What the search returns for each card. Deliberately no email, no full phone, no birth date, no pass credentials.
 * `delivery`: short reason the card cannot be handed over (same rule as "Entregar tarjeta"), or null.
 * `hideBalance` (users without loyalty.manage): the balance of gift and cashback cards is not given by name or phone (null);
 * the cashier sees it when scanning the card's QR, which is where the charge happens (review of 7bfaeb4).
 */
export function searchResultView(r: SearchRow, timeZone?: string, opts: { hideBalance?: boolean } = {}) {
  return {
    id: r.id,
    customerName: r.customerName,
    phoneLast4: phoneLast4(r.customerPhone),
    status: r.status,
    points: r.points,
    balanceCents: opts.hideBalance && isMoneyType(r.program?.cardType) ? null : r.balanceCents,
    usesLeft: r.usesLeft,
    expiresAt: r.expiresAt,
    program: r.program ? { id: r.program.id, name: r.program.name, cardType: r.program.cardType, active: r.program.active } : null,
    delivery: cardDeliveryProblem(r, r.program?.cardType, { timeZone })?.short ?? null,
  }
}
