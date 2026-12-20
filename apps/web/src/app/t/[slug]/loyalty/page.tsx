import { api } from '@/lib/api'
import { hexColorOr } from '@storehub/schemas/safe-values'
import { LoyaltyEnrollClient } from './LoyaltyEnrollClient'
import type { Metadata } from 'next'
import { walletPendingMs } from '@/lib/wallet-config'
import { assetUrl } from '@/lib/assets'

export const dynamic = 'force-dynamic'

export async function generateMetadata({ params, searchParams }: { params: { slug: string }; searchParams: { program?: string } }): Promise<Metadata> {
  const q = searchParams.program ? `?program=${searchParams.program}` : ''
  const opts = { headers: { 'x-tenant-slug': params.slug } }
  try {
    const info = await api(`/api/public/loyalty/enroll${q}`, opts)
    return { title: `${info.programName} — ${info.businessName}` }
  } catch {
    return { title: 'Programa de lealtad' }
  }
}

export default async function LoyaltyEnrollPage({ params, searchParams }: { params: { slug: string }; searchParams: { program?: string } }) {
  const opts = { headers: { 'x-tenant-slug': params.slug } }
  const q = searchParams.program ? `?program=${searchParams.program}` : ''

  let program: any = null
  try {
    program = await api(`/api/public/loyalty/enroll${q}`, opts)
  } catch {
    // Module disabled, no program, or ambiguous (multiple, none specified).
  }

  if (!program) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-gray-50 px-6">
        <div className="text-center">
          <h1 className="text-2xl font-bold text-gray-800">Programa de lealtad no disponible</h1>
          <p className="text-gray-500 mt-2">Este negocio aún no tiene un programa de lealtad activo, o el enlace no especifica el programa.</p>
        </div>
      </main>
    )
  }

  const bg = hexColorOr(program.branding?.bgColor, '#1f2937')
  const fg = hexColorOr(program.branding?.fgColor, '#ffffff')

  return (
    <main className="min-h-screen bg-gray-50">
      {/* Hero with program branding */}
      <header className="px-6 py-10 md:py-14 text-center" style={{ backgroundColor: bg, color: fg }}>
        {program.branding?.logoUrl && (
          <img src={assetUrl(program.branding.logoUrl)} alt={program.businessName} className="h-16 mx-auto mb-4 object-contain" />
        )}
        <h1 className="text-2xl md:text-3xl font-bold">{program.programName}</h1>
        <p className="opacity-80 mt-1">{program.businessName}</p>
        {program.highlight && (
          <p className="mt-4 inline-block bg-white/15 rounded-full px-4 py-1.5 text-sm">{program.highlight}</p>
        )}
        {!program.highlight && program.rewardDescription && program.rewardThreshold && (
          <p className="mt-4 inline-block bg-white/15 rounded-full px-4 py-1.5 text-sm">
            🎁 {program.rewardDescription} al llegar a {program.rewardThreshold} puntos
          </p>
        )}
      </header>

      <div className="max-w-md mx-auto px-6 py-8">
        {program.closedReason ? (
          <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 text-center" data-testid="enroll-closed">
            <p className="text-lg font-semibold text-gray-800">{program.closedReason}</p>
            <p className="text-sm text-gray-500 mt-2">Si ya tienes tu cupón, sigue en tu Wallet. Pregunta en el negocio por otras promociones.</p>
          </div>
        ) : (
          <LoyaltyEnrollClient slug={params.slug} programId={program.programId} cardType={program.cardType} walletPendingMs={walletPendingMs()} nearbyEnabled={program.nearbyEnabled === true} />
        )}
      </div>
    </main>
  )
}
