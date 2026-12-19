#!/usr/bin/env tsx
/**
 * Run one scheduled-notices tick now and deliver the due notices inline (no queue). For local e2e tests
 * and operations: `cd /app/apps/api && npx tsx src/scripts/notices-tick.ts` inside an API/worker container.
 * Idempotent: the notice log guarantees one notice per card, kind and period.
 * `--now=2027-03-16T15:00:00Z` runs the tick as if it were that instant (e2e tests with injected clocks; the
 * expiry sweep and the expiring/coupon/discount checks in SQL still use the real clock).
 */
import { runNoticesTick, deliverNotice, type NoticeJob } from '../lib/loyalty/scheduled-notices.js'
import { sweepExpiredBalances } from '../lib/loyalty/balance-expiry.js'

// Same order as the worker's tick: expire due balances, then the notices.
const expired = await sweepExpiredBalances().catch((err) => { console.error('sweep failed', err); return -1 })

const nowArg = process.argv.find((a) => a.startsWith('--now='))?.slice(6)
const now = nowArg ? new Date(nowArg) : undefined
if (now && Number.isNaN(now.getTime())) { console.error('invalid --now'); process.exit(1) }

const due: NoticeJob[] = []
const totals = await runNoticesTick({ now, enqueue: async (job) => { due.push(job) } })
const results: Record<string, number> = {}
for (const job of due) {
  const r = await deliverNotice(job, { isLastAttempt: true })
  results[r] = (results[r] ?? 0) + 1
}
console.log(JSON.stringify({ ...totals, delivered: results, expired }))
process.exit(0)
