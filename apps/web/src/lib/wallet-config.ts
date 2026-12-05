/**
 * How long the "Agregar a Wallet" buttons stay in "Preparando tu tarjeta…" after a tap, in ms.
 *
 * Read on the SERVER at request time (the loyalty pages are force-dynamic) and passed down as a prop, so the same
 * web image uses a different value per environment: WALLET_PENDING_MS comes from the Pulumi stack config
 * (`storehub:walletPendingMs`). Changing it is an infra-only change (pulumi up), no image build.
 *
 * The button also resets as soon as the visitor comes back to the page; this is the upper bound for when the
 * browser never hides the page (iOS shows the Wallet sheet on top of it, so that event may not fire).
 */
export const WALLET_PENDING_DEFAULT_MS = 6000
export const WALLET_PENDING_MIN_MS = 1000
export const WALLET_PENDING_MAX_MS = 30000

export function walletPendingMs(raw: string | undefined = process.env.WALLET_PENDING_MS): number {
  const n = Number(raw)
  if (raw === undefined || raw.trim() === '' || !Number.isFinite(n)) return WALLET_PENDING_DEFAULT_MS
  return Math.min(WALLET_PENDING_MAX_MS, Math.max(WALLET_PENDING_MIN_MS, Math.round(n)))
}
