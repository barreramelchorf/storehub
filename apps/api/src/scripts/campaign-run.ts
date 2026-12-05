#!/usr/bin/env tsx
/**
 * Send (or resume) one campaign inline, the same code the worker runs. For local e2e tests and operations:
 * `npx tsx src/scripts/campaign-run.ts <campaignId> [--stop-after=N]` (N batches, then stop as if the worker shut down).
 */
import { processCampaign } from '../lib/loyalty/campaigns.js'

const [campaignId, ...rest] = process.argv.slice(2)
if (!campaignId) { console.error('uso: campaign-run.ts <campaignId> [--stop-after=N]'); process.exit(1) }
const stopAfter = Number(rest.find((a) => a.startsWith('--stop-after='))?.split('=')[1] ?? Infinity)
let batches = 0
const result = await processCampaign(campaignId, { shouldStop: () => batches++ >= stopAfter })
console.log(JSON.stringify({ result }))
process.exit(0)
