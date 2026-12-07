import type { Metadata } from 'next'
import { api } from '@/lib/api'
import { storeIcons } from '@/lib/store-icons'

export const dynamic = 'force-dynamic'

/**
 * Favicon and apple-touch-icon of every page of a store (public store, loyalty sign-up, admin panel):
 * the store logo. Pages keep their own title; a store without logo, or an API error, adds nothing.
 */
export async function generateMetadata({ params }: { params: { slug: string } }): Promise<Metadata> {
  try {
    const info = await api('/api/public/info', { headers: { 'x-tenant-slug': params.slug } })
    const icons = storeIcons(info?.config?.branding?.logoUrl)
    return icons ? { icons } : {}
  } catch {
    return {}
  }
}

export default function TenantLayout({ children }: { children: React.ReactNode }) {
  return children
}
