/**
 * Wallet warm-up, run before the API accepts traffic.
 *
 * The first Apple pass a fresh process builds took ~5 s (measured 2026-12-05), later ones ~1 s: loading sharp,
 * parsing the signing key and certificates, JIT, and rasterizing the stamp images. That first request used to
 * be a customer tapping "Agregar a Apple Wallet", and it happens in EVERY new pod: deploys, restarts and the
 * replicas the autoscaler adds under load. Building a few throw-away passes here moves that cost to boot, and
 * the pod only becomes Ready afterwards.
 *
 * Passes are synthetic (no customer data, nothing stored). For each active program it renders the images that
 * most cards use (0 and the welcome stamps), so the first real card of a program hits the in-memory image cache.
 * Never throws: a failed warm-up only means the old (slower first request) behaviour.
 */
import { db } from '@storehub/db'
import { buildApplePass } from './apple-pass.js'
import { isAppleConfigured } from './config.js'
import { resolveProgramPassData } from './pass-builder.js'
import type { PassData } from './pass-data.js'

const MAX_PROGRAMS = 12
const WARMUP_TIMEOUT_MS = 25_000

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void }

/** Exported for tests. passkit rejects authentication tokens shorter than 16 characters. */
export function syntheticPass(base: Partial<PassData> & Pick<PassData, 'programName' | 'businessName' | 'branding'>, points: number, threshold: number | null): PassData {
  return {
    cardId: '00000000-0000-0000-0000-000000000000',
    memberCode: 'WARMUP00',
    serialNumber: 'warmup',
    authToken: 'warmup-warmup-warmup',
    points,
    rewardThreshold: threshold,
    rewardDescription: null,
    customerName: 'Calentamiento',
    ...base,
  } as PassData
}

async function run(log: Log) {
  const started = performance.now()
  const programs = await db.query.loyaltyPrograms.findMany({
    where: (p, { eq }) => eq(p.active, true),
    columns: { name: true, branding: true, tenantId: true, rewardThreshold: true, welcomePoints: true },
    limit: MAX_PROGRAMS,
  })
  const tenants = new Map<string, { name: string; config: unknown }>()
  let passes = 0
  // One program-less pass first: loads sharp, the key/certificates and the default images.
  await buildApplePass(syntheticPass({ programName: 'warmup', businessName: 'warmup', branding: {} }, 0, 8))
  passes++
  for (const program of programs) {
    if (!tenants.has(program.tenantId)) {
      const t = await db.query.tenants.findFirst({ where: (t, { eq }) => eq(t.id, program.tenantId), columns: { name: true, config: true } })
      if (t) tenants.set(program.tenantId, t)
    }
    const resolved = resolveProgramPassData(program, tenants.get(program.tenantId))
    // Cards start at 0 or at the welcome stamps; images are cached per (stamps, colors).
    for (const points of new Set([0, program.welcomePoints])) {
      await buildApplePass(syntheticPass(resolved, points, program.rewardThreshold))
      passes++
    }
  }
  log.info({ passes, programs: programs.length, ms: Math.round(performance.now() - started) }, 'wallet warm-up listo')
}

export async function warmUpWallet(log: Log): Promise<void> {
  if (!isAppleConfigured()) return
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      run(log),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout de ${WARMUP_TIMEOUT_MS} ms`)), WARMUP_TIMEOUT_MS) }),
    ])
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'wallet warm-up falló (el primer pase será más lento)')
  } finally {
    if (timer) clearTimeout(timer)
  }
}
