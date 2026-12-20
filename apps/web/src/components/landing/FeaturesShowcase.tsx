'use client'
import { useState } from 'react'
import { PassPreview, type PassPreviewProps } from '@/app/t/[slug]/admin/loyalty/PassPreview'
import { Phone, ShowcaseTabs, useShowcaseAutoplay, type ShowcaseItem } from './ShowcaseTabs'
import { NearbyLockScreen } from './NearbyLockScreen'

/**
 * "Lo que puedes hacer hoy" (Lealtad only: nothing here needs the point of sale). Same pattern as the card types: the
 * shared tab panel next to the real screen of the system, in a phone or a browser window. Every screen is rendered and
 * stacked in one grid cell (the gallery keeps the height of the tallest), and only the active one is visible: switching
 * is a cross-fade, and the images load like any other image of the page.
 */

export interface Shot { src: string; w: number; h: number; alt: string }
type Media = { kind: 'cards' } | { kind: 'nearby'; text: string } | { kind: 'phone'; shot: Shot } | { kind: 'browser'; shot: Shot }
export interface Feature extends ShowcaseItem { media: Media }

function Browser({ shot }: { shot: Shot }) {
  return (
    <div className="w-full max-w-[620px] overflow-hidden rounded-2xl bg-[#11141b] shadow-2xl ring-1 ring-white/10">
      <div className="flex items-center gap-1.5 px-4 py-3" aria-hidden="true">
        <span className="h-2.5 w-2.5 rounded-full bg-white/20" /><span className="h-2.5 w-2.5 rounded-full bg-white/20" /><span className="h-2.5 w-2.5 rounded-full bg-white/20" />
        <span className="ml-3 h-5 flex-1 rounded-md bg-white/5" />
      </div>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={shot.src} width={shot.w} height={shot.h} alt={shot.alt} loading="lazy" decoding="async" className="block h-auto w-full bg-white" />
    </div>
  )
}

export function FeaturesShowcase({ features, sample }: { features: Feature[]; sample: PassPreviewProps }) {
  const [active, setActive] = useState(0)
  const { rootProps, autoplay, userSelect } = useShowcaseAutoplay(features, active, setActive)
  return (
    <div {...rootProps} className="grid grid-cols-1 items-center gap-10 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <ShowcaseTabs id="funcion" label="Funciones" items={features} active={active} onSelect={userSelect} autoplay={autoplay} />
      <div className="grid min-w-0 grid-cols-1 place-items-center" data-testid="features-gallery">
        {features.map((f, i) => {
          const on = i === active
          return (
            <div key={f.key} aria-hidden={!on} data-active={on}
              className={`flex w-full min-w-0 justify-center [grid-area:1/1] transition-[opacity,transform] duration-500 ease-out motion-reduce:transition-none ${on ? 'opacity-100' : 'pointer-events-none translate-y-2 opacity-0'}`}>
              {f.media.kind === 'cards' && (
                // An iPhone with the Apple card and an Android with the Google card, tilted and overlapped. Laid out at
                // desktop size and scaled down on a phone (two 260 px phones do not fit 390 px side by side).
                <div className="relative h-[404px] w-[340px] sm:h-[640px] sm:w-[540px]">
                  <div aria-hidden="true" className="pointer-events-none absolute left-1/2 top-1/2 h-72 w-72 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#C2410C]/30 blur-3xl" />
                  <div className="absolute left-0 top-0 h-[640px] w-[540px] origin-top-left scale-[0.63] sm:scale-100">
                    <div className="absolute left-0 top-0 -rotate-6">
                      <Phone variant="iphone">
                        <p className="mb-3 text-[13px] font-semibold text-white/80">Wallet</p>
                        <PassPreview {...sample} bare platform="apple" />
                      </Phone>
                      <p className="mt-4 text-center text-sm font-semibold text-white/70">iPhone · Apple Wallet</p>
                    </div>
                    <div className="absolute right-0 top-8 rotate-6">
                      <Phone variant="android" tall>
                        <p className="mb-3 text-[13px] font-semibold text-white/80">Google Wallet</p>
                        <PassPreview {...sample} bare platform="google" />
                      </Phone>
                      <p className="mt-4 text-center text-sm font-semibold text-white/70">Android · Google Wallet</p>
                    </div>
                  </div>
                </div>
              )}
              {f.media.kind === 'nearby' && <NearbyLockScreen text={f.media.text} sample={sample} />}
              {f.media.kind === 'phone' && (
                <Phone className="!w-[280px]">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={f.media.shot.src} width={f.media.shot.w} height={f.media.shot.h} alt={f.media.shot.alt} loading="lazy" decoding="async" className="-mx-4 -mt-6 block h-auto w-[calc(100%+2rem)] max-w-none" />
                </Phone>
              )}
              {f.media.kind === 'browser' && <Browser shot={f.media.shot} />}
            </div>
          )
        })}
      </div>
    </div>
  )
}
