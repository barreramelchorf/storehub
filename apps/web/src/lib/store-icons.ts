import type { Metadata } from 'next'
import { logoIconUrl, parseManagedLogoUrl } from '@storehub/schemas'
import { assetUrl } from '@/lib/assets'

/**
 * Favicon and apple-touch-icon from the store logo, or undefined when the store has none (then the
 * browser keeps its default). Logos uploaded from the panel have ready-made 32 px and 180 px files;
 * legacy logo URLs are used as they are.
 */
export function storeIcons(logoUrl: string | null | undefined): Metadata['icons'] | undefined {
  const icon = logoIconUrl(logoUrl, 32)
  const apple = logoIconUrl(logoUrl, 180)
  if (!icon || !apple) return undefined
  const managed = !!parseManagedLogoUrl(logoUrl)
  return {
    icon: [{ url: assetUrl(icon), ...(managed ? { sizes: '32x32', type: 'image/png' } : {}) }],
    apple: [{ url: assetUrl(apple), ...(managed ? { sizes: '180x180', type: 'image/png' } : {}) }],
  }
}
