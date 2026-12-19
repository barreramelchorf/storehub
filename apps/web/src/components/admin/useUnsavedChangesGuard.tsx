'use client'
import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ConfirmDialog } from '@/components/ConfirmDialog'

/**
 * Warns before leaving a page with unsaved changes (Configuración). Covers:
 *  - closing or reloading the tab (the browser's own prompt: browsers do not allow a custom text there);
 *  - tapping a link inside the app (sidebar, menu): asks with the app's own ConfirmDialog.
 * It does NOT cover the browser's back button: the app router offers no reliable hook for it. Say so before relying on it.
 *
 * Returns the dialog to render: `{guard}`.
 */
export function useUnsavedChangesGuard(dirty: boolean) {
  const router = useRouter()
  const [pending, setPending] = useState<string | null>(null)
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty

  useEffect(() => {
    if (!dirty) return
    const beforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    // Capture phase: runs before Next's <Link> handler, so we can stop the navigation and ask first.
    const onClick = (e: MouseEvent) => {
      if (!dirtyRef.current || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null
      if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return
      const url = new URL(a.href, window.location.href)
      if (url.origin !== window.location.origin) return
      if (url.pathname === window.location.pathname && url.search === window.location.search) return
      e.preventDefault(); e.stopPropagation()
      setPending(url.pathname + url.search + url.hash)
    }
    window.addEventListener('beforeunload', beforeUnload)
    document.addEventListener('click', onClick, true)
    return () => { window.removeEventListener('beforeunload', beforeUnload); document.removeEventListener('click', onClick, true) }
  }, [dirty])

  const guard = (
    <ConfirmDialog open={pending !== null} title="Hay cambios sin guardar"
      message="Si sales ahora, se pierden los cambios que hiciste en esta pantalla."
      confirmLabel="Salir sin guardar" cancelLabel="Seguir editando" danger
      onCancel={() => setPending(null)}
      onConfirm={() => { const to = pending; setPending(null); dirtyRef.current = false; if (to) router.push(to) }} />
  )
  return guard
}
