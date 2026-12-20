'use client'
import { useRef, type KeyboardEvent } from 'react'

/**
 * The fixed text panel of the landing showcases (card types, "Lo que puedes hacer hoy"): a row of tabs and, below, the
 * heading and text of the active item. WAI-ARIA tabs: arrows move and select, Home/End jump to the ends.
 * The gallery next to it belongs to each showcase (`onSelect` tells it which item is active).
 */
export interface ShowcaseItem { key: string; title: string; heading: string; text: string; ideal?: string }

export function ShowcaseTabs({ id, label, items, active, onSelect }: {
  id: string; label: string; items: ShowcaseItem[]; active: number; onSelect: (i: number) => void
}) {
  const tabs = useRef<Array<HTMLButtonElement | null>>([])
  const choose = (i: number, focus: boolean) => { onSelect(i); if (focus) tabs.current[i]?.focus(); tabs.current[i]?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }
  const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const n = items.length
    const next = e.key === 'ArrowRight' ? (active + 1) % n : e.key === 'ArrowLeft' ? (active - 1 + n) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : null
    if (next === null) return
    e.preventDefault()
    choose(next, true)
  }
  const t = items[active]
  return (
    <div className="relative z-20 min-w-0">
      {/* On a phone the tabs scroll sideways: a fade on the right edge says there are more (six tabs no longer fit). */}
      <span aria-hidden="true" className="pointer-events-none absolute right-0 top-0 z-10 h-[44px] w-10 bg-gradient-to-l from-[#0b1020] to-transparent lg:hidden" />
      <div role="tablist" aria-label={label} className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1 pr-8 [scrollbar-width:none] lg:flex-wrap lg:overflow-visible lg:pr-1">
        {items.map((c, i) => (
          <button
            key={c.key} ref={(el) => { tabs.current[i] = el }} type="button" role="tab" id={`${id}-tab-${c.key}`}
            aria-selected={i === active} aria-controls={`${id}-panel`} tabIndex={i === active ? 0 : -1}
            onClick={() => choose(i, false)} onKeyDown={onKey}
            className={`min-h-[40px] shrink-0 rounded-full px-4 text-sm font-semibold transition-colors ${i === active ? 'bg-white text-[#0A2540]' : 'bg-white/10 text-white/80 hover:bg-white/20'}`}>
            {c.title}
          </button>
        ))}
      </div>
      <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-tab-${t.key}`} aria-live="polite" className="mt-8 min-h-[190px]" data-testid={`${id}-panel`}>
        <h3 key={t.key} className="text-3xl font-extrabold tracking-tight text-white motion-safe:animate-[fadeUp_.45s_ease-out] md:text-4xl">{t.heading}</h3>
        <p key={`${t.key}-text`} className="mt-4 text-lg leading-relaxed text-white/80 motion-safe:animate-[fadeUp_.55s_ease-out]">{t.text}</p>
        {t.ideal && <p key={`${t.key}-ideal`} className="mt-4 text-sm text-white/60 motion-safe:animate-[fadeUp_.65s_ease-out]"><span className="font-semibold text-white/90">Ideal para:</span> {t.ideal}</p>}
      </div>
    </div>
  )
}

/**
 * A phone frame. Shared by the showcases and the hero. `iphone`: rounded, Dynamic Island. `android`: less rounded,
 * punch-hole camera and gesture bar. `tall` fits the Google Wallet card (longer than Apple's).
 */
export function Phone({ children, className = '', variant = 'iphone', tall = false, screenClassName = 'bg-[#16181d]' }: {
  children: React.ReactNode; className?: string; variant?: 'iphone' | 'android'; tall?: boolean
  /** Screen background (e.g. a lock-screen wallpaper). The frame, camera and size stay the same for every phone. */
  screenClassName?: string
}) {
  const android = variant === 'android'
  return (
    <div data-device={variant} className={`w-[260px] bg-[#0b0d12] p-2.5 shadow-2xl ring-1 ring-white/10 ${android ? 'rounded-[1.9rem]' : 'rounded-[2.6rem]'} ${className}`}>
      <div className={`relative overflow-hidden ${screenClassName} px-4 pt-10 ${tall ? 'h-[530px]' : 'h-[440px]'} ${android ? 'rounded-[1.4rem]' : 'rounded-[2.1rem]'}`}>
        {android
          ? <div className="absolute left-1/2 top-3 z-10 h-3.5 w-3.5 -translate-x-1/2 rounded-full bg-black ring-2 ring-white/5" aria-hidden="true" />
          : <div className="absolute left-1/2 top-2.5 z-10 h-6 w-24 -translate-x-1/2 rounded-full bg-black" aria-hidden="true" />}
        {children}
        {android && <div className="absolute bottom-2 left-1/2 h-1 w-24 -translate-x-1/2 rounded-full bg-white/30" aria-hidden="true" />}
      </div>
    </div>
  )
}
