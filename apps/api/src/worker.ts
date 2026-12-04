/**
 * Worker process: background and scheduled jobs. Same image as the API, separate entrypoint
 * (`tsx apps/api/src/worker.ts`), one replica. No HTTP server.
 * Jobs: scheduled loyalty notices (birthday, last visit) — see .kiro/specs/loyalty-scheduled-notices.md.
 */
import { createPgBossQueue } from './lib/jobs/queue.js'
import { runNoticesTick, deliverNotice, type NoticeJob } from './lib/loyalty/scheduled-notices.js'

const TICK = 'loyalty-notices-tick'
const SEND = 'loyalty-notice-send'
const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...extra }))

const url = process.env.DATABASE_URL
if (!url) { console.error('DATABASE_URL is required'); process.exit(1) }

const queue = createPgBossQueue({ connectionString: url, onError: (err) => log('queue error', { error: String((err as Error)?.message ?? err) }) })
await queue.start([
  { name: TICK, retryLimit: 0 },
  { name: SEND, retryLimit: 3, retryDelaySeconds: 60 },
])
await queue.work<Record<string, never>>(TICK, async () => {
  await runNoticesTick({ enqueue: (job) => queue.send(SEND, job), log })
})
await queue.work<NoticeJob>(SEND, async (job, ctx) => {
  const result = await deliverNotice(job, { isLastAttempt: ctx.retryCount >= ctx.retryLimit, log })
  if (result === 'sent') log('loyalty notice sent', { logId: job.logId })
})
await queue.schedule(TICK, process.env.LOYALTY_NOTICES_CRON ?? '*/15 * * * *')
log('worker started', { jobs: [TICK, SEND] })

const shutdown = async () => { log('worker stopping'); await queue.stop(); process.exit(0) }
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
