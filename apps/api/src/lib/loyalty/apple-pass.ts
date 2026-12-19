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
import { appleLogoFilesFor } from './logo-images.js'
import { stampState, rewardProgress, resolveStampColors, isMoneyType, formatMoney, formatPercentBp, formatShortDate } from '@storehub/schemas'
import { renderAppleStrips, renderAppleIcons, renderAppleLogos } from './card-visuals.js'
import { type PassData, DEFAULT_BRANDING, hexToRgb } from './pass-data.js'
import { installNativePassSigning } from './fast-sign.js'

// Sign passes with Node's native RSA instead of node-forge's JavaScript RSA (seconds → ms). See fast-sign.ts.
installNativePassSigning()

/**
 * A 1x1 transparent PNG used as a placeholder icon/logo when the program has
 * no logo configured. Apple requires icon.png to exist in the bundle.
 */
export const PLACEHOLDER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * "Último aviso" back field: the last visit notice saved on the card at scan time
 * (push-dispatcher). A change of its value is what makes iOS show the program's text
 * (changeMessage '%@'); re-issues keep the value, so they stay silent.
 * Omitted while the card has no notice: a placeholder value appearing on a re-issue made iOS
 * notify it (a "—" reached a real iPhone, 2026-12-02). The field then first appears WITH the
 * notice of the first visit, which is the notification we want.
 */
/** "Miembro" back field with the customer's name. None on the last pass of an expired demo card (no personal data left). */
export function memberBackField(data: Pick<PassData, 'customerName' | 'redacted'>) {
  return data.redacted ? null : { key: 'member', label: 'Miembro', value: data.customerName }
}

export function noticeBackField(lastNotice: string | null | undefined) {
  if (!lastNotice || lastNotice.trim().length === 0) return null
  return { key: 'notice', label: 'Último aviso', value: lastNotice, changeMessage: '%@' }
}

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

  // Logo and icon: the program logo if available; otherwise one pending stamp of the program
  // (lock-screen notifications use them: a transparent placeholder showed a black square).
  const stampColors = resolveStampColors(data.branding, data.branding.bgColor ?? DEFAULT_BRANDING.bgColor)
  // Visual stamp counter (reward of 1..10 points): strip image behind the primary area.
  // Started first so it renders while the logo downloads (the strips are the slowest image).
  // Money cards (gift) have no stamps: no strip, a balance instead of the counter.
  const money = isMoneyType(data.cardType)
  const coupon = data.cardType === 'coupon' ? data.coupon : undefined
  const discount = data.cardType === 'discount' ? data.discount : undefined
  const plain = !!coupon || !!discount // no stamps, no prize
  const state = stampState(data.points, data.rewardThreshold)
  const stripsPromise = !money && !plain && state.mode === 'stamps'
    ? renderAppleStrips(state.filled, state.total, stampColors)
    : Promise.resolve({})
  stripsPromise.catch(() => {}) // still awaited below; avoids an unhandled rejection while the logo downloads
  const uploaded = await appleLogoFilesFor(data.branding.logoUrl, data.branding.bgColor ?? DEFAULT_BRANDING.bgColor)
  const [icons, logos] = uploaded
    ? [uploaded.icons, uploaded.logos]
    : await Promise.all([renderAppleIcons(stampColors), renderAppleLogos(stampColors)])
  const strips = await stripsPromise

  const pass = new PKPass(
    {
      ...icons,
      ...logos,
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
      // Landing demo cards only: Wallet marks the pass expired by itself, even if the phone never reconnects.
      ...(data.expiresAt ? { expirationDate: data.expiresAt.toISOString() } : {}),
    },
  )

  pass.type = 'storeCard'

  // "Cerca del local": the store point + a short text, shown by Wallet as a silent lock-screen suggestion. `locations` and
  // `relevantText` are not fields: they carry no changeMessage, so adding, changing or removing them never notifies
  // (checked in __tests__/nearby-silent-reissue.test.ts). No maxDistance: Apple's default small radius is used.
  if (data.nearby?.location) {
    pass.setLocations({ latitude: data.nearby.location.latitude, longitude: data.nearby.location.longitude, relevantText: data.nearby.location.text })
  }

  // One rule for every card: progress toward the next prize + prizes waiting.
  // Notifications (changeMessage fires on ANY value change, up or down) are attached only
  // to the field that matters for the last movement: a scan that earned a prize announces
  // the prize; a normal scan announces the counter; a redemption/adjustment stays silent.
  const progress = money || plain ? null : rewardProgress(data.points, data.rewardThreshold)
  // Visit notices ("Al comprar" / "Al alcanzar la recompensa") go through the "notice" back field
  // below: iOS only shows a custom text via '%@' (a literal changeMessage shows the generic
  // "the card changed", seen on a real iPhone 2026-12-02), so the counters carry none.
  const counterField = {
    key: 'points',
    label: state.mode === 'stamps' ? 'SELLOS' : 'PUNTOS',
    value: progress ? `${progress.current} de ${progress.threshold}` : data.points,
  }
  if (discount) {
    // The discount and, when set, its condition and the expiry (iOS marks it expired after expirationDate).
    pass.primaryFields.push({ key: 'discount', label: 'DESCUENTO', value: discount.percentText })
    if (discount.conditions) pass.secondaryFields.push({ key: 'conditions', label: 'APLICA', value: discount.conditions })
    if (discount.expiresAt) {
      pass.secondaryFields.push({ key: 'expires', label: 'VENCE', value: formatShortDate(discount.expiresAt, process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City') })
      pass.setExpirationDate(discount.expiresAt)
    }
  } else if (coupon) {
    // What the coupon gives; uses (only when it has more than one) and expiry. No placeholder values: a field that has
    // nothing to say is not added. iOS marks the pass expired by itself after expirationDate.
    pass.primaryFields.push({ key: 'coupon', label: 'CUPÓN', value: coupon.description })
    if (coupon.totalUses > 1) pass.secondaryFields.push({ key: 'uses', label: 'USOS', value: `${coupon.usesLeft} de ${coupon.totalUses}` })
    if (coupon.expiresAt) {
      pass.secondaryFields.push({ key: 'expires', label: 'VENCE', value: formatShortDate(coupon.expiresAt, process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City') })
      pass.setExpirationDate(coupon.expiresAt)
    }
  } else if (money) {
    // The balance as text ("$250.00"). Its movements are announced through the "Último aviso" field like every
    // other notice (a changeMessage on the value shows a generic "the card changed" on iOS).
    pass.primaryFields.push({ key: 'balance', label: 'SALDO', value: formatMoney(data.balanceCents) })
    // Cashback: the rule printed on the card (static text: only a program edit changes it, and that is silent).
    if (data.cashbackPercentBp) pass.secondaryFields.push({ key: 'cashback', label: 'CASHBACK', value: `${formatPercentBp(data.cashbackPercentBp)} de tus compras` })
    // Balance expiry as text only: the balance can be renewed by a load, so the pass itself never expires (no
    // expirationDate, which would move the pass to expired passes and back).
    if (data.balanceExpiresAt) pass.secondaryFields.push({ key: 'expires', label: 'VENCE', value: formatShortDate(data.balanceExpiresAt, process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City') })
  } else if (state.mode === 'stamps') {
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
    })
  }

  // Back + offer field with changeMessage so a campaign update notifies the user.
  pass.backFields.push({
    key: 'offer',
    label: 'Oferta',
    value: data.offer && data.offer.length > 0 ? data.offer : '—',
    changeMessage: '%@',
  })
  const notice = noticeBackField(data.lastNotice)
  if (notice) pass.backFields.push(notice)
  if (!money && !plain && data.rewardThreshold && data.rewardThreshold > 0) {
    const unit = state.mode === 'stamps' ? (data.rewardThreshold === 1 ? 'sello' : 'sellos') : 'puntos'
    pass.backFields.push({
      key: 'reward',
      label: 'Premio',
      value: `${data.rewardDescription ?? 'Recompensa'} (${data.rewardThreshold} ${unit})`,
    })
  }
  const member = memberBackField(data)
  if (member) pass.backFields.push(member)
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
