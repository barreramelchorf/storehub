'use client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useParams } from 'next/navigation'
import { useRef } from 'react'

export function Providers({ children }: { children: React.ReactNode }) {
  const params = useParams()
  const tenantKey = typeof params.slug === 'string' ? params.slug : 'platform'
  const queryClients = useRef(new Map<string, QueryClient>())

  let queryClient = queryClients.current.get(tenantKey)
  if (!queryClient) {
    queryClient = new QueryClient()
    queryClients.current.set(tenantKey, queryClient)
  }

  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}
