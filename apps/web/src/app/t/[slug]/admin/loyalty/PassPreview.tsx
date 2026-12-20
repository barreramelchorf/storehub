'use client'
import { hexColorOr } from '@storehub/schemas/safe-values'
import { useEffect, useState } from 'react'
import { logoBackdropHex } from '@storehub/schemas/logo-backdrop'
import { SAMPLE_CODE, SAMPLE_QR } from '@/lib/sample-qr'
import { assetUrl } from '@/lib/assets'
// Only the stamp and money modules: the whole package would add Zod and every schema to the landing page (~17 KB).
import { stampState, rewardProgress, resolveStampColors, buildStampsSvg, buildPassIconSvg } from '@storehub/schemas/loyalty-stamps'
import { formatMoney, formatPercentBp, isMoneyType } from '@storehub/schemas/money'

// Same neutral defaults the real pass generator uses (apps/api .../pass-data.ts DEFAULT_BRANDING).
const DEFAULTS = { bg: '#1f2937', fg: '#ffffff', label: '#cbd5e1' }

// Sample code and its QR (a real QR of a value that can never be a card): lib/sample-qr.ts.

export interface PassPreviewProps {
  businessName: string
  programName: string
  /** Values set on the program (empty = inherit). */
  programBranding: {
    bgColor?: string; fgColor?: string; labelColor?: string; logoUrl?: string
    stampBgColor?: string; stampCircleColor?: string; stampFilledColor?: string; stampEmptyColor?: string; stampIcon?: string
  }
  /** Store branding of the tenant, used when the program leaves a value empty. */
  tenantBranding: { primaryColor?: string; secondaryColor?: string; logoUrl?: string }
  /** Points shown on the sample card (what a new card starts with). */
  samplePoints: number
  rewardThreshold: number | null
  rewardDescription: string | null
  /** Only the card (no "Vista previa" title, platform switch or notes): for the landing page. */
  bare?: boolean
  /** Fixed platform. Without it the admin picks Apple or Android with the switch. */
  platform?: 'apple' | 'google'
  /** 'gift' shows a money balance instead of stamps (default: stamps). */
  cardType?: string
  sampleBalanceCents?: number
  /** Cashback programs print their percent (basis points) on the card. */
  cashbackPercentBp?: number
  /** Coupon programs: what the coupon gives and its uses. */
  couponDescription?: string
  couponUses?: number
  /** Discount programs: percent (basis points) and condition. */
  discountPercentBp?: number
  discountConditions?: string
}

function SampleQr({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox={`0 0 ${SAMPLE_QR.n} ${SAMPLE_QR.n}`} shapeRendering="crispEdges" role="img" aria-label="Código QR de ejemplo">
      <path d={SAMPLE_QR.d} fill="#111827" />
    </svg>
  )
}

/** Stamp grid drawn with the SAME function the server uses for the real pass images. */
function Stamps({ svg, label }: { svg: string; label: string }) {
  return <div role="img" aria-label={label} className="w-full [&>svg]:w-full [&>svg]:h-auto" dangerouslySetInnerHTML={{ __html: svg }} />
}

/**
 * Approximate preview of BOTH wallet cards. Apple and Google render different
 * layouts, so both are shown at once. It is NOT the real .pkpass / Google object:
 * it mirrors the same color/logo resolution (program -> tenant -> defaults/text),
 * the same fields and the same stamp picture, so the admin can judge colors and layout.
 */
// Brand marks from Phosphor Icons (MIT), fill weight, viewBox 0 0 256 256.
const APPLE_LOGO = 'M128.23,30A40,40,0,0,1,167,0h1a8,8,0,0,1,0,16h-1a24,24,0,0,0-23.24,18,8,8,0,1,1-15.5-4ZM223.3,169.59a8.07,8.07,0,0,0-2.8-3.4C203.53,154.53,200,134.64,200,120c0-17.67,13.47-33.06,21.5-40.67a8,8,0,0,0,0-11.62C208.82,55.74,187.82,48,168,48a72.23,72.23,0,0,0-40,12.13,71.56,71.56,0,0,0-90.71,9.09A74.63,74.63,0,0,0,16,123.4a127,127,0,0,0,40.14,89.73A39.8,39.8,0,0,0,83.59,224h87.68a39.84,39.84,0,0,0,29.12-12.57,125,125,0,0,0,17.82-24.6C225.23,174,224.33,172,223.3,169.59Z'
const ANDROID_LOGO = 'M207.06,80.67c-.74-.74-1.49-1.46-2.24-2.17l24.84-24.84a8,8,0,0,0-11.32-11.32l-26,26a111.43,111.43,0,0,0-128.55.19L37.66,42.34A8,8,0,0,0,26.34,53.66L51.4,78.72A113.38,113.38,0,0,0,16,161.13V184a16,16,0,0,0,16,16H224a16,16,0,0,0,16-16V160A111.25,111.25,0,0,0,207.06,80.67ZM92,160a12,12,0,1,1,12-12A12,12,0,0,1,92,160Zm72,0a12,12,0,1,1,12-12A12,12,0,0,1,164,160Z'

function PlatformIcon({ d }: { d: string }) {
  return <svg viewBox="0 0 256 256" className="h-4 w-4" fill="currentColor" aria-hidden="true"><path d={d} /></svg>
}

/**
 * How a logo is drawn on each card. Apple shows it up to 160x50 pt keeping its proportion; Google shows
 * it inside a circle on the card color with a 15 % margin (same rules as apps/api .../logo-images.ts).
 * Shared by the card preview below and by the logo cropper, so both always show the same thing.
 */
export function ApplePassLogo({ src, size, testId }: { src: string; size: number; testId?: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={assetUrl(src)} alt="" data-testid={testId} style={{ height: size, width: 'auto', maxWidth: size * 3.2 }} className="object-contain" />
}
export function GooglePassLogo({ src, size, bg, testId }: { src: string; size: number; bg: string; testId?: string }) {
  const back = useLogoBackdrop(src, bg)
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={assetUrl(src)} alt="" data-testid={testId} data-backdrop={back} style={{ height: size, width: size, padding: size * 0.15, backgroundColor: back }} className="object-contain rounded-full" />
}

/**
 * The circle color Google Wallet will really show for this logo (same rule as the server: logoBackdropHex). Reads the pixels
 * of a small copy in a canvas; if the image cannot be read (another origin without CORS), it keeps the pass color.
 */
function useLogoBackdrop(src: string, fallback: string): string {
  const [hex, setHex] = useState(fallback)
  useEffect(() => {
    let alive = true
    setHex(fallback)
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      try {
        const k = Math.min(1, 256 / Math.max(img.naturalWidth, img.naturalHeight, 1))
        const w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k))
        const canvas = document.createElement('canvas')
        canvas.width = w; canvas.height = h
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        ctx.drawImage(img, 0, 0, w, h)
        const next = logoBackdropHex(ctx.getImageData(0, 0, w, h).data, fallback)
        if (alive) setHex(next)
      } catch { /* unreadable pixels: keep the pass color */ }
    }
    img.src = assetUrl(src)
    return () => { alive = false }
  }, [src, fallback])
  return hex
}

export function PassPreview(p: PassPreviewProps) {
  const [picked, setPlatform] = useState<'apple' | 'google'>('apple')
  const platform = p.platform ?? picked
  const bg = hexColorOr(p.programBranding.bgColor, '') || hexColorOr(p.tenantBranding.primaryColor, DEFAULTS.bg)
  const fg = hexColorOr(p.programBranding.fgColor, DEFAULTS.fg)
  const label = hexColorOr(p.programBranding.labelColor, '') || hexColorOr(p.tenantBranding.secondaryColor, DEFAULTS.label)
  // Logo chain: program logo -> store logo -> none (text-only, like the real pass).
  const logo = p.programBranding.logoUrl || p.tenantBranding.logoUrl || ''
  const name = p.businessName || 'Tu negocio'
  const reward = p.rewardDescription || 'Recompensa'

  const money = isMoneyType(p.cardType)
  const coupon = p.cardType === 'coupon'
  const discount = p.cardType === 'discount'
  const state = stampState(p.samplePoints, p.rewardThreshold)
  const stampsMode = !money && !coupon && !discount && state.mode === 'stamps'
  const colors = resolveStampColors({ ...p.programBranding, bgColor: bg }, bg)
  const stampsLabel = stampsMode ? `${state.filled} de ${state.total} sellos` : ''
  const appleStrip = stampsMode
    ? buildStampsSvg({ filled: state.filled, total: state.total, colors, width: 375, height: 144, padX: 0.06, padY: 0.05 })
    : ''
  const googleHero = stampsMode
    ? buildStampsSvg({ filled: state.filled, total: state.total, colors, width: 1032, height: 516, padY: 0.12 })
    : ''
  // Same rule as the real pass: progress toward the next prize + prizes waiting.
  const progress = money || coupon || discount ? null : rewardProgress(p.samplePoints, p.rewardThreshold)
  const counterLabel = discount ? 'DESCUENTO' : coupon ? 'CUPÓN' : money ? 'SALDO' : state.mode === 'stamps' ? 'SELLOS' : 'PUNTOS'
  const counterValue = discount ? formatPercentBp(p.discountPercentBp ?? 1000) : coupon ? (p.couponDescription ?? 'Tu cupón') : money ? formatMoney(p.sampleBalanceCents ?? 0) : progress ? `${progress.current} de ${progress.threshold}` : String(p.samplePoints)

  // Apple without logo: the real pass uses one pending stamp as logo (see renderAppleLogos).
  // Google without logo: the same stamp on the stamp background, shown inside a circle.
  const stampLogo = `data:image/svg+xml;utf8,${encodeURIComponent(buildPassIconSvg(colors, 34, { transparent: true }))}`
  const stampLogoRound = `data:image/svg+xml;utf8,${encodeURIComponent(buildPassIconSvg(colors, 66))}`
  const Logo = ({ size, round }: { size: number; round?: boolean }) =>
    logo
      ? round ? <GooglePassLogo src={logo} size={size} bg={bg} testId="passpreview-logo" /> : <ApplePassLogo src={logo} size={size} testId="passpreview-logo" />
      // eslint-disable-next-line @next/next/no-img-element
      : <img src={round ? stampLogoRound : stampLogo} alt="" style={{ height: size, width: size }} className={round ? 'rounded-full' : ''} />

  return (
    <div className="space-y-5">
      {!p.bare && <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-medium text-gray-700">Vista previa</p>
        <div role="radiogroup" aria-label="Plataforma de la vista previa" className="inline-flex rounded-lg border border-gray-200 p-0.5 bg-gray-50">
          {([['apple', 'Apple Wallet', APPLE_LOGO], ['google', 'Google Wallet', ANDROID_LOGO]] as const).map(([key, title, d]) => (
            <button key={key} type="button" role="radio" aria-checked={platform === key} title={title} aria-label={title}
              onClick={() => setPlatform(key)}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${platform === key ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>
              <PlatformIcon d={d} />{key === 'apple' ? 'Apple' : 'Android'}
            </button>
          ))}
        </div>
      </div>}

      {/* Apple Wallet */}
      {platform === 'apple' && (
      <div>
        <div className="rounded-2xl shadow-md w-full max-w-[280px] mx-auto overflow-hidden" style={{ background: bg, color: fg }}>
          <div className="flex items-center gap-2 px-4 pt-4 mb-3">
            <Logo size={26} />
            <span className="text-sm font-semibold truncate">{name}</span>
          </div>
          {stampsMode && <Stamps svg={appleStrip} label={stampsLabel} />}
          {!stampsMode && (
            <div className="px-4">
              <p className="text-[10px] tracking-wide" style={{ color: label }}>{counterLabel}</p>
              <p className={`${coupon ? 'text-2xl' : 'text-4xl'} font-light leading-none mb-3`} data-testid="pass-counter">{counterValue}</p>
            </div>
          )}
          <div className="flex justify-between gap-3 px-4 pt-3 mb-4">
            {stampsMode && (
              <div>
                <p className="text-[10px] tracking-wide" style={{ color: label }}>{counterLabel}</p>
                <p className="text-sm" data-testid="pass-counter">{counterValue}</p>
              </div>
            )}
            {discount && p.discountConditions ? (
              <div>
                <p className="text-[10px] tracking-wide" style={{ color: label }}>APLICA</p>
                <p className="text-sm">{p.discountConditions}</p>
              </div>
            ) : null}
            {coupon && (p.couponUses ?? 1) > 1 ? (
              <div>
                <p className="text-[10px] tracking-wide" style={{ color: label }}>USOS</p>
                <p className="text-sm">{p.couponUses} de {p.couponUses}</p>
              </div>
            ) : null}
            {money && p.cashbackPercentBp ? (
              <div>
                <p className="text-[10px] tracking-wide" style={{ color: label }}>CASHBACK</p>
                <p className="text-sm">{formatPercentBp(p.cashbackPercentBp)} de tus compras</p>
              </div>
            ) : null}
            {progress && (
              <div className={stampsMode ? 'text-right' : ''}>
                <p className="text-[10px] tracking-wide" style={{ color: label }}>PREMIOS</p>
                <p className="text-sm" data-testid="pass-prizes">{progress.prizes}</p>
              </div>
            )}
          </div>
          <div className="px-4 pb-4">
            <div className="bg-white rounded-lg p-3 flex items-center justify-center">
              <SampleQr size={88} />
            </div>
          </div>
        </div>
      </div>

      )}

      {/* Google Wallet */}
      {platform === 'google' && (
      <div>
        <div className="rounded-2xl shadow-md w-full max-w-[280px] mx-auto overflow-hidden" style={{ background: bg, color: '#ffffff' }}>
          <div className="p-4 text-center">
            <div className="flex items-center justify-center gap-2 mb-2">
              <Logo size={26} round />
              <span className="text-sm font-semibold truncate">{name}</span>
            </div>
            <p className="text-lg font-semibold mb-3">{p.programName || 'Programa'}</p>
            <div className="bg-white rounded-xl p-3 inline-flex items-center justify-center">
              <SampleQr size={84} />
            </div>
            <p className="text-xs font-medium tracking-wider mt-1.5">{SAMPLE_CODE}</p>
          </div>
          <div className="px-4 pb-3 flex justify-between text-xs">
            <div><p className="opacity-75">{discount ? 'Descuento' : coupon ? 'Usos' : money ? 'Saldo' : state.mode === 'stamps' ? 'Sellos' : 'Puntos'}</p><p className="font-medium" data-testid="pass-counter">{coupon ? (p.couponUses ?? 1) : counterValue}</p></div>
            {progress && <div className="text-right"><p className="opacity-75">Premios</p><p className="font-medium" data-testid="pass-prizes">{progress.prizes}</p></div>}
          </div>
          {stampsMode && <Stamps svg={googleHero} label={stampsLabel} />}
          {discount && p.discountConditions ? (
            <div className="px-4 py-3 text-xs">
              <p className="opacity-75">Aplica</p>
              <p className="font-medium">{p.discountConditions}</p>
            </div>
          ) : null}
          {coupon ? (
            <div className="px-4 py-3 text-xs">
              <p className="opacity-75">Cupón</p>
              <p className="font-medium">{p.couponDescription ?? 'Tu cupón'}</p>
            </div>
          ) : null}
          {money && p.cashbackPercentBp ? (
            <div className="px-4 py-3 text-xs">
              <p className="opacity-75">Cashback</p>
              <p className="font-medium">Ganas {formatPercentBp(p.cashbackPercentBp)} de tus compras en saldo para usar aquí.</p>
            </div>
          ) : null}
          {p.rewardThreshold ? (
            <div className="px-4 py-3 text-xs">
              <p className="opacity-75">Premio</p>
              <p className="font-medium">{reward} ({p.rewardThreshold} {state.mode === 'stamps' ? (p.rewardThreshold === 1 ? 'sello' : 'sellos') : 'puntos'})</p>
            </div>
          ) : null}
        </div>
      </div>
      )}

      {!p.bare && <p className="text-xs text-gray-400 text-center">
        {discount
          ? 'Vista aproximada. Si el programa tiene vigencia, la tarjeta muestra la fecha y Wallet la marca como vencida al pasarla.'
          : coupon
          ? 'Vista aproximada de un cupón recién entregado. Cuando se usa, el pase queda inválido en el celular; al vencer, Wallet lo marca como vencido.'
          : money
          ? 'Vista aproximada con un saldo de ejemplo. El nombre del cliente va al reverso.'
          : platform === 'apple'
          ? 'Vista aproximada con los puntos de bienvenida. El premio y el nombre del cliente van al reverso. Bajo el QR no hay texto.'
          : 'Vista aproximada con los puntos de bienvenida. Google solo aplica el color de fondo; el color del texto lo decide Google. Bajo el QR aparece el código de la tarjeta.'}
      </p>}
    </div>
  )
}
