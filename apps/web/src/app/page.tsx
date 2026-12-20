import { headers } from 'next/headers'
import { hexColorOr, safeHref } from '@storehub/schemas/safe-values'
import { api } from '@/lib/api'
import { StoreClient } from '@/components/StoreClient'
import type { Metadata } from 'next'
import { storeIcons } from '@/lib/store-icons'
import { assetUrl } from '@/lib/assets'
import { LandingPage } from '@/components/landing/LandingPage'
import { walletPendingMs } from '@/lib/wallet-config'
import type { DemoConfig } from '@/lib/landing-demo'
import { landingMetadata } from '@/lib/landing-metadata'
import { CUSTOM_DOMAIN_UNAVAILABLE_TEXT, customDomainFailure } from '@/lib/custom-domain-fallback'
import { notFound, redirect } from 'next/navigation'
import { storeProductsOf } from '@storehub/schemas'

export const dynamic = 'force-dynamic'

export async function generateMetadata(): Promise<Metadata> {
  const headersList = headers()
  const host = headersList.get('host')?.split(':')[0] ?? 'localhost'
  const isPlatform = host.includes('storehub') || host === 'localhost'
  if (isPlatform) return landingMetadata(headersList.get('host') ?? host)

  try {
    const opts = { host: headersList.get('host') ?? '' }
    const info = await api('/api/public/info', opts)
    return {
      title: info.config?.meta?.title || info.name || 'Tienda',
      description: info.config?.meta?.description || undefined,
      icons: storeIcons(info.config?.branding?.logoUrl),
    }
  } catch {
    return { title: 'Tienda' }
  }
}

export default async function RootPage() {
  const headersList = headers()
  const host = headersList.get('host')?.split(':')[0] ?? 'localhost'

  // If it's a custom domain (not the platform domain), show the tenant store
  const isPlatform = host.includes('storehub') || host === 'localhost'

  if (!isPlatform) {
    // Custom domain — resolve tenant and show store
    try {
      const opts = { host: headersList.get('host') ?? '' }
      const [{ items: products }, categories, info] = await Promise.all([
        api('/api/public/products', opts),
        api('/api/public/categories', opts),
        api('/api/public/info', opts),
      ])

      // A Loyalty-only store has no catalog: its public page is the loyalty sign-up.
      if (!storeProductsOf(info.config).pos && info.slug) redirect(`/t/${info.slug}/loyalty`)
      const primaryColor = hexColorOr(info.config?.branding?.primaryColor, '#635BFF')
      const secondaryColor = hexColorOr(info.config?.branding?.secondaryColor, '#0A2540')

      return (
        <main className="min-h-screen bg-white" style={{ '--color-primary': primaryColor, '--color-secondary': secondaryColor, '--color-text-dark': secondaryColor } as React.CSSProperties}>
          <header className="border-b border-[var(--color-border)] px-6 py-8 md:px-12 md:py-12">
            <div className="max-w-6xl mx-auto">
              {info.config?.branding?.logoUrl && <img src={assetUrl(info.config.branding.logoUrl)} alt={info.name} data-testid="store-logo" className="h-16 md:h-20 max-w-[70%] object-contain mb-4" />}
              <h1 className="text-3xl md:text-4xl font-bold text-[var(--color-text-dark)]">{info.name}</h1>
              {info.config?.meta?.description && <p className="text-[var(--color-text)] mt-2 text-lg">{info.config.meta.description}</p>}
            </div>
          </header>
          <div className="max-w-6xl mx-auto px-6 md:px-12 py-8">
            <StoreClient products={products} categories={categories} info={info} />
          </div>
          <footer className="border-t border-[var(--color-border)] mt-12 py-8 px-6 md:px-12">
            <div className="max-w-6xl mx-auto grid grid-cols-1 md:grid-cols-3 gap-6 text-sm text-[var(--color-text)]">
              <div>
                <h3 className="font-semibold text-[var(--color-text-dark)] mb-2">{info.name}</h3>
                {info.config?.contact?.address && <p>{info.config.contact.address}</p>}
                {info.config?.contact?.hours && <p className="mt-1">{info.config.contact.hours}</p>}
              </div>
              <div>
                <h3 className="font-semibold text-[var(--color-text-dark)] mb-2">Contacto</h3>
                {info.config?.contact?.phone && <p>{info.config.contact.phone}</p>}
                {info.config?.contact?.whatsapp && <p>WhatsApp: {info.config.contact.whatsapp}</p>}
              </div>
              <div>
                <h3 className="font-semibold text-[var(--color-text-dark)] mb-2">Redes</h3>
                {info.config?.social?.instagram && <a href={`https://instagram.com/${encodeURIComponent(String(info.config.social.instagram).replace(/^@/, ''))}`} className="text-[var(--color-primary)] hover:underline block">Instagram</a>}
                {safeHref(info.config?.social?.facebook) && <a href={safeHref(info.config.social.facebook)} className="text-[var(--color-primary)] hover:underline block">Facebook</a>}
              </div>
            </div>
          </footer>
        </main>
      )
    } catch (err) {
      if (String((err as { digest?: unknown })?.digest ?? '').startsWith('NEXT_REDIRECT')) throw err // redirect() above
      // Never the StoreHub landing under a custom domain: 404 for a store that does not exist, a neutral message otherwise.
      if (customDomainFailure(err) === 'not-found') notFound()
      return (
        <main className="min-h-screen bg-white flex items-center justify-center p-8">
          <p className="text-center text-gray-600" role="alert">{CUSTOM_DOMAIN_UNAVAILABLE_TEXT}</p>
        </main>
      )
    }
  }

  // Platform landing (.kiro/specs/landing.md). The WhatsApp number comes from the stack config (LANDING_WHATSAPP), read at
  // request time; without it the page shows no WhatsApp button.
  // The demo store's look, so the sample cards are drawn like the real ones. Never blocks the page: on error or after 1.5 s the
  // cards use PassPreview's neutral defaults.
  const demoConfig = await api<DemoConfig>('/api/public/demo/config', { signal: AbortSignal.timeout(1500) } as any).catch(() => null)
  return <LandingPage whatsapp={process.env.LANDING_WHATSAPP} walletPendingMs={walletPendingMs()} demoConfig={demoConfig?.available ? demoConfig : null} />
}
