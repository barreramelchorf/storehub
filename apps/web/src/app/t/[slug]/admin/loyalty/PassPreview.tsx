'use client'
import { stampState, resolveStampColors, buildStampsSvg } from '@storehub/schemas'

// Same neutral defaults the real pass generator uses (apps/api .../pass-data.ts DEFAULT_BRANDING).
const DEFAULTS = { bg: '#1f2937', fg: '#ffffff', label: '#cbd5e1' }

// Fixed pseudo-QR (21x21 like the real short member code) so the card has a
// recognizable barcode area. Not a real code.
const QR_ON = [0, 1, 3, 4, 5, 7, 9, 12, 15, 17, 20, 21, 23, 24]

// Sample member code shown under the Android QR.
const SAMPLE_CODE = 'XA7K9Q2M'

export interface PassPreviewProps {
  businessName: string
  programName: string
  /** Values set on the program (empty = inherit). */
  programBranding: {
    bgColor?: string; fgColor?: string; labelColor?: string; logoUrl?: string
    stampBgColor?: string; stampCircleColor?: string; stampFilledColor?: string; stampEmptyColor?: string
  }
  /** Store branding of the tenant, used when the program leaves a value empty. */
  tenantBranding: { primaryColor?: string; secondaryColor?: string; logoUrl?: string }
  /** Points shown on the sample card (what a new card starts with). */
  samplePoints: number
  rewardThreshold: number | null
  rewardDescription: string | null
}

function FakeQr({ size }: { size: number }) {
  return (
    <div className="grid grid-cols-5 gap-[2px]" style={{ width: size, height: size }} aria-label="Código QR de ejemplo">
      {Array.from({ length: 25 }).map((_, i) => (
        <div key={i} className={QR_ON.includes(i) ? 'bg-gray-900' : 'bg-gray-200'} />
      ))}
    </div>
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
export function PassPreview(p: PassPreviewProps) {
  const bg = p.programBranding.bgColor || p.tenantBranding.primaryColor || DEFAULTS.bg
  const fg = p.programBranding.fgColor || DEFAULTS.fg
  const label = p.programBranding.labelColor || p.tenantBranding.secondaryColor || DEFAULTS.label
  // Logo chain: program logo -> store logo -> none (text-only, like the real pass).
  const logo = p.programBranding.logoUrl || p.tenantBranding.logoUrl || ''
  const name = p.businessName || 'Tu negocio'
  const reward = p.rewardDescription || 'Recompensa'

  const state = stampState(p.samplePoints, p.rewardThreshold)
  const colors = resolveStampColors({ ...p.programBranding, bgColor: bg }, bg)
  const stampsLabel = state.mode === 'stamps' ? `${state.filled} de ${state.total} sellos` : ''
  const appleStrip = state.mode === 'stamps'
    ? buildStampsSvg({ filled: state.filled, total: state.total, colors, width: 375, height: 123, padY: 0.1 })
    : ''
  const googleHero = state.mode === 'stamps'
    ? buildStampsSvg({ filled: state.filled, total: state.total, colors, width: 1032, height: 516, padY: 0.12 })
    : ''
  const remaining = p.rewardThreshold ? Math.max(0, p.rewardThreshold - p.samplePoints) : null
  const rewardsReady = state.mode === 'stamps' ? state.rewardsReady : 0

  const Logo = ({ size, round }: { size: number; round?: boolean }) =>
    logo
      // eslint-disable-next-line @next/next/no-img-element
      ? <img src={logo} alt="" style={{ height: size, width: size }} className={`object-contain ${round ? 'rounded-full bg-white' : 'rounded'}`} />
      : null

  return (
    <div className="space-y-5">
      <p className="text-sm font-medium text-gray-700">Vista previa</p>

      {/* Apple Wallet */}
      <div>
        <p className="text-xs text-gray-400 mb-1.5 text-center">Apple Wallet</p>
        <div className="rounded-2xl shadow-md w-full max-w-[280px] mx-auto overflow-hidden" style={{ background: bg, color: fg }}>
          <div className="flex items-center gap-2 px-4 pt-4 mb-3">
            <Logo size={26} />
            <span className="text-sm font-semibold truncate">{name}</span>
          </div>
          {state.mode === 'stamps' ? (
            <>
              <Stamps svg={appleStrip} label={stampsLabel} />
              <div className="flex justify-between gap-3 px-4 pt-3 mb-3">
                <div>
                  <p className="text-[10px] tracking-wide" style={{ color: label }}>SELLOS</p>
                  <p className="text-sm">{state.filled} de {state.total}</p>
                </div>
                <div className="min-w-0 text-right">
                  <p className="text-[10px] tracking-wide" style={{ color: label }}>{rewardsReady > 0 ? 'RECOMPENSA LISTA' : 'RECOMPENSA'}</p>
                  <p className="text-sm truncate">{reward}</p>
                </div>
              </div>
            </>
          ) : (
            <div className="px-4">
              <p className="text-[10px] tracking-wide" style={{ color: label }}>PUNTOS</p>
              <p className="text-4xl font-light leading-none mb-4">{p.samplePoints}</p>
              {p.rewardThreshold ? (
                <div className="flex justify-between gap-3 mb-3">
                  <div className="min-w-0">
                    <p className="text-[10px] tracking-wide" style={{ color: label }}>RECOMPENSA</p>
                    <p className="text-sm truncate">{reward}</p>
                  </div>
                  <div className="text-right">
                    <p className="text-[10px] tracking-wide" style={{ color: label }}>TE FALTAN</p>
                    <p className="text-sm">{remaining && remaining > 0 ? `${remaining} pts` : '¡Lista!'}</p>
                  </div>
                </div>
              ) : null}
            </div>
          )}
          <div className="px-4 mb-4">
            <p className="text-[10px] tracking-wide" style={{ color: label }}>MIEMBRO</p>
            <p className="text-sm">Nombre del cliente</p>
          </div>
          <div className="px-4 pb-4">
            <div className="bg-white rounded-lg p-3 flex items-center justify-center">
              <FakeQr size={88} />
            </div>
          </div>
        </div>
      </div>

      {/* Google Wallet */}
      <div>
        <p className="text-xs text-gray-400 mb-1.5 text-center">Google Wallet</p>
        <div className="rounded-2xl shadow-md w-full max-w-[280px] mx-auto overflow-hidden" style={{ background: bg, color: '#ffffff' }}>
          <div className="p-4 text-center">
            <div className="flex items-center justify-center gap-2 mb-2">
              <Logo size={26} round />
              <span className="text-sm font-semibold truncate">{name}</span>
            </div>
            <p className="text-lg font-semibold mb-3">{p.programName || 'Programa'}</p>
            <div className="bg-white rounded-xl p-3 inline-flex items-center justify-center">
              <FakeQr size={84} />
            </div>
            <p className="text-xs font-medium tracking-wider mt-1.5">{SAMPLE_CODE}</p>
          </div>
          <div className="px-4 pb-3 flex justify-between text-xs">
            <div><p className="opacity-75">{state.mode === 'stamps' ? 'Sellos' : 'Puntos'}</p><p className="font-medium">{state.mode === 'stamps' ? `${state.filled} de ${state.total}` : p.samplePoints}</p></div>
            <div className="text-right"><p className="opacity-75">Nombre</p><p className="font-medium">Nombre del cliente</p></div>
          </div>
          {state.mode === 'stamps' && <Stamps svg={googleHero} label={stampsLabel} />}
          {p.rewardThreshold ? (
            <div className="px-4 py-3 text-xs">
              <p className="opacity-75">{rewardsReady > 0 ? '¡Recompensa lista!' : 'Recompensa'}</p>
              <p className="font-medium">{rewardsReady > 0 ? reward : `${reward} (${p.rewardThreshold} ${state.mode === 'stamps' ? (p.rewardThreshold === 1 ? 'sello' : 'sellos') : 'puntos'})`}</p>
            </div>
          ) : null}
        </div>
      </div>

      <p className="text-xs text-gray-400 text-center">
        Vista aproximada con los puntos de bienvenida. En Google solo se aplica el color de fondo;
        el color del texto lo decide Google. En iPhone no se muestra texto bajo el QR; en Android
        aparece el código de la tarjeta.
      </p>
    </div>
  )
}
