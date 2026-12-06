/**
 * Evidence of slow operations in production, where the log level is "warn" (normal requests stay silent).
 *  - warnIfSlow: one operation (wallet passes).
 *  - stepTimer + warnIfSlowSteps: a request with several steps (a sale), logging how long each step took, so a slow
 *    case says WHERE the time went instead of leaving it to guesswork.
 */
export async function warnIfSlow<T>(
  log: { warn: (o: object, m: string) => void },
  what: string,
  extra: Record<string, unknown>,
  fn: () => Promise<T>,
  limitMs = 1500,
): Promise<T> {
  const t0 = performance.now()
  try {
    return await fn()
  } finally {
    const ms = Math.round(performance.now() - t0)
    if (ms > limitMs) log.warn({ ...extra, ms, what }, 'wallet: operación lenta')
  }
}

export interface StepTimer {
  /** Close the current step under `name` (time since the previous mark). */
  mark(name: string): void
  readonly steps: Record<string, number>
  total(): number
}

export function stepTimer(): StepTimer {
  const t0 = performance.now()
  let last = t0
  const steps: Record<string, number> = {}
  return {
    mark(name) { const now = performance.now(); steps[name] = (steps[name] ?? 0) + Math.round(now - last); last = now },
    steps,
    total: () => Math.round(performance.now() - t0),
  }
}

/** Warn with the per-step times when the whole request took longer than `limitMs`. */
export function warnIfSlowSteps(log: { warn: (o: object, m: string) => void }, msg: string, extra: Record<string, unknown>, timer: StepTimer, limitMs = 1000): void {
  const ms = timer.total()
  if (ms > limitMs) log.warn({ ...extra, ms, steps: timer.steps }, msg)
}
