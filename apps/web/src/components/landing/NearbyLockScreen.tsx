import { PassPreview, type PassPreviewProps } from '@/app/t/[slug]/admin/loyalty/PassPreview'
import { Phone } from './ShowcaseTabs'

/**
 * An iPhone with the lock screen and the quiet Wallet suggestion of "Cerca de tu local". Static markup (no state), drawn with
 * the shared Phone frame and the same PassPreview as the rest of the page. `text` is computed by the caller with the shared
 * `defaultNearbyText` (packages/schemas), so the landing always says what the system really says.
 */
export function NearbyLockScreen({ text, sample }: { text: string; sample: PassPreviewProps }) {
  return (
    <Phone className="!w-[280px]">
      {/* Wallpaper: the Phone screen is dark; this layer paints over it, edge to edge. */}
      <div aria-hidden="true" className="absolute inset-0 bg-gradient-to-b from-[#3b2a6b] via-[#7a3b5e] to-[#c2561f]" />
      <div className="relative -mx-4 -mt-6 px-4 text-center text-white">
        <p className="text-[13px] font-medium text-white/80">Martes 9 de diciembre</p>
        <p className="text-[64px] font-semibold leading-none tracking-tight">9:41</p>
      </div>
      <div className="relative -mx-1 mt-5 rounded-2xl bg-white/20 p-2.5 shadow-lg ring-1 ring-white/20 backdrop-blur-md" data-testid="nearby-suggestion">
        <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-white/80">
          <span aria-hidden="true" className="inline-block h-3.5 w-3.5 rounded-[4px] bg-gradient-to-br from-white/90 to-white/50" />Wallet
        </p>
        <p className="mt-1 text-[13px] font-semibold leading-snug text-white" data-testid="nearby-text">{text}</p>
        <div className="mt-2 h-[150px] overflow-hidden rounded-xl">
          <div className="origin-top scale-[0.78]"><PassPreview {...sample} bare platform="apple" /></div>
        </div>
      </div>
      <div aria-hidden="true" className="absolute bottom-2 left-1/2 h-1 w-24 -translate-x-1/2 rounded-full bg-white/70" />
    </Phone>
  )
}
