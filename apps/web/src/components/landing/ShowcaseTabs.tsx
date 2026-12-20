'use client'
import { useCallback, useEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent } from 'react'

/**
 * The fixed text panel of the landing showcases (card types, "Lo que puedes hacer hoy"): a row of tabs and, below, the
 * heading and text of the active item. WAI-ARIA tabs: arrows move and select, Home/End jump to the ends.
 * The gallery next to it belongs to each showcase (`onSelect` tells it which item is active).
 *
 * Autoplay (`useShowcaseAutoplay`): the active tab fills like a progress bar and, when full, the next tab opens.
 */
export interface ShowcaseItem { key: string; title: string; heading: string; text: string; ideal?: string }

/** What the tabs need to show and drive the automatic advance. */
export interface TabsAutoplay {
  /** Autoplay is still allowed (not stopped by the visitor, motion not reduced): the fill is drawn. */
  on: boolean
  /** The fill is frozen (out of view, pointer or focus inside, a touch on it). */
  paused: boolean
  durationMs: number
  onEnd: () => void
}

/** Reading time of an item: its text decides how long it stays (6 s minimum, 9 s maximum). */
export const itemDurationMs = (t: ShowcaseItem) => Math.min(9000, Math.max(6000, 2500 + 20 * (t.heading.length + t.text.length + (t.ideal?.length ?? 0))))

/**
 * Moves a showcase to its next item by itself. It only runs while the showcase is in view and nobody is using it:
 * paused by the mouse over it, by keyboard focus inside it and by a touch on it (a touch is released by touching outside
 * or by leaving the view). Once the visitor picks an item (click, tap, key, swipe) it stops for good (until reload).
 * With `prefers-reduced-motion: reduce` it never starts. `select` is the showcase's own selector (it moves its gallery).
 */
export function useShowcaseAutoplay(items: ShowcaseItem[], active: number, select: (i: number) => void) {
  const root = useRef<HTMLDivElement>(null)
  const [inView, setInView] = useState(false)
  const [hover, setHover] = useState(false)
  const [focus, setFocus] = useState(false)
  const [touch, setTouch] = useState(false)
  const [stopped, setStopped] = useState(false)
  const [reduce, setReduce] = useState(true) // until the media query is read there is no autoplay (also on the server)

  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const read = () => setReduce(mq.matches)
    read()
    mq.addEventListener('change', read)
    return () => mq.removeEventListener('change', read)
  }, [])

  // "In view" = some part of the showcase is in the middle 60% of the screen (it is taller than the screen on a phone).
  useEffect(() => {
    const el = root.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(([e]) => { setInView(e.isIntersecting); if (!e.isIntersecting) setTouch(false) }, { rootMargin: '-20% 0px -20% 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [])

  // A touch pauses; touching anywhere else lets it go on.
  useEffect(() => {
    if (!touch) return
    const away = (e: globalThis.PointerEvent) => { if (!root.current?.contains(e.target as Node)) setTouch(false) }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [touch])

  const stop = useCallback(() => setStopped(true), [])
  const userSelect = useCallback((i: number) => { setStopped(true); select(i) }, [select])
  const n = items.length
  const rootProps = {
    ref: root,
    onPointerEnter: (e: PointerEvent) => { if (e.pointerType !== 'touch') setHover(true) },
    onPointerLeave: (e: PointerEvent) => { if (e.pointerType !== 'touch') setHover(false) },
    onPointerDown: (e: PointerEvent) => { if (e.pointerType === 'touch') setTouch(true) },
    onFocus: () => setFocus(true),
    onBlur: (e: FocusEvent<HTMLDivElement>) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocus(false) },
  }
  const autoplay: TabsAutoplay = { on: !stopped && !reduce, paused: !inView || hover || focus || touch, durationMs: itemDurationMs(items[active]), onEnd: () => select((active + 1) % n) }
  return { rootProps, autoplay, userSelect, stop }
}

export function ShowcaseTabs({ id, label, items, active, onSelect, autoplay }: {
  id: string; label: string; items: ShowcaseItem[]; active: number; onSelect: (i: number) => void; autoplay?: TabsAutoplay
}) {
  const tabs = useRef<Array<HTMLButtonElement | null>>([])
  const list = useRef<HTMLDivElement>(null)
  const choose = (i: number, focus: boolean) => { onSelect(i); if (focus) tabs.current[i]?.focus({ preventScroll: true }) }
  const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const n = items.length
    const next = e.key === 'ArrowRight' ? (active + 1) % n : e.key === 'ArrowLeft' ? (active - 1 + n) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : null
    if (next === null) return
    e.preventDefault()
    choose(next, true)
  }
  // On a phone the strip scrolls sideways: bring the active tab to the middle of the strip. Only the strip moves, never the page.
  useEffect(() => {
    const l = list.current, b = tabs.current[active]
    if (!l || !b || l.scrollWidth <= l.clientWidth) return
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    l.scrollTo({ left: b.offsetLeft - (l.clientWidth - b.offsetWidth) / 2, behavior: reduce ? 'auto' : 'smooth' })
  }, [active])
  const t = items[active]
  return (
    <div className="relative z-20 min-w-0">
      {/* On a phone the tabs scroll sideways: a fade on the right edge says there are more (six tabs no longer fit). */}
      <span aria-hidden="true" className="pointer-events-none absolute right-0 top-0 z-10 h-[44px] w-10 bg-gradient-to-l from-[#0b1020] to-transparent lg:hidden" />
      <div ref={list} role="tablist" aria-label={label} className="relative -mx-1 flex gap-2 overflow-x-auto px-1 pb-1 pr-8 [scrollbar-width:none] lg:flex-wrap lg:overflow-visible lg:pr-1">
        {items.map((c, i) => (
          <button
            key={c.key} ref={(el) => { tabs.current[i] = el }} type="button" role="tab" id={`${id}-tab-${c.key}`}
            aria-selected={i === active} aria-controls={`${id}-panel`} tabIndex={i === active ? 0 : -1}
            onClick={() => choose(i, false)} onKeyDown={onKey}
            className={`relative isolate min-h-[40px] shrink-0 overflow-hidden rounded-full px-4 text-sm font-semibold transition-colors ${i === active ? 'bg-white text-[#0A2540]' : 'bg-white/10 text-white/80 hover:bg-white/20'}`}>
            {/* The fill: grows left to right under the title; when it is full the next tab opens (its end is the clock).
                A new key per tab restarts it; paused it stays where it is. */}
            {i === active && autoplay?.on && (
              <span
                key={`fill-${c.key}`} data-testid="tab-progress" aria-hidden="true" onAnimationEnd={autoplay.onEnd}
                style={{ animation: `tabFill ${autoplay.durationMs}ms linear forwards`, animationPlayState: autoplay.paused ? 'paused' : 'running' }}
                className="absolute inset-0 -z-10 origin-left bg-[#c9c5ff]" />
            )}
            {c.title}
          </button>
        ))}
      </div>
      {/* The automatic change is not announced (it would read out again and again); what the visitor picks is. */}
      <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-tab-${t.key}`} aria-live={autoplay?.on ? 'off' : 'polite'} className="mt-8 min-h-[190px]" data-testid={`${id}-panel`}>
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
