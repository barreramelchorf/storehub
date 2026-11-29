/**
 * Apple Wallet pass (.pkpass) generation for loyalty cards.
 *
 * Uses passkit-generator (PKPass) building entirely from in-memory buffers —
 * no on-disk template — because branding is per-tenant and dynamic.
 *
 * The pass is a `storeCard` with:
 *  - points as the primary field
 *  - reward progress / offer as secondary/auxiliary fields
 *  - a QR barcode whose payload is the card id (used for check-in scans)
 *  - webServiceURL + authenticationToken so iOS can pull updates
 *
 * The "Oferta" field uses a changeMessage so campaign updates surface a
 * (discreet) lock-screen notification. See spec "Notificaciones / campañas".
 */
import { PKPass } from 'passkit-generator'
import { getAppleConfig, getWebServiceBaseUrl } from './config.js'
import { fetchLogoBuffer } from './logo-url.js'
import { stampState, resolveStampColors } from '@storehub/schemas'
import { renderAppleStrips } from './card-visuals.js'
import { type PassData, DEFAULT_BRANDING, hexToRgb } from './pass-data.js'

/**
 * A 1x1 transparent PNG used as a placeholder icon/logo when the program has
 * no logo configured. Apple requires icon.png to exist in the bundle.
 */
export const PLACEHOLDER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * Build a signed .pkpass buffer for a loyalty card.
 * Throws if Apple is not configured — callers should check isAppleConfigured().
 */
export async function buildApplePass(data: PassData): Promise<Buffer> {
  const cfg = getAppleConfig()
  if (!cfg) throw new Error('Apple Wallet no está configurado (faltan certificados)')

  const bg = hexToRgb(data.branding.bgColor ?? DEFAULT_BRANDING.bgColor)
  const fg = hexToRgb(data.branding.fgColor ?? DEFAULT_BRANDING.fgColor)
  const label = hexToRgb(data.branding.labelColor ?? DEFAULT_BRANDING.labelColor)

  // Logo/icon: use program logo if available, else placeholder.
  const logo = (await fetchLogoBuffer(data.branding.logoUrl, { baseUrl: getWebServiceBaseUrl() })) ?? PLACEHOLDER_PNG

  // Visual stamp counter (reward of 1..10 points): strip image behind the primary area.
  const state = stampState(data.points, data.rewardThreshold)
  const strips = state.mode === 'stamps'
    ? await renderAppleStrips(state.filled, state.total, resolveStampColors(data.branding, data.branding.bgColor ?? DEFAULT_BRANDING.bgColor))
    : {}

  const pass = new PKPass(
    {
      'icon.png': logo,
      'icon@2x.png': logo,
      'logo.png': logo,
      'logo@2x.png': logo,
      ...strips,
    },
    {
      wwdr: cfg.wwdr,
      signerCert: cfg.signerCert,
      signerKey: cfg.signerKey,
      signerKeyPassphrase: cfg.signerKeyPassphrase,
    },
    {
      // Identity
      passTypeIdentifier: cfg.passTypeId,
      teamIdentifier: cfg.teamId,
      organizationName: cfg.organizationName,
      serialNumber: data.serialNumber,
      description: `${data.programName} — ${data.businessName}`,
      // Updates
      webServiceURL: `${getWebServiceBaseUrl()}/api/wallet/apple`,
      authenticationToken: data.authToken,
      // Colors
      backgroundColor: bg,
      foregroundColor: fg,
      labelColor: label,
      logoText: data.businessName,
      // Voided pass (card revoked) → Wallet marks it invalid.
      ...(data.voided ? { voided: true } : {}),
    },
  )

  pass.type = 'storeCard'

  if (state.mode === 'stamps') {
    // The strip shows the stamps; primary fields would be drawn on top of it, so the count
    // goes to a secondary field (Apple Watch does not show the strip: the text keeps it).
    // changeMessage makes a scan notify ("Llevas 4 de 10 sellos").
    pass.secondaryFields.push({
      key: 'stamps',
      label: 'SELLOS',
      value: `${state.filled} de ${state.total}`,
      changeMessage: 'Llevas %@ sellos',
    })
    if (state.rewardsReady > 0) {
      pass.secondaryFields.push({
        key: 'rewardReady',
        label: state.rewardsReady > 1 ? `RECOMPENSAS LISTAS (${state.rewardsReady})` : 'RECOMPENSA LISTA',
        value: data.rewardDescription ?? 'Recompensa',
        changeMessage: '¡Tienes lista tu recompensa: %@!',
      })
    } else {
      pass.secondaryFields.push({
        key: 'reward',
        label: 'RECOMPENSA',
        value: data.rewardDescription ?? 'Recompensa',
      })
    }
  } else {
    // Primary: points balance. changeMessage makes a scan (points change) notify.
    pass.primaryFields.push({
      key: 'points',
      label: 'PUNTOS',
      value: data.points,
      changeMessage: 'Ahora tienes %@ puntos',
    })

    // Secondary: reward progress (if configured)
    if (data.rewardThreshold && data.rewardThreshold > 0) {
      const remaining = Math.max(0, data.rewardThreshold - data.points)
      pass.secondaryFields.push({
        key: 'reward',
        label: 'RECOMPENSA',
        value: data.rewardDescription ?? 'Recompensa',
      })
      pass.secondaryFields.push({
        key: 'remaining',
        label: 'TE FALTAN',
        value: remaining > 0 ? `${remaining} pts` : '¡Lista!',
      })
    }
  }

  // Auxiliary: member name
  pass.auxiliaryFields.push({
    key: 'member',
    label: 'MIEMBRO',
    value: data.customerName,
  })

  // Back + offer field with changeMessage so a campaign update notifies the user.
  pass.backFields.push({
    key: 'offer',
    label: 'Oferta',
    value: data.offer && data.offer.length > 0 ? data.offer : '—',
    changeMessage: '%@',
  })
  pass.backFields.push({
    key: 'program',
    label: 'Programa',
    value: data.programName,
  })

  // QR for check-in: the short member code (21x21 QR, easy for webcams). No altText: on
  // iPhone nothing is printed under the QR (the user asked for a clean card).
  pass.setBarcodes({
    message: data.memberCode,
    format: 'PKBarcodeFormatQR',
    messageEncoding: 'iso-8859-1',
  })

  return pass.getAsBuffer()
}
