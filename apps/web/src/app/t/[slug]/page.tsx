import { api } from '@/lib/api'
import { hexColorOr, safeHref } from '@storehub/schemas/safe-values'
import { StoreClient } from '@/components/StoreClient'
import type { Metadata } from 'next'
import { storeIcons } from '@/lib/store-icons'
import { assetUrl } from '@/lib/assets'
import { redirect } from 'next/navigation'
import { storeProductsOf } from '@storehub/schemas'

export const dynamic = 'force-dynamic'

export async function generateMetadata({ params }: { params: { slug: string } }): Promise<Metadata> {
  const opts = { headers: { 'x-tenant-slug': params.slug } }
  const info = await api('/api/public/info', opts)
  return {
    title: info.config?.meta?.title || info.name || 'Tienda',
    description: info.config?.meta?.description || undefined,
    icons: storeIcons(info.config?.branding?.logoUrl),
  }
}

export default async function TenantStorePage({ params }: { params: { slug: string } }) {
  const opts = { headers: { 'x-tenant-slug': params.slug } }

  // A Loyalty-only store has no catalog: its public page is the loyalty sign-up.
  const info0 = await api('/api/public/info', opts)
  if (!storeProductsOf(info0.config).pos) redirect(`/t/${params.slug}/loyalty`)

  const [{ items: products }, categories, info] = await Promise.all([
    api('/api/public/products', opts),
    api('/api/public/categories', opts),
    api('/api/public/info', opts),
  ])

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
}
