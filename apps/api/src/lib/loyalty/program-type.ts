/**
 * Card type and rules of a program on create / edit (.kiro/specs/loyalty-card-types.md). Pure: the routes feed it the
 * stored program (if any) and the validated body, and write what comes back.
 *  - New program: the type from the body (default stamps) and its rules, validated.
 *  - Existing program: the type NEVER changes (its cards mean something different per type). A body that names another
 *    type is refused. Rules not sent keep their stored value.
 *  - A gift program has no stamps: welcome points 0, no prize goal (the panel does not show those fields).
 */
import { cardTypeOf, validateTypeConfig, type CardType } from '@storehub/schemas'

export interface ProgramTypeInput {
  cardType?: CardType
  typeConfig?: Record<string, unknown>
  welcomePoints: number
  rewardThreshold?: number | null
  rewardDescription?: string | null
}

export type ProgramTypeResult =
  | { ok: true; cardType: CardType; typeConfig: Record<string, unknown>; welcomePoints: number; rewardThreshold: number | null; rewardDescription: string | null }
  | { ok: false; status: 400 | 409; error: string }

export function resolveProgramType(existing: { cardType: string | null; typeConfig: unknown } | null | undefined, input: ProgramTypeInput): ProgramTypeResult {
  const stored = existing ? cardTypeOf(existing.cardType) : null
  if (stored && input.cardType && input.cardType !== stored) {
    return { ok: false, status: 409, error: 'El tipo de tarjeta no se puede cambiar. Crea un programa nuevo con el tipo que necesitas.' }
  }
  const cardType: CardType = stored ?? input.cardType ?? 'stamps'
  const raw = input.typeConfig ?? (existing && stored === cardType ? (existing.typeConfig as Record<string, unknown>) : undefined)
  const checked = validateTypeConfig(cardType, raw)
  if (!checked.ok) return { ok: false, status: 400, error: checked.error }
  if (cardType === 'stamps') {
    return { ok: true, cardType, typeConfig: {}, welcomePoints: input.welcomePoints, rewardThreshold: input.rewardThreshold ?? null, rewardDescription: input.rewardDescription ?? null }
  }
  return { ok: true, cardType, typeConfig: checked.config, welcomePoints: 0, rewardThreshold: null, rewardDescription: null }
}
