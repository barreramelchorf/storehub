/**
 * Queues shared by the producers (API) and the worker. Both call createQueue with these options (idempotent), so
 * whichever process starts first creates them.
 */
import type { QueueDefinition } from './queue.js'

export const JOBS = {
  noticesTick: 'loyalty-notices-tick',
  noticeSend: 'loyalty-notice-send',
  // Campaign broadcast. Long-running: heartbeat 60 s, so a worker that dies (deploy, OOM) frees the job within about
  // a minute and the retry resumes after the campaign's cursor (no customer is notified twice, except at most the
  // batch that was in flight). expire 6 h bounds a stuck send.
  campaignSend: 'loyalty-campaign-send',
  // Re-issue every reachable card of a program after its look changed. Idempotent (no notification), safe to repeat.
  programRefresh: 'loyalty-program-refresh',
  // Ask Google which cards are really on Android (display only; backfills cards from before migration 0037).
  googleReconcile: 'loyalty-google-reconcile',
  // Landing demo: void demo cards after 24 h and delete the old ones (lib/loyalty/demo-expire.ts).
  demoExpire: 'loyalty-demo-expire',
} as const

export const QUEUES: QueueDefinition[] = [
  { name: JOBS.noticesTick, retryLimit: 0 },
  { name: JOBS.noticeSend, retryLimit: 3, retryDelaySeconds: 60 },
  { name: JOBS.campaignSend, retryLimit: 10, retryDelaySeconds: 15, heartbeatSeconds: 60, expireInSeconds: 6 * 3600 },
  { name: JOBS.programRefresh, retryLimit: 3, retryDelaySeconds: 30, heartbeatSeconds: 60, expireInSeconds: 3600 },
  { name: JOBS.googleReconcile, retryLimit: 0, heartbeatSeconds: 60, expireInSeconds: 3600 },
  { name: JOBS.demoExpire, retryLimit: 0, heartbeatSeconds: 60, expireInSeconds: 1800 },
]
