/**
 * Queues shared by the producers (API) and the worker. Both call createQueue with these options (idempotent), so
 * whichever process starts first creates them.
 */
import type { QueueDefinition } from './queue.js'

export const JOBS = {
  noticesTick: 'loyalty-notices-tick',
  noticeSend: 'loyalty-notice-send',
  // Notices of the kinds added with the card types (expiring, expiry_applied, expiry_cancelled). A separate queue so a
  // worker from before them (during a rolling deploy) never takes one and marks it failed: they wait for the new worker.
  // Sent with the notice log id as the job id, so queueing the same pending notice twice creates one job.
  expiryNoticeSend: 'loyalty-expiry-notice-send',
  // Campaign broadcast. Long-running: heartbeat 60 s, so a worker that dies (deploy, OOM) frees the job within about
  // a minute and the retry resumes after the campaign's cursor (no customer is notified twice, except at most the
  // batch that was in flight). expire 6 h bounds a stuck send.
  campaignSend: 'loyalty-campaign-send',
  // Every minute: queue the scheduled campaigns that are due (lib/loyalty/scheduled-campaigns.ts).
  campaignsTick: 'loyalty-campaigns-tick',
  // Re-issue every reachable card of a program after its look changed. Idempotent (no notification), safe to repeat.
  programRefresh: 'loyalty-program-refresh',
  // Ask Google which cards are really on Android (display only; backfills cards from before migration 0037).
  googleReconcile: 'loyalty-google-reconcile',
  // Landing demo: void demo cards after 24 h and delete the old ones (lib/loyalty/demo-expire.ts).
  demoExpire: 'loyalty-demo-expire',
  // Point orders the browser never registered (lib/point-server-order.ts, reconcilePointOrders).
  pointReconcile: 'point-reconcile',
} as const

export const QUEUES: QueueDefinition[] = [
  { name: JOBS.noticesTick, retryLimit: 0 },
  { name: JOBS.noticeSend, retryLimit: 3, retryDelaySeconds: 60 },
  { name: JOBS.expiryNoticeSend, retryLimit: 3, retryDelaySeconds: 60 },
  { name: JOBS.campaignSend, retryLimit: 10, retryDelaySeconds: 15, heartbeatSeconds: 60, expireInSeconds: 6 * 3600 },
  { name: JOBS.campaignsTick, retryLimit: 0, expireInSeconds: 120 },
  { name: JOBS.programRefresh, retryLimit: 3, retryDelaySeconds: 30, heartbeatSeconds: 60, expireInSeconds: 3600 },
  { name: JOBS.googleReconcile, retryLimit: 0, heartbeatSeconds: 60, expireInSeconds: 3600 },
  { name: JOBS.demoExpire, retryLimit: 0, heartbeatSeconds: 60, expireInSeconds: 1800 },
  { name: JOBS.pointReconcile, retryLimit: 0, heartbeatSeconds: 60, expireInSeconds: 600 },
]
