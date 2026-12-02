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
import { stampState, rewardProgress, resolveStampColors } from '@storehub/schemas'
import { renderAppleStrips, renderAppleIcons } from './card-visuals.js'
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

  // Logo: program logo if available. The icon (lock-screen notifications) falls back to the
  // program's stamp icon so a pass without logo never shows an empty square; logo.png stays
  // transparent in that case (the card front shows the business name as logoText).
  const uploaded = await fetchLogoBuffer(data.branding.logoUrl, { baseUrl: getWebServiceBaseUrl() })
  const logo = uploaded ?? PLACEHOLDER_PNG
  const stampColors = resolveStampColors(data.branding, data.branding.bgColor ?? DEFAULT_BRANDING.bgColor)
  const icons = uploaded
    ? { 'icon.png': uploaded, 'icon@2x.png': uploaded }
    : await renderAppleIcons(stampColors)

  // Visual stamp counter (reward of 1..10 points): strip image behind the primary area.
  const state = stampState(data.points, data.rewardThreshold)
  const strips = state.mode === 'stamps'
    ? await renderAppleStrips(state.filled, state.total, stampColors)
    : {}

  const pass = new PKPass(
    {
      ...icons,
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
      // Shown as the title of lock-screen notifications: the business, not the platform.
      organizationName: data.businessName?.trim() || cfg.organizationName,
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

  // One rule for every card: progress toward the next prize + prizes waiting.
  // Notifications (changeMessage fires on ANY value change, up or down) are attached only
  // to the field that matters for the last movement: a scan that earned a prize announces
  // the prize; a normal scan announces the counter; a redemption/adjustment stays silent.
  const progress = rewardProgress(data.points, data.rewardThreshold)
  const notifyCounter = data.lastMovement === 'earn'
  const notifyPrize = data.lastMovement === 'prize'
  const counterField = {
    key: 'points',
    label: state.mode === 'stamps' ? 'SELLOS' : 'PUNTOS',
    value: progress ? `${progress.current} de ${progress.threshold}` : data.points,
    ...(notifyCounter ? { changeMessage: state.mode === 'stamps' ? 'Llevas %@ sellos' : 'Llevas %@ puntos' } : {}),
  }
  if (state.mode === 'stamps') {
    // The strip shows the stamps; primary fields would be drawn on top of it, so the
    // counter is a secondary field (Apple Watch does not show the strip: the text keeps it).
    pass.secondaryFields.push(counterField)
  } else {
    pass.primaryFields.push(counterField)
  }
  if (progress) {
    pass.secondaryFields.push({
      key: 'prizes',
      label: 'PREMIOS',
      value: progress.prizes,
      ...(notifyPrize ? { changeMessage: '¡Ganaste un premio! Ya tienes %@' } : {}),
    })
  }

  // Back + offer field with changeMessage so a campaign update notifies the user.
  pass.backFields.push({
    key: 'offer',
    label: 'Oferta',
    value: data.offer && data.offer.length > 0 ? data.offer : '—',
    changeMessage: '%@',
  })
  if (data.rewardThreshold && data.rewardThreshold > 0) {
    const unit = state.mode === 'stamps' ? (data.rewardThreshold === 1 ? 'sello' : 'sellos') : 'puntos'
    pass.backFields.push({
      key: 'reward',
      label: 'Premio',
      value: `${data.rewardDescription ?? 'Recompensa'} (${data.rewardThreshold} ${unit})`,
    })
  }
  pass.backFields.push({
    key: 'member',
    label: 'Miembro',
    value: data.customerName,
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
