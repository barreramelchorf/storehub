/**
 * Loads the landing demo store (tenant + its single active program + the system user) and keeps the answer in memory for a few
 * seconds, so a promotion peak does not repeat three queries per request. Written with injected queries (no database import)
 * so it is unit tested directly. A missing or misconfigured demo store (the seed was not run) is logged ONCE per reason, not
 * per request, and answers null (the demo is then simply off).
 */
import { isDemoTenant } from './demo-logic.js'

export interface DemoDeps<Tenant extends { id: string; slug: string; config?: unknown }, Program extends { rewardThreshold: number | null }> {
  slug: () => string
  findTenant: (slug: string) => Promise<Tenant | undefined>
  findActivePrograms: (tenantId: string) => Promise<Program[]>
  findSystemUserId: (tenantId: string, email: string) => Promise<string | undefined>
  log: { warn: (msg: string) => void }
  ttlMs: number
  now?: () => number
}

export type LoadedDemo<Tenant, Program> = { tenant: Tenant; program: Program; systemUserId: string }

export function createDemoLoader<Tenant extends { id: string; slug: string; config?: unknown }, Program extends { rewardThreshold: number | null }>(deps: DemoDeps<Tenant, Program>) {
  const now = deps.now ?? Date.now
  let cached: { at: number; value: LoadedDemo<Tenant, Program> | null } | null = null
  let inflight: Promise<LoadedDemo<Tenant, Program> | null> | null = null
  const warned = new Set<string>()
  const warnOnce = (reason: string) => {
    if (warned.has(reason)) return
    warned.add(reason)
    deps.log.warn(`[demo] ${reason} La landing no mostrará la demo. Corre apps/api/src/scripts/seed-demo-store.ts (idempotente).`)
  }

  async function fetchOnce(): Promise<LoadedDemo<Tenant, Program> | null> {
    const slug = deps.slug()
    if (!slug) { warnOnce('DEMO_TENANT_SLUG está vacío.'); return null }
    const tenant = await deps.findTenant(slug)
    if (!tenant) { warnOnce(`No existe la tienda demo "${slug}".`); return null }
    const cfg = tenant.config as { demo?: boolean; modules?: { loyalty?: boolean } } | null | undefined
    if (cfg?.demo !== true) { warnOnce(`La tienda "${slug}" existe pero no está marcada config.demo = true.`); return null }
    if (cfg?.modules?.loyalty !== true) { warnOnce(`La tienda demo "${slug}" no tiene el módulo de lealtad activo.`); return null }
    if (!isDemoTenant(tenant, slug)) return null
    const programs = await deps.findActivePrograms(tenant.id)
    if (programs.length !== 1 || !programs[0].rewardThreshold) { warnOnce(`La tienda demo "${slug}" debe tener exactamente un programa activo con meta de premio.`); return null }
    const systemUserId = await deps.findSystemUserId(tenant.id, `demo-system@${slug}.invalid`)
    if (!systemUserId) { warnOnce(`Falta el usuario de sistema de la tienda demo "${slug}".`); return null }
    return { tenant, program: programs[0], systemUserId }
  }

  return {
    async load(): Promise<LoadedDemo<Tenant, Program> | null> {
      if (cached && now() - cached.at < deps.ttlMs) return cached.value
      // Concurrent callers share one lookup. A database error is not cached (the next request tries again).
      inflight ??= fetchOnce().then((value) => { cached = { at: now(), value }; return value }).finally(() => { inflight = null })
      return inflight
    },
    clear() { cached = null },
  }
}
