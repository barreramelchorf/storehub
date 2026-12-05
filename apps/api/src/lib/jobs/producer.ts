/**
 * The API's handle to the job queue: sends jobs for the worker (no maintenance, no cron, 2 connections). Started
 * lazily on the first send, so processes that never queue anything (and unit tests) never connect.
 */
import { createPgBossQueue, type JobQueue } from './queue.js'
import { QUEUES } from './definitions.js'

let producer: Promise<JobQueue> | null = null

export function getProducer(): Promise<JobQueue> {
  if (!producer) {
    const url = process.env.DATABASE_URL
    if (!url) return Promise.reject(new Error('DATABASE_URL is required to queue jobs'))
    const q = createPgBossQueue({ connectionString: url, producer: true, onError: (err) => console.error('[jobs] producer error', err) })
    producer = q.start(QUEUES).then(() => q)
    // A failed start (database down) must not stick: the next send tries again.
    producer.catch(() => { producer = null })
  }
  return producer
}

/** Stop the producer on shutdown (no-op if it never started). */
export async function stopProducer(): Promise<void> {
  if (!producer) return
  const p = producer
  producer = null
  await (await p.catch(() => null))?.stop()
}
