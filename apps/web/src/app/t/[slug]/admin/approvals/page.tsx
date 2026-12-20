'use client'
import { useEffect } from 'react'
import { useRouter, useParams } from 'next/navigation'

// "Aprobaciones" is now the first group of "Notificaciones". Old links and bookmarks keep working.
export default function ApprovalsRedirect() {
  const router = useRouter()
  const { slug } = useParams() as { slug: string }
  useEffect(() => {
    const custom = !window.location.pathname.startsWith('/t/')
    router.replace(`${custom ? '/admin' : `/t/${slug}/admin`}/notifications`)
  }, [router, slug])
  return null
}
