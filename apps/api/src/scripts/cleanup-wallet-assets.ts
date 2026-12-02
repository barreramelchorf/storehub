#!/usr/bin/env tsx
/**
 * Delete unused Google Wallet images from storage (loyalty-assets/). See wallet-assets-cleanup.ts.
 *
 * Run inside an API pod (it uses the pod's DATABASE_URL and STORAGE_* env):
 *   cd /app/apps/api && npx tsx src/scripts/cleanup-wallet-assets.ts                 # preview (default)
 *   cd /app/apps/api && DRY_RUN=false npx tsx src/scripts/cleanup-wallet-assets.ts   # delete
 * MIN_AGE_DAYS (default 7): only files uploaded at least that long ago are deleted.
 */
import { cleanupWalletAssets } from '../lib/loyalty/wallet-assets-cleanup.js'

const dryRun = process.env.DRY_RUN !== 'false'
const days = Number(process.env.MIN_AGE_DAYS ?? 7)
if (!Number.isFinite(days) || days < 0) { console.error('MIN_AGE_DAYS inválido'); process.exit(1) }

const r = await cleanupWalletAssets({ dryRun, minAgeMs: days * 24 * 3600 * 1000 })
console.log(`${dryRun ? '[PRUEBA] ' : ''}archivos: ${r.total} | en uso: ${r.referenced} | ${dryRun ? 'se borrarían' : 'borrados'}: ${r.deleted.length} (sin uso y con ${days}+ días)`)
for (const k of r.deleted) console.log(`  ${dryRun ? 'se borraría' : 'borrado'}: ${k}`)
process.exit(0)
