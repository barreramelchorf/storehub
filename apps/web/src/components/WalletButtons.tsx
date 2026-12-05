'use client'
import { useEffect, useState } from 'react'
import { currentWalletPlatform } from '@/lib/wallet-platform'

interface Props {
  appleUrl: string | null
  googleUrl: string | null
  /** Max time in "Preparando…" (ms). Comes from WALLET_PENDING_MS via the server page; see lib/wallet-config.ts. */
  pendingMs?: number
}

type Wallet = 'apple' | 'google'

/** Fallback when no value is passed (same default as lib/wallet-config.ts). */
const PENDING_RESET_MS = 6000

/**
 * Shows only the wallet button that matches the visitor's device (iPhone ->
 * Apple, Android -> Google). On desktop/unknown devices both are shown.
 * Only rendered after user interaction / client fetch, never during SSR.
 *
 * Building the pass takes a few seconds on the server, so a tap shows
 * "Preparando tu tarjeta…" right away and ignores further taps (customers
 * thought the button did nothing and tapped again). It resets when the visitor
 * comes back to the page (Wallet sheet closed) or after `pendingMs`.
 */
export function WalletButtons({ appleUrl, googleUrl, pendingMs = PENDING_RESET_MS }: Props) {
  const [platform] = useState(currentWalletPlatform)
  const [pending, setPending] = useState<Wallet | null>(null)
  const showApple = !!appleUrl && platform !== 'google'
  const showGoogle = !!googleUrl && platform !== 'apple'

  useEffect(() => {
    if (!pending) return
    const reset = () => setPending(null)
    const timer = setTimeout(reset, pendingMs)
    // Back from the Wallet sheet / Google page: the browser shows this page again.
    const onVisible = () => { if (document.visibilityState === 'visible') setTimeout(reset, 1500) }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('pageshow', reset)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('pageshow', reset)
    }
  }, [pending, pendingMs])

  const onTap = (wallet: Wallet) => (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (pending) { e.preventDefault(); return } // already on its way: ignore double taps
    setPending(wallet) // keep the default navigation (download / redirect)
  }

  const base = 'flex items-center justify-center gap-2 w-full rounded-xl py-3 font-medium transition-opacity'
  const label = (wallet: Wallet, text: string) => pending === wallet
    ? <><Spinner /> Preparando tu tarjeta…</>
    : text

  return (
    <div className="space-y-3">
      {showApple && (
        <a
          href={appleUrl!}
          onClick={onTap('apple')}
          aria-busy={pending === 'apple'}
          className={`${base} bg-black text-white ${pending ? 'opacity-70 cursor-wait' : 'hover:opacity-90'}`}
        >
          {label('apple', 'Agregar a Apple Wallet')}
        </a>
      )}
      {showGoogle && (
        <a
          href={googleUrl!}
          onClick={onTap('google')}
          aria-busy={pending === 'google'}
          className={`${base} bg-[#4285F4] text-white ${pending ? 'opacity-70 cursor-wait' : 'hover:opacity-90'}`}
        >
          {label('google', 'Agregar a Google Wallet')}
        </a>
      )}
      {pending && (
        <p className="text-xs text-gray-500 text-center" role="status">
          Puede tardar unos segundos. No cierres esta página.
        </p>
      )}
      {!showApple && !showGoogle && (
        <p className="text-sm text-gray-500">
          Tu tarjeta fue creada, pero la opción de Wallet para tu dispositivo aún no está
          disponible — contacta al negocio.
        </p>
      )}
    </div>
  )
}

function Spinner() {
  return (
    <span
      aria-hidden="true"
      className="inline-block h-4 w-4 rounded-full border-2 border-white/40 border-t-white animate-spin"
    />
  )
}
