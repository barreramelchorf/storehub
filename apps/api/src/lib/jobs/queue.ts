/**
 * Background job queue. Postgres-backed (pg-boss, own schema `pgboss` in the app database), behind a small
 * interface so the backend can be swapped later (e.g. BullMQ) without touching job code.
 * Jobs survive restarts, are retried with backoff and run on the `worker` process (src/worker.ts).
 */
import { PgBoss } from 'pg-boss'

export interface QueueDefinition { name: string; retryLimit?: number; retryDelaySeconds?: number; heartbeatSeconds?: number; expireInSeconds?: number }
export interface JobHandlerContext { retryCount: number; retryLimit: number }

export interface JobQueue {
  start(queues: QueueDefinition[]): Promise<void>
  stop(): Promise<void>
  /** `id`: a fixed job id; sending again while that job exists is ignored (pg-boss keeps one job per id). */
  send<T extends object>(name: string, data: T, opts?: { id?: string }): Promise<void>
  schedule(name: string, cron: string): Promise<void>
  work<T extends object>(name: string, handler: (data: T, ctx: JobHandlerContext) => Promise<void>): Promise<void>
}

/**
 * `producer: true` = the API: only sends jobs (no maintenance, no cron, small pool); the worker supervises and runs
 * them. Both create the queues (idempotent) and apply their options, so a changed option reaches existing queues.
 */
export function createPgBossQueue(opts: { connectionString: string; onError?: (err: unknown) => void; producer?: boolean }): JobQueue {
  const boss = new PgBoss({
    connectionString: opts.connectionString, schema: 'pgboss',
    ...(opts.producer ? { supervise: false, schedule: false, max: 2 } : {}),
  })
  boss.on('error', (err) => opts.onError?.(err))
  const limits = new Map<string, number>()
  return {
    async start(queues) {
      await boss.start()
      for (const q of queues) {
        limits.set(q.name, q.retryLimit ?? 0)
        const options = {
          retryLimit: q.retryLimit ?? 0, retryDelay: q.retryDelaySeconds ?? 30, retryBackoff: true,
          ...(q.heartbeatSeconds ? { heartbeatSeconds: q.heartbeatSeconds } : {}),
          ...(q.expireInSeconds ? { expireInSeconds: q.expireInSeconds } : {}),
        }
        await boss.createQueue(q.name, options)
        await boss.updateQueue(q.name, options)
      }
    },
    async stop() { await boss.stop({ graceful: true }) },
    async send(name, data, o) { await boss.send(name, data, o?.id ? { id: o.id } : undefined) },
    async schedule(name, cron) { await boss.schedule(name, cron, null, { tz: 'UTC' }) },
    async work(name, handler) {
      await boss.work(name, async (jobs: Array<{ data: unknown; retryCount: number }>) => {
        for (const job of jobs) await handler(job.data as never, { retryCount: job.retryCount, retryLimit: limits.get(name) ?? 0 })
      })
    },
  }
}
