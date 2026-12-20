/**
 * Worker process: background and scheduled jobs. Same image as the API, separate entrypoint
 * (`tsx apps/api/src/worker.ts`), one replica. No HTTP server.
 * Jobs (queues in lib/jobs/definitions.ts):
 *  - scheduled loyalty notices (birthday, last visit, balance expiring) — see .kiro/specs/loyalty-scheduled-notices.md;
 *  - balance expiry of gift / cashback cards (same tick) — lib/loyalty/balance-expiry.ts;
 *  - campaign broadcasts and program re-issues (queued by the API) — lib/loyalty/campaigns.ts;
 *  - scheduled campaigns: a tick every minute queues the due ones — lib/loyalty/scheduled-campaigns.ts;
 *  - Google Wallet install reconcile (hourly) — lib/loyalty/google-reconcile.ts.
 *  - Landing demo cards: void after 24 h, delete later (every 10 minutes) — lib/loyalty/demo-expire.ts.
 *  - Point orders the browser never registered (every 2 minutes) — lib/point-server-order.ts.
 */
import { createPgBossQueue } from './lib/jobs/queue.js'
import { JOBS, QUEUES } from './lib/jobs/definitions.js'
import { runNoticesTick, deliverNotice, EXPIRY_NOTICE_KINDS, type NoticeJob } from './lib/loyalty/scheduled-notices.js'
import { processCampaign, failCampaign, refreshProgramCards } from './lib/loyalty/campaigns.js'
import { runCampaignsTick } from './lib/loyalty/scheduled-campaigns.js'
import { reconcileGoogleInstalls } from './lib/loyalty/google-reconcile.js'
import { expireDemoCards } from './lib/loyalty/demo-expire.js'
import { sweepExpiredBalances } from './lib/loyalty/balance-expiry.js'
import { reconcilePointOrders } from './lib/point-server-order.js'

const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...extra }))

const url = process.env.DATABASE_URL
if (!url) { console.error('DATABASE_URL is required'); process.exit(1) }

// Set on SIGTERM: long jobs stop between batches and retry on the next worker (campaigns resume after their cursor).
let stopping = false
const shouldStop = () => stopping

const queue = createPgBossQueue({ connectionString: url, onError: (err) => log('queue error', { error: String((err as Error)?.message ?? err) }) })
await queue.start(QUEUES)
await queue.work<Record<string, never>>(JOBS.noticesTick, async () => {
  // Expire due balances first, so a reminder never goes out for money that already expired. A failure of the sweep is
  // logged and never stops the notices (birthday, last visit) of this tick.
  await sweepExpiredBalances({ log, shouldStop }).catch((err) => log('loyalty balance sweep error', { error: String((err as Error)?.message ?? err) }))
  await runNoticesTick({
    enqueue: (job) => (job.kind && EXPIRY_NOTICE_KINDS.has(job.kind)
      ? queue.send(JOBS.expiryNoticeSend, { logId: job.logId }, { id: job.logId })
      : queue.send(JOBS.noticeSend, { logId: job.logId })),
    log,
  })
})
for (const name of [JOBS.noticeSend, JOBS.expiryNoticeSend]) {
  await queue.work<NoticeJob>(name, async (job, ctx) => {
    const result = await deliverNotice(job, { isLastAttempt: ctx.retryCount >= ctx.retryLimit, log })
    if (result === 'sent') log('loyalty notice sent', { logId: job.logId })
  })
}
await queue.work<{ campaignId: string }>(JOBS.campaignSend, async ({ campaignId }, ctx) => {
  try {
    const result = await processCampaign(campaignId, { shouldStop })
    if (result === 'stopped') throw new Error('worker stopping; the campaign resumes on retry')
    log('loyalty campaign sent', { campaignId })
  } catch (err) {
    log('loyalty campaign error', { campaignId, attempt: ctx.retryCount, error: String((err as Error)?.message ?? err) })
    if (!stopping && ctx.retryCount >= ctx.retryLimit) await failCampaign(campaignId).catch(() => {})
    throw err
  }
})
await queue.work<Record<string, never>>(JOBS.campaignsTick, async () => {
  // The send job has the campaign id as job id: queueing a campaign twice creates one job.
  await runCampaignsTick({ enqueue: (campaignId) => queue.send(JOBS.campaignSend, { campaignId }, { id: campaignId }), log })
})
await queue.work<{ programId: string }>(JOBS.programRefresh, async ({ programId }) => {
  if (await refreshProgramCards(programId, { shouldStop }) === 'stopped') throw new Error('worker stopping; the re-issue repeats on retry')
  log('loyalty program refreshed', { programId })
})
await queue.work<Record<string, never>>(JOBS.googleReconcile, async () => {
  await reconcileGoogleInstalls({ log, shouldStop })
})
await queue.work<Record<string, never>>(JOBS.demoExpire, async () => {
  await expireDemoCards({ log, shouldStop })
})
await queue.work<Record<string, never>>(JOBS.pointReconcile, async () => {
  const r = await reconcilePointOrders({ log, shouldStop })
  if (r.checked > 0) log('point orders reconciled', r)
})
await queue.schedule(JOBS.noticesTick, process.env.LOYALTY_NOTICES_CRON ?? '*/15 * * * *')
await queue.schedule(JOBS.campaignsTick, process.env.LOYALTY_CAMPAIGNS_CRON ?? '* * * * *')
await queue.schedule(JOBS.googleReconcile, process.env.LOYALTY_GOOGLE_RECONCILE_CRON ?? '7 * * * *')
await queue.schedule(JOBS.demoExpire, process.env.LOYALTY_DEMO_EXPIRE_CRON ?? '*/10 * * * *')
await queue.schedule(JOBS.pointReconcile, process.env.POINT_RECONCILE_CRON ?? '*/2 * * * *')
// First reconcile right away (backfill after migration 0037 without waiting for the hour).
await queue.send(JOBS.googleReconcile, {})
log('worker started', { jobs: QUEUES.map((q) => q.name) })

const shutdown = async () => { stopping = true; log('worker stopping'); await queue.stop(); process.exit(0) }
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
