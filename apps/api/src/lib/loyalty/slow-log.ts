/** Logs a warning when a wallet operation takes longer than `limitMs`, to have evidence of slow passes in production
 *  (the log level there is "warn", so normal requests stay silent). */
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
