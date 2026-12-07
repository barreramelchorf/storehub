/**
 * What the root page does when it cannot load the store of a CUSTOM domain (e.g. xalli.top): the StoreHub landing is only for
 * the platform host, never a fallback under someone else's domain. A store that does not exist answers 404; any other failure
 * (API down for a moment) shows a neutral message, with no StoreHub brand, no demo and no WhatsApp.
 */
export function customDomainFailure(err: unknown): 'not-found' | 'unavailable' {
  const status = (err as { status?: number } | null)?.status
  return status === 404 ? 'not-found' : 'unavailable'
}

export const CUSTOM_DOMAIN_UNAVAILABLE_TEXT = 'No pudimos cargar la tienda en este momento. Intenta de nuevo en unos minutos.'
