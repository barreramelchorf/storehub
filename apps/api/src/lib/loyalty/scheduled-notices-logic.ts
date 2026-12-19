/**
 * Pure rules for scheduled loyalty notices (birthday, last-visit reminder). No DB, no I/O.
 * Design: .kiro/specs/loyalty-scheduled-notices.md
 */
// expiring: N days before a balance expires (gift, cashback; part 5). expiry_applied / expiry_cancelled: an expiry was
// applied to (or removed from) cards already issued; their text is written when the owner does it (log.message).
export type NoticeKind = 'birthday' | 'inactive' | 'expiring' | 'expiry_applied' | 'expiry_cancelled'

export interface LocalNow { date: string; year: number; month: number; day: number; hour: number }

/** Wall-clock date/hour in the store's time zone. */
export function localNow(now: Date, timeZone: string): LocalNow {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map((p) => [p.type, p.value]))
  const year = Number(parts.year), month = Number(parts.month), day = Number(parts.day)
  return { date: `${parts.year}-${parts.month}-${parts.day}`, year, month, day, hour: Number(parts.hour) % 24 }
}

export function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
}

/** Month/day pairs whose birthday is celebrated today (Feb 29 on Feb 28 in non-leap years). */
export function birthdayMonthDaysToday(local: Pick<LocalNow, 'year' | 'month' | 'day'>): Array<{ month: number; day: number }> {
  const today = [{ month: local.month, day: local.day }]
  if (local.month === 2 && local.day === 28 && !isLeapYear(local.year)) today.push({ month: 2, day: 29 })
  return today
}

/** Whether a stored birth date (YYYY-MM-DD, year may be a placeholder) is celebrated today. */
export function isBirthdayToday(birthDate: string | null | undefined, local: Pick<LocalNow, 'year' | 'month' | 'day'>): boolean {
  const m = birthDate ? /^\d{4}-(\d{2})-(\d{2})/.exec(birthDate) : null
  if (!m) return false
  const [month, day] = [Number(m[1]), Number(m[2])]
  return birthdayMonthDaysToday(local).some((x) => x.month === month && x.day === day)
}

/** Scheduled notices go out once the store's local hour reaches the program's send hour. */
export function isSendTime(local: Pick<LocalNow, 'hour'>, sendHour: number): boolean {
  return local.hour >= sendHour
}

/** The last visit, or enrollment if the customer never came. */
export function lastVisitOf(card: { lastScanAt: Date | null; createdAt: Date }): Date {
  return card.lastScanAt ?? card.createdAt
}

/** Calendar date (YYYY-MM-DD) of an instant in the store's time zone. */
export function localDateOf(instant: Date, timeZone: string): string {
  return localNow(instant, timeZone).date
}

/**
 * Last-visit reminder rule, in calendar days of the store's time zone (not elapsed hours): due when
 * local date of the last visit + N days <= local today. So it is the same for a customer who visited at 09:00 or at
 * 21:00, and the notice goes out at the configured send hour, not at the hour of the last visit.
 * Twin of the SQL in runNoticesTick (scheduled-notices.ts); the e2e test checks both agree.
 */
export function isInactiveDue(lastVisit: Date, localToday: string, days: number, timeZone: string): boolean {
  const toDay = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))) / 86_400_000
  return toDay(localToday) - toDay(localDateOf(lastVisit, timeZone)) >= days
}

/** Period key of a birthday notice: one per year. (Inactivity periods are computed in SQL: the local date of the last visit.) */
export function birthdayPeriod(localYear: number): string {
  return String(localYear)
}
