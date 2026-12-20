import { buildApp } from './app.js'
import { syncAllGoogleClasses } from './lib/loyalty/google-pass.js'
import { warmUpWallet } from './lib/loyalty/warmup.js'
import { stopProducer } from './lib/jobs/producer.js'
import { getRedis, closeRedis } from './lib/redis.js'

const app = await buildApp()

// Warm the wallet pass path BEFORE accepting traffic: the first pass in a fresh process takes ~5 s, and every new pod
// (deploy, restart, autoscaler) would otherwise make a customer pay it. Never throws; capped at 25 s.
await warmUpWallet(app.log)

// Connect to Redis before traffic (shared limits; optional: lib/redis.ts).
getRedis()

const port = Number(process.env.PORT ?? 3001)
await app.listen({ port, host: '0.0.0.0' })

// Bring Google Wallet classes in line with their programs (idempotent; never blocks startup).
void syncAllGoogleClasses(app.log).catch((err) => app.log.error({ err }, 'google wallet: sync inicial falló'))

const shutdown = async () => { await app.close(); await stopProducer().catch(() => {}); await closeRedis(); process.exit(0) }
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
