/** SQL versions of the send rule in install-state.ts, for the loyalty_cards row in scope. */
import { sql, type SQL } from 'drizzle-orm'
import { loyaltyCards } from '@storehub/db'
import { getGoogleConfig } from './config.js'

/** SQL twin of `googleMaybeInstalled` for the loyalty_cards row in scope. */
export function googleMaybeInstalledSql(googleConfigured = !!getGoogleConfig()): SQL {
  if (!googleConfigured) return sql`false`
  return sql`(${loyaltyCards.googleLinkOpenedAt} is not null or ${loyaltyCards.googleHasUsers} = true or ${loyaltyCards.googleCheckedAt} is null)`
}

/** SQL: the card has at least one registered iPhone. */
export function appleInstalledSql(): SQL {
  return sql`exists (select 1 from apple_pass_registrations r where r.card_id = ${loyaltyCards.id})`
}

/** SQL: a campaign / program re-issue can reach the card on some platform. */
export function reachableSql(googleConfigured = !!getGoogleConfig()): SQL {
  // Landing demo cards (demo_expires_at set) never receive campaigns or re-issues: they only move with their own visit/redeem.
  return sql`(${loyaltyCards.demoExpiresAt} is null and (${appleInstalledSql()} or ${googleMaybeInstalledSql(googleConfigured)}))`
}

