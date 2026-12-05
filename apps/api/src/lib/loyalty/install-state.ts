/**
 * Which cards a pass update or notice can reach, and what the panel shows about installation.
 *
 * Send rule (decision 2026-12-05): only skip a platform when it is CERTAIN the card is not there.
 *  - iPhone: certain. iOS registers the pass with our web service when it is added and unregisters it when removed
 *    (apple_pass_registrations). No registration = no device to push to.
 *  - Android: Google's save/delete callbacks are best-effort (they can arrive late, twice or never), so they never
 *    exclude a card. The Google object is created when the customer opens our "Agregar a Google Wallet" link, so:
 *    link opened (or a save callback) → keep sending; never checked by the reconcile job yet → keep sending (backfill
 *    in progress); checked and no object/never opened → certain it is not on Android → skip.
 * Display rule: Android "installed" = Google's own hasUsers flag (callbacks + daily reconcile); it may lag, and that
 * only affects what the panel says, not who gets notices.
 * SQL versions of the send rule: install-state-sql.ts (kept apart so this file loads without a database).
 */
import { getGoogleConfig } from './config.js'

export interface GoogleState {
  googleLinkOpenedAt: Date | null
  googleHasUsers: boolean | null
  googleCheckedAt: Date | null
}

/** Whether a Google Wallet update/message may reach this card (see the send rule above). */
export function googleMaybeInstalled(c: GoogleState, googleConfigured = !!getGoogleConfig()): boolean {
  if (!googleConfigured) return false
  return c.googleLinkOpenedAt !== null || c.googleHasUsers === true || c.googleCheckedAt === null
}

export type InstallStatus = 'yes' | 'no' | 'unknown'

/**
 * What the panel shows. `unknown` = no iPhone and Google not asked yet (only right after the migration, until the
 * reconcile job runs). Android counts only when Google says the pass has users.
 */
export function installView(c: GoogleState & { appleDevices: number }, googleConfigured = !!getGoogleConfig()) {
  const android = googleConfigured && c.googleHasUsers === true
  const iphone = c.appleDevices > 0
  const installed: InstallStatus = iphone || android ? 'yes' : googleConfigured && c.googleCheckedAt === null ? 'unknown' : 'no'
  return { installed, iphone, android, appleDevices: c.appleDevices, googleCheckedAt: c.googleCheckedAt }
}
