/**
 * Cash movements (entries/exits of cash in an open cash session): categories, limits, the one rule that decides if a
 * movement is valid, the peso → cents parser the POS uses, and the expected-cash formula. No Zod and no other module,
 * so the web imports it by its own subpath (`@storehub/schemas/cash-movements`). Money is integer cents.
 * Spec: .kiro/specs/cash-sessions.md (Fase 2A).
 */

export type CashDirection = 'in' | 'out'

export const CASH_MOVEMENT_CATEGORIES = {
  out: ['supplies', 'staff_pay', 'services', 'cash_withdrawal', 'other'],
  in: ['extra_float', 'other'],
} as const satisfies Record<CashDirection, readonly string[]>

export const CASH_MOVEMENT_CATEGORY_LABELS: Record<string, string> = {
  supplies: 'Insumos',
  staff_pay: 'Pago a personal',
  services: 'Servicios',
  cash_withdrawal: 'Retiro de efectivo',
  extra_float: 'Fondo adicional',
  other: 'Otro',
}

export const CASH_MOVEMENT_DIRECTION_LABELS: Record<CashDirection, string> = { in: 'Entrada', out: 'Salida' }

export const CASH_MOVEMENT_MAX_CENTS = 10_000_000 // $100,000 per movement
/** Answers "exit bigger than the expected cash" one user may get in one session before it is flagged in the audit log. */
export const EXCEEDS_PROBE_THRESHOLD = 3
export const CASH_MOVEMENT_REASON_MIN = 3
export const CASH_MOVEMENT_REASON_MAX = 200

export function isCategoryOf(direction: string, category: string): boolean {
  return (direction === 'in' || direction === 'out') && (CASH_MOVEMENT_CATEGORIES[direction] as readonly string[]).includes(category)
}

export type MovementCheck = { ok: true } | { ok: false; error: string }

/** The single validation rule for a movement (used by the API and by the POS form). Messages are for the cashier. */
export function checkMovement(m: { direction: unknown; category: unknown; amountCents: unknown; reason: unknown }): MovementCheck {
  if (m.direction !== 'in' && m.direction !== 'out') return { ok: false, error: 'Elige si es una entrada o una salida.' }
  if (typeof m.category !== 'string' || !isCategoryOf(m.direction, m.category)) return { ok: false, error: 'Elige una categoría válida.' }
  if (typeof m.amountCents !== 'number' || !Number.isSafeInteger(m.amountCents) || m.amountCents <= 0) return { ok: false, error: 'El monto debe ser mayor a cero y tener máximo 2 decimales.' }
  if (m.amountCents > CASH_MOVEMENT_MAX_CENTS) return { ok: false, error: `El monto no puede ser mayor a $${(CASH_MOVEMENT_MAX_CENTS / 100).toLocaleString('en-US')}.` }
  if (typeof m.reason !== 'string') return { ok: false, error: 'Escribe el motivo.' }
  const len = m.reason.trim().length
  if (len < CASH_MOVEMENT_REASON_MIN) return { ok: false, error: `Escribe el motivo (mínimo ${CASH_MOVEMENT_REASON_MIN} letras).` }
  if (len > CASH_MOVEMENT_REASON_MAX) return { ok: false, error: `El motivo es muy largo (máximo ${CASH_MOVEMENT_REASON_MAX} letras).` }
  return { ok: true }
}

/**
 * What the cashier types in pesos → integer cents, without floats ("12" → 1200, "12.5" → 1250, "$1,250.50" → 125050).
 * Rejects empty, zero, negative, more than 2 decimals and anything above the limit.
 */
export function parsePesosToCents(input: string): { ok: true; cents: number } | { ok: false; error: string } {
  const bad = { ok: false as const, error: 'Escribe un monto válido, por ejemplo 150 o 150.50 (máximo 2 decimales).' }
  const t = input.trim().replace(/^\$/, '').replace(/,(?=\d{3}(\D|$))/g, '')
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(t)
  if (!m) return bad
  const cents = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || '0')
  if (cents <= 0) return { ok: false, error: 'El monto debe ser mayor a cero.' }
  if (cents > CASH_MOVEMENT_MAX_CENTS) return { ok: false, error: `El monto no puede ser mayor a $${(CASH_MOVEMENT_MAX_CENTS / 100).toLocaleString('en-US')}.` }
  return { ok: true, cents }
}

const round2 = (n: number) => Math.round(n * 100) / 100

/**
 * Expected cash in the drawer, in dollars (as stored in cash_sessions). The ONE formula: the close, the "exit bigger
 * than the cash" warning and the closed-session report all use it. Sales are dollars (numeric(10,2)), movements cents.
 */
export function expectedCashFrom(openingFloat: number, cashSales: number, movementsInCents = 0, movementsOutCents = 0): number {
  return round2(openingFloat + cashSales + (movementsInCents - movementsOutCents) / 100)
}

/** True when an exit is bigger than the cash that should be in the drawer (equal does not warn). Entries never warn. */
export function exitExceedsExpected(direction: CashDirection, amountCents: number, expectedCash: number): boolean {
  return direction === 'out' && amountCents / 100 > expectedCash
}

/**
 * A session closed by an old API version (rolling deploy) stored expected = float + cash sales, ignoring movements that
 * a new version had registered. Detected from the snapshot alone: net movements ≠ 0 and the stored expected equals the
 * old formula. Returns the corrected numbers, or null when the stored close is fine.
 */
export function closedWithoutMovements(s: {
  openingFloat: number; cashSales: number | null; expectedCash: number | null; closingCount: number | null
}, inCents: number, outCents: number): { expectedCashWithMovements: number; differenceWithMovements: number | null } | null {
  if (s.expectedCash == null || s.cashSales == null || inCents === outCents) return null
  if (round2(s.expectedCash) !== round2(s.openingFloat + s.cashSales)) return null
  const expectedCashWithMovements = expectedCashFrom(s.openingFloat, s.cashSales, inCents, outCents)
  return { expectedCashWithMovements, differenceWithMovements: s.closingCount == null ? null : round2(s.closingCount - expectedCashWithMovements) }
}

/**
 * Difference to show for a session in the history. A session closed by an old API version stored a difference that ignores
 * the movements: show the corrected one (closedWithoutMovements.differenceWithMovements), never the stored one as if it were good.
 */
export function shownDifference(s: { difference: string | number | null; closedWithoutMovements?: { differenceWithMovements: number | null } | null }): number | null {
  if (s.closedWithoutMovements && s.closedWithoutMovements.differenceWithMovements != null) return s.closedWithoutMovements.differenceWithMovements
  return s.difference == null ? null : Number(s.difference)
}

/** Which total rows the close summary shows: only the side that has money. Voided movements are listed apart and never add up. */
export function closeSummaryRows(movements: { inCents: number; outCents: number } | null | undefined): { showIn: boolean; showOut: boolean } {
  return { showIn: (movements?.inCents ?? 0) > 0, showOut: (movements?.outCents ?? 0) > 0 }
}
