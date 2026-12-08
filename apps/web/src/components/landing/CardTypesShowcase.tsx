'use client'
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { PassPreview, type PassPreviewProps } from '@/app/t/[slug]/admin/loyalty/PassPreview'

/**
 * "Una tarjeta para cada promoción": the five card types (Lealtad only) as a fixed text panel with tabs next to a
 * horizontal gallery of phones (an accordion: the active phone opens, the others stay narrow and tilted). On a phone the
 * tabs go on top and the gallery is swiped (scroll-snap); swiping changes the tab.
 *
 * Every card is PassPreview, the panel's preview of the real pass (same component and rules), with example values.
 * No automatic rotation: the visitor drives it (tabs, arrow keys, a tap on a phone, or a swipe).
 */

/** `title`: the tab; `heading`: the panel title. */
export interface CardType { key: string; title: string; heading: string; text: string; ideal: string; card: Partial<PassPreviewProps> }

export const CARD_TYPES: CardType[] = [
  {
    key: 'stamps', title: 'Sellos', heading: 'Tarjeta de sellos',
    text: 'Cada visita suma un sello. Al completar la tarjeta, tu cliente gana su premio y vuelve a empezar.',
    ideal: 'Cafeterías, panaderías y estéticas: "Junta 10 sellos y el siguiente es gratis".',
    card: { programName: 'Tarjeta de sellos', samplePoints: 3 },
  },
  {
    key: 'coupon', title: 'Cupón', heading: 'Cupón',
    text: 'Una promoción de uno o varios usos, con fecha de vencimiento y un tope de cupones si lo quieres.',
    ideal: 'Atraer clientes nuevos o mover un día flojo: "2x1 en cafés esta semana".',
    card: { programName: 'Cupón', cardType: 'coupon', couponDescription: '2x1 en cafés', couponUses: 1 },
  },
  {
    key: 'cashback', title: 'Cashback', heading: 'Cashback',
    text: 'Un porcentaje de cada compra regresa como saldo para su siguiente visita. Capturas el monto al escanear su tarjeta.',
    ideal: 'Clientes frecuentes que compran seguido: "5 % de regreso en cada compra".',
    card: { programName: 'Cashback', cardType: 'cashback', sampleBalanceCents: 4500, cashbackPercentBp: 500 },
  },
  {
    key: 'gift', title: 'Regalo', heading: 'Tarjeta de regalo',
    text: 'Saldo que tus clientes compran para regalar. Se usa en tu negocio, en una o varias visitas, hasta agotarlo.',
    ideal: 'Cumpleaños, Navidad, Día de las Madres y regalos de empresa.',
    card: { programName: 'Tarjeta de regalo', cardType: 'gift', sampleBalanceCents: 50000 },
  },
  {
    key: 'discount', title: 'Descuento', heading: 'Tarjeta de descuento',
    text: 'Un descuento permanente para quien la lleva. Puede ser para cualquiera que se registre o solo para quien tú se la entregues.',
    ideal: 'Empleados, socios, vecinos o clientes VIP: "10 % en todas tus bebidas".',
    card: { programName: 'Descuento', cardType: 'discount', discountPercentBp: 1000, discountConditions: 'En bebidas' },
  },
]

/** A rounded phone with the card on the Wallet screen. */
function Phone({ children }: { children: React.ReactNode }) {
  return (
    <div className="w-[260px] rounded-[2.6rem] bg-[#0b0d12] p-2.5 shadow-2xl ring-1 ring-white/10">
      <div className="relative h-[440px] overflow-hidden rounded-[2.1rem] bg-[#16181d] px-4 pt-10">
        <div className="absolute left-1/2 top-2.5 h-6 w-24 -translate-x-1/2 rounded-full bg-black" aria-hidden="true" />
        <p className="mb-3 text-[13px] font-semibold text-white/80">Wallet</p>
        {children}
      </div>
    </div>
  )
}

export function CardTypesShowcase({ sample }: { sample: PassPreviewProps }) {
  const [active, setActive] = useState(0)
  const track = useRef<HTMLDivElement>(null)
  const tabs = useRef<Array<HTMLButtonElement | null>>([])
  // While a tab tap scrolls the phone gallery, the scroll observer must not switch the tab back mid-way.
  const scrollingTo = useRef<number | null>(null)

  // Phone layout: the item closest to the center of the swipe track is the active one.
  useEffect(() => {
    const el = track.current
    if (!el) return
    const onScroll = () => {
      if (getComputedStyle(el).overflowX !== 'auto') return // desktop accordion: not a swipe track
      const mid = el.scrollLeft + el.clientWidth / 2
      let best = 0, dist = Infinity
      ;[...el.children].forEach((c, i) => { const h = c as HTMLElement; const d = Math.abs(h.offsetLeft + h.offsetWidth / 2 - mid); if (d < dist) { dist = d; best = i } })
      if (scrollingTo.current !== null) { if (best === scrollingTo.current) scrollingTo.current = null; return }
      setActive(best)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [])

  const select = useCallback((i: number, focusTab = false) => {
    setActive(i)
    if (focusTab) tabs.current[i]?.focus()
    const el = track.current
    if (el && getComputedStyle(el).overflowX === 'auto') {
      const item = el.children[i] as HTMLElement | undefined
      if (item) {
        scrollingTo.current = i
        const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
        el.scrollTo({ left: item.offsetLeft - (el.clientWidth - item.offsetWidth) / 2, behavior: reduce ? 'auto' : 'smooth' })
      }
    }
  }, [])

  // WAI-ARIA tabs: arrows move between tabs (and select), Home/End jump to the ends.
  const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const n = CARD_TYPES.length
    const next = e.key === 'ArrowRight' ? (active + 1) % n : e.key === 'ArrowLeft' ? (active - 1 + n) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : null
    if (next === null) return
    e.preventDefault()
    select(next, true)
  }

  const t = CARD_TYPES[active]
  return (
    <div className="grid items-center gap-10 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      {/* Fixed text panel with the tabs (above the fan of phones, which may reach under it) */}
      <div className="relative z-20 min-w-0">
        <div role="tablist" aria-label="Tipos de tarjeta" className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1 [scrollbar-width:none] lg:flex-wrap lg:overflow-visible">
          {CARD_TYPES.map((c, i) => (
            <button
              key={c.key} ref={(el) => { tabs.current[i] = el }} type="button" role="tab" id={`tipo-tab-${c.key}`}
              aria-selected={i === active} aria-controls="tipo-panel" tabIndex={i === active ? 0 : -1}
              onClick={() => select(i)} onKeyDown={onKey}
              className={`min-h-[40px] shrink-0 rounded-full px-4 text-sm font-semibold transition-colors ${i === active ? 'bg-white text-[#0A2540]' : 'bg-white/10 text-white/80 hover:bg-white/20'}`}>
              {c.title}
            </button>
          ))}
        </div>
        <div id="tipo-panel" role="tabpanel" aria-labelledby={`tipo-tab-${t.key}`} aria-live="polite" className="mt-8 min-h-[190px]" data-testid="card-type-panel">
          <h3 key={t.key} className="text-3xl font-extrabold tracking-tight text-white motion-safe:animate-[fadeUp_.45s_ease-out] md:text-4xl">{t.heading}</h3>
          <p key={`${t.key}-text`} className="mt-4 text-lg leading-relaxed text-white/80 motion-safe:animate-[fadeUp_.55s_ease-out]">{t.text}</p>
          <p key={`${t.key}-ideal`} className="mt-4 text-sm text-white/60 motion-safe:animate-[fadeUp_.65s_ease-out]"><span className="font-semibold text-white/90">Ideal para:</span> {t.ideal}</p>
        </div>
      </div>

      {/* Gallery. Phone: a swipe track (scroll-snap). Desktop: a fan in perspective, the active phone in front and the
          others behind it, turned and smaller (positions come from the distance to the active one). */}
      <div
        ref={track}
        className="-mx-5 flex snap-x snap-mandatory gap-4 overflow-x-auto px-[calc(50%-130px)] pb-4 [scrollbar-width:none] lg:relative lg:mx-0 lg:block lg:h-[500px] lg:snap-none lg:overflow-visible lg:px-0 lg:pb-0 lg:[perspective:1600px]"
        aria-label="Tarjetas de ejemplo">
        {CARD_TYPES.map((c, i) => {
          const d = i - active
          const on = d === 0
          return (
            <div
              key={c.key} onClick={() => select(i)} data-active={on} aria-hidden={!on}
              style={{ ['--x' as string]: `${d * 92}px`, ['--r' as string]: `${d * -24}deg`, ['--s' as string]: String(1 - Math.min(Math.abs(d), 3) * 0.1), zIndex: 10 - Math.abs(d) }}
              className={`relative shrink-0 snap-center cursor-pointer transition-[transform,opacity] duration-500 ease-out motion-reduce:transition-none
                lg:absolute lg:left-1/2 lg:top-0 lg:-ml-[130px] lg:[transform:translateX(var(--x))_rotateY(var(--r))_scale(var(--s))]
                ${on ? '' : 'scale-[.94] opacity-60 hover:opacity-90'} ${Math.abs(d) > 2 ? 'lg:opacity-0 lg:pointer-events-none' : ''}`}>
              <Phone>
                <PassPreview {...sample} {...c.card} bare platform="apple" />
              </Phone>
            </div>
          )
        })}
      </div>
    </div>
  )
}
