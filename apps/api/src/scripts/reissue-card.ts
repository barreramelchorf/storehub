#!/usr/bin/env tsx
/**
 * Re-issue ONE card's pass now (same `sendCardUpdate` the worker uses for a whole program): Google PATCH + Apple push.
 * No notice text, no offer, no counters: a plain refresh, silent on iOS. For operations and staging tests, e.g. to check
 * that turning on "Cerca del local" does not notify before re-issuing the whole program:
 * `cd /app/apps/api && npx tsx src/scripts/reissue-card.ts <cardId>` inside an API/worker container.
 */
import { sendCardUpdate } from '../lib/loyalty/push-dispatcher.js'

const [cardId] = process.argv.slice(2)
if (!cardId || !/^[0-9a-f-]{36}$/i.test(cardId)) { console.error('uso: reissue-card.ts <cardId (uuid)>'); process.exit(1) }
await sendCardUpdate(cardId)
console.log(JSON.stringify({ reissued: cardId }))
process.exit(0)
