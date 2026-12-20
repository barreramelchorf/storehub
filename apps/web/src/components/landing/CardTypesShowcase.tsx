'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { PassPreview, type PassPreviewProps } from '@/app/t/[slug]/admin/loyalty/PassPreview'
import { Phone, ShowcaseTabs, useShowcaseAutoplay, type ShowcaseItem } from './ShowcaseTabs'

/**
 * "Una tarjeta para cada promoción": the five card types (Lealtad only) as a fixed text panel with tabs next to a
 * horizontal gallery of phones (an accordion: the active phone opens, the others stay narrow and tilted). On a phone the
 * tabs go on top and the gallery is swiped (scroll-snap); swiping changes the tab.
 *
 * Every card is PassPreview, the panel's preview of the real pass (same component and rules), with example values.
 * It moves on by itself while in view (useShowcaseAutoplay) until the visitor drives it (tabs, arrow keys, a tap on a phone, or a swipe).
 */

export interface CardType extends ShowcaseItem { card: Partial<PassPreviewProps> }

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

export function CardTypesShowcase({ sample }: { sample: PassPreviewProps }) {
  const [active, setActive] = useState(0)
  const track = useRef<HTMLDivElement>(null)
  // While a tab tap scrolls the phone gallery, the scroll observer must not switch the tab back mid-way.
  const scrollingTo = useRef<number | null>(null)
  const activeRef = useRef(0)
  const stopRef = useRef<() => void>(() => {})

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
      if (best !== activeRef.current) stopRef.current() // a swipe by the visitor (ours are guarded above): autoplay is over
      setActive(best)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [])

  const select = useCallback((i: number) => {
    activeRef.current = i
    setActive(i)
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

  const { rootProps, autoplay, userSelect, stop } = useShowcaseAutoplay(CARD_TYPES, active, select)
  stopRef.current = stop
  activeRef.current = active
  return (
    <div {...rootProps} className="grid grid-cols-1 items-center gap-10 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <ShowcaseTabs id="tipo" label="Tipos de tarjeta" items={CARD_TYPES} active={active} onSelect={userSelect} autoplay={autoplay} />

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
              key={c.key} onClick={() => userSelect(i)} data-active={on} aria-hidden={!on}
              style={{ ['--x' as string]: `${d * 92}px`, ['--r' as string]: `${d * -24}deg`, ['--s' as string]: String(1 - Math.min(Math.abs(d), 3) * 0.1), zIndex: 10 - Math.abs(d) }}
              className={`relative shrink-0 snap-center cursor-pointer transition-[transform,opacity] duration-500 ease-out motion-reduce:transition-none
                lg:absolute lg:left-1/2 lg:top-0 lg:-ml-[130px] lg:[transform:translateX(var(--x))_rotateY(var(--r))_scale(var(--s))]
                ${on ? '' : 'scale-[.94] opacity-60 hover:opacity-90'} ${Math.abs(d) > 2 ? 'lg:opacity-0 lg:pointer-events-none' : ''}`}>
              <Phone>
                <p className="mb-3 text-[13px] font-semibold text-white/80">Wallet</p>
                <PassPreview {...sample} {...c.card} bare platform="apple" />
              </Phone>
            </div>
          )
        })}
      </div>
    </div>
  )
}
