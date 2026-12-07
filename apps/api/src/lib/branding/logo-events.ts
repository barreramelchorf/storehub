/**
 * What must happen when the STORE logo changes: every program that inherits it (no logo of its own)
 * shows a different logo on its cards. Same two actions the program form already triggers when a
 * program's look changes (loyalty-admin.ts passLookChanged): sync the Google class and queue the
 * re-issue of the installed cards (worker job programRefresh). Program logos are handled there.
 */
import { db } from '@storehub/db'
import { syncGoogleClassSafely } from '../loyalty/google-pass.js'
import { pushDispatcher } from '../loyalty/push-dispatcher.js'
import { pruneUnusedLogos } from './logo-store.js'

type Log = { info: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void }

/** Programs of the store that show the store logo (no logo of their own). 0 when loyalty is off. */
export async function countProgramsUsingStoreLogo(tenantId: string, config: unknown): Promise<number> {
  if ((config as any)?.modules?.loyalty !== true) return 0
  const programs = await db.query.loyaltyPrograms.findMany({
    where: (p, { eq }) => eq(p.tenantId, tenantId),
    columns: { branding: true },
  })
  return programs.filter((p) => !((p.branding as any)?.logoUrl ?? '').toString().trim()).length
}

export async function onStoreLogoChanged(tenantId: string, config: unknown, log: Log): Promise<void> {
  try {
    if ((config as any)?.modules?.loyalty === true) {
      const programs = await db.query.loyaltyPrograms.findMany({
        where: (p, { eq }) => eq(p.tenantId, tenantId),
        columns: { id: true, branding: true },
      })
      for (const p of programs) {
        if (((p.branding as any)?.logoUrl ?? '').toString().trim()) continue // has its own logo: nothing changes
        void syncGoogleClassSafely(p.id, log)
        pushDispatcher.refreshProgram(p.id).catch((err) => log.error({ err, programId: p.id }, 'no se pudo encolar el reenvío de tarjetas'))
      }
    }
  } catch (err) {
    log.error({ err, tenantId }, 'logo: no se pudo avisar a los programas del cambio de logo')
  }
  pruneLogosSafely(tenantId, log)
}

/** Remove logo files nothing uses any more (older than the grace period). Never throws. */
export function pruneLogosSafely(tenantId: string, log: Log): void {
  pruneUnusedLogos(tenantId)
    .then((n) => { if (n > 0) log.info({ tenantId, removed: n }, 'logo: archivos de logos sin uso eliminados') })
    .catch((err) => log.error({ err, tenantId }, 'logo: no se pudo limpiar logos sin uso'))
}
