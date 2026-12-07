/**
 * The `passesUpdatedSince` tag of the Apple web service. We hand out milliseconds since the epoch;
 * devices registered before 2026-12-07 still hold tags in seconds. Both are accepted: any value
 * below 1e11 is seconds (1e11 s is the year 5138; 1e11 ms is 1973).
 */
export function parseUpdateTag(tag: string | undefined | null): Date | null {
  if (!tag || !/^\d{1,16}$/.test(tag)) return null
  const n = Number(tag)
  return new Date(n < 1e11 ? n * 1000 : n)
}
