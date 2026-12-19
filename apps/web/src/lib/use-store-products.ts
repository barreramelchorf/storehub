'use client'
import { useQuery } from '@tanstack/react-query'
import { storeProductsOf, type StoreProducts } from '@storehub/schemas'
import { api } from '@/lib/api'

/**
 * Which products the store has (POS, Loyalty), from the same cached `tenant-config` the admin layout loads.
 * While it loads, an absent answer means POS is on (see storeProductsOf), so nothing flickers away for existing stores.
 */
export function useStoreProducts(token: string | null | undefined): StoreProducts & { loaded: boolean } {
  const { data } = useQuery({ queryKey: ['tenant-config'], queryFn: () => api('/api/public/info', { token: token! }), enabled: !!token })
  return { ...storeProductsOf(data?.config), loaded: !!data }
}
