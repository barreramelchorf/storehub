#!/usr/bin/env tsx
/**
 * Run the landing demo expiry now (what the worker does every 10 minutes): void expired demo cards and delete the old
 * ones. For local e2e tests and operations: `cd /app/apps/api && npx tsx src/scripts/demo-expire.ts`.
 * Idempotent. Prints counts only (no names).
 */
import { expireDemoCards } from '../lib/loyalty/demo-expire.js'

const totals = await expireDemoCards()
console.log(JSON.stringify(totals))
process.exit(0)
