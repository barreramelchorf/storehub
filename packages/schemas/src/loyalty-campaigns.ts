/**
 * Scheduled campaigns (spec .kiro/specs/loyalty-scheduled-campaigns.md). Pure rules, no database: shared by the API
 * (validation, worker) and the panel (form, labels).
 *
 * The owner picks a date and an hour on the STORE's wall clock; the API stores the instant (UTC). Conversions go
 * through Intl (never "subtract 6 hours"), so they keep working if the time zone has daylight saving time.
 */
import { z } from 'zod'

/** Soonest a campaign can be scheduled (also what an edit must respect). */
export const CAMPAIGN_MIN_LEAD_MINUTES = 5
/** Furthest in the future a campaign can be scheduled. */
export const CAMPAIGN_MAX_DAYS_AHEAD = 90
/** Minimum distance between two offers of the same program (the "Oferta" field is overwritten and Google limits notices per card). */
export const CAMPAIGN_MIN_GAP_MINUTES = 60
/** A scheduled campaign still goes out up to this late (worker down, deploy). After that the offer no longer makes sense: it is not sent. */
export const CAMPAIGN_MAX_LATE_MINUTES = 120

export type CampaignStatus = 'scheduled' | 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled'
/** Why a campaign was cancelled (column cancel_reason). `owner` is a person, the rest are decided by the worker. */
export type CampaignCancelReason = 'owner' | 'late' | 'expired' | 'program_inactive' | 'loyalty_off' | 'addon_removed' | 'superseded'

/** Only a campaign still waiting for its time can be edited or cancelled; once the worker took it, it is on its way. */
export const campaignChangeable = (status: string): boolean => status === 'scheduled'

export interface WallClock { date: string; time: string; hour: number; minute: number }

/** Date (YYYY-MM-DD) and time (HH:mm) of an instant on the clock of `timeZone`. */
export function wallClockOf(instant: Date, timeZone: string): WallClock {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant).map((x) => [x.type, x.value]))
  const hour = Number(p.hour) % 24, minute = Number(p.minute)
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${String(hour).padStart(2, '0')}:${p.minute}`, hour, minute }
}

/**
 * The instant at which the store's clock reads `date` `time`. Null when the text is not a valid date/time or that
 * wall-clock time does not exist (the hour skipped when the clocks go forward). An hour that happens twice (clocks going
 * back) resolves to its first occurrence.
 */
export function zonedWallClockToUtc(date: string, time: string, timeZone: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date), t = /^(\d{2}):(\d{2})$/.exec(time)
  if (!m || !t) return null
  const [y, mo, d, h, mi] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(t[1]), Number(t[2])]
  const asUtc = Date.UTC(y, mo - 1, d, h, mi)
  const check = new Date(asUtc)
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59) return null
  // Offset of the zone near that moment, found by asking the zone what it reads for a first guess (two passes cover the offset change).
  let guess = asUtc
  for (let i = 0; i < 2; i++) {
    const w = wallClockOf(new Date(guess), timeZone)
    const [wy, wmo, wd] = w.date.split('-').map(Number)
    guess += asUtc - Date.UTC(wy, wmo - 1, wd, w.hour, w.minute)
  }
  const out = new Date(guess)
  const back = wallClockOf(out, timeZone)
  return back.date === date && back.time === time ? out : null
}

export interface ScheduleProblem { code: 'invalid' | 'too_soon' | 'too_far' | 'expires_before'; message: string }

/** Why `scheduledAt` cannot be used, or null when it can. `now` is the caller's (tests pass their own). Any hour of the day is allowed. */
export function scheduleProblem(scheduledAt: Date, now: Date, expiresAt?: Date | null): ScheduleProblem | null {
  if (Number.isNaN(scheduledAt.getTime())) return { code: 'invalid', message: 'Elige una fecha y una hora válidas.' }
  if (scheduledAt.getTime() < now.getTime() + CAMPAIGN_MIN_LEAD_MINUTES * 60_000) {
    return { code: 'too_soon', message: `Elige una hora al menos ${CAMPAIGN_MIN_LEAD_MINUTES} minutos después de ahora.` }
  }
  if (scheduledAt.getTime() > now.getTime() + CAMPAIGN_MAX_DAYS_AHEAD * 86_400_000) {
    return { code: 'too_far', message: `Se puede programar hasta ${CAMPAIGN_MAX_DAYS_AHEAD} días adelante.` }
  }
  if (expiresAt && expiresAt.getTime() <= scheduledAt.getTime()) {
    return { code: 'expires_before', message: 'La vigencia debe ser después de la hora de envío.' }
  }
  return null
}

/** Is `other` (another offer of the same program, at `otherAt`) too close to `at`? */
export const campaignsTooClose = (at: Date, otherAt: Date): boolean =>
  Math.abs(at.getTime() - otherAt.getTime()) < CAMPAIGN_MIN_GAP_MINUTES * 60_000

/** True when a scheduled campaign is too late to send (the worker was down for longer than the tolerance). */
export const campaignTooLate = (scheduledAt: Date, now: Date): boolean =>
  now.getTime() - scheduledAt.getTime() > CAMPAIGN_MAX_LATE_MINUTES * 60_000

const isoDate = z.string().datetime()

/** POST body. Without `scheduledAt` the campaign goes out right away (as before). */
export const loyaltyCampaignSchema = z.object({
  message: z.string().min(1, 'El mensaje es requerido').max(200),
  expiresAt: isoDate.nullable().optional(),
  programId: z.string().uuid().optional(),
  scheduledAt: isoDate.nullable().optional(),
})

/** PUT body of a scheduled campaign: only what is present changes. */
export const loyaltyCampaignUpdateSchema = z.object({
  message: z.string().min(1, 'El mensaje es requerido').max(200).optional(),
  expiresAt: isoDate.nullable().optional(),
  scheduledAt: isoDate.optional(),
}).refine((b) => b.message !== undefined || b.expiresAt !== undefined || b.scheduledAt !== undefined, { message: 'No hay cambios que guardar' })
