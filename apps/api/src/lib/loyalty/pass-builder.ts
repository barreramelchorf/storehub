/**
 * Builds the normalized PassData from DB rows. Single source of truth so every
 * caller (enrollment, scan, campaign) produces identical pass content.
 */
import { db } from '@storehub/db'
import type { PassData, PassBranding } from './pass-data.js'
import { isRedactedDemoCard, isDemoTenant } from './demo-logic.js'
import { validHexColor, earnedPrizeNow, resolveNotifications, renderNotification, cardTypeOf, cashbackConfigOf, couponConfigOf, couponState, formatShortDate, discountConfigOf, discountText, formatPercentBp, resolveNearby, nearbyForPass } from '@storehub/schemas'

const TZ = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'

export interface CardRow {
  id: string
  serialNumber: string
  memberCode: string
  authToken: string
  customerName: string
  points: number
  programId: string
}

/**
 * Program-level pass content (what the Google LoyaltyClass shows): depends only on the
 * program and its store, never on a card. Same branding resolution as buildPassData.
 */
export interface ProgramPassData {
  programName: string
  businessName: string
  branding: PassBranding
}

export function resolveProgramPassData(
  program: { name: string; branding: unknown },
  tenant: { name: string; config: unknown } | null | undefined,
): ProgramPassData {
  // Branding resolution (Option C): the program's own colors win; when a color
  // is unset, inherit from the tenant's store branding; finally fall back to the
  // neutral defaults (applied downstream in apple/google builders).
  const programBranding = (program.branding ?? {}) as PassBranding
  const tenantBranding = (tenant?.config as any)?.branding ?? {}
  // Colors reach SVG/PNG images, Apple's rgb() and Google's class: only valid hex colors pass, anything else counts as unset.
  const hex = (v: unknown) => validHexColor(v) ?? undefined
  return {
    programName: program.name,
    businessName: tenant?.name ?? program.name,
    branding: {
      // Pass background ← program.bgColor OR tenant primary color.
      bgColor: hex(programBranding.bgColor) ?? hex(tenantBranding.primaryColor),
      // Foreground: program override, else white (tenant primary is a vivid color,
      // so white text reads best on it).
      fgColor: hex(programBranding.fgColor),
      // Labels ← program.labelColor OR tenant secondary color.
      labelColor: hex(programBranding.labelColor) ?? hex(tenantBranding.secondaryColor),
      // Logo: program override, else the tenant store logo.
      logoUrl: programBranding.logoUrl ?? tenantBranding.logoUrl,
      stampBgColor: hex(programBranding.stampBgColor),
      stampCircleColor: hex(programBranding.stampCircleColor),
      stampFilledColor: hex(programBranding.stampFilledColor),
      stampEmptyColor: hex(programBranding.stampEmptyColor),
      stampIcon: programBranding.stampIcon,
    },
  }
}

/** Load a program and its store and resolve the program-level pass content. */
export async function loadProgramPassData(programId: string): Promise<ProgramPassData | null> {
  const program = await db.query.loyaltyPrograms.findFirst({
    where: (p, { eq }) => eq(p.id, programId),
    columns: { name: true, branding: true, tenantId: true },
  })
  if (!program) return null
  const tenant = await db.query.tenants.findFirst({
    where: (t, { eq }) => eq(t.id, program.tenantId),
    columns: { name: true, config: true },
  })
  return resolveProgramPassData(program, tenant)
}

/**
 * Load the program + tenant context and assemble PassData for a card.
 * `offer` overrides the card's stored currentOffer when provided (campaign run);
 * otherwise the persisted currentOffer is used (e.g. the device's pass pull).
 */
export async function buildPassData(card: CardRow, offer?: string | null, extra: { amountCents?: number } = {}): Promise<PassData> {
  const program = await db.query.loyaltyPrograms.findFirst({
    where: (p, { eq }) => eq(p.id, card.programId),
    with: { } as never,
  })
  if (!program) throw new Error('Programa de lealtad no encontrado')

  // Load the card's persisted offer so any regeneration (incl. device pull)
  // reflects the active campaign offer, not just the campaign run. Also the
  // status, to mark the pass as voided when the card was revoked.
  const fullCard = await db.query.loyaltyCards.findFirst({
    where: (c, { eq }) => eq(c.id, card.id),
    columns: { currentOffer: true, status: true, lastNotice: true, demoExpiresAt: true, balanceCents: true, usesLeft: true, expiresAt: true },
  })
  const resolvedOffer = offer !== undefined ? offer : (fullCard?.currentOffer ?? null)

  const tenant = await db.query.tenants.findFirst({
    where: (t, { eq }) => eq(t.id, program.tenantId),
    columns: { name: true, slug: true, config: true },
  })
  const { programName, businessName, branding } = resolveProgramPassData(program, tenant)

  // Last movement decides which change notification Apple shows (see PassData.lastMovement).
  const lastTx = await db.query.loyaltyTransactions.findFirst({
    where: (t, { eq }) => eq(t.cardId, card.id),
    orderBy: (t, { desc }) => [desc(t.createdAt)],
    columns: { type: true, points: true, balanceAfter: true },
  })
  const lastMovement: PassData['lastMovement'] = !lastTx || lastTx.type !== 'earn' || lastTx.points <= 0
    ? 'other'
    : earnedPrizeNow(lastTx.balanceAfter - lastTx.points, lastTx.balanceAfter, program.rewardThreshold) ? 'prize' : 'earn'

  // Notification texts (program settings, with the card's data filled in).
  const cardType = cardTypeOf(program.cardType)
  const balanceCents = fullCard?.balanceCents ?? 0
  const discountCfg = cardType === 'discount' ? discountConfigOf(program.typeConfig) : null
  const discount = discountCfg ? { percentText: formatPercentBp(discountCfg.percentBp), conditions: discountCfg.conditions, expiresAt: fullCard?.expiresAt ?? null } : undefined
  const couponCfg = cardType === 'coupon' ? couponConfigOf(program.typeConfig) : null
  const coupon = couponCfg ? {
    description: couponCfg.description, usesLeft: fullCard?.usesLeft ?? 0, totalUses: couponCfg.uses, expiresAt: fullCard?.expiresAt ?? null,
    state: couponState({ usesLeft: fullCard?.usesLeft ?? 0, expiresAt: fullCard?.expiresAt ?? null }),
  } : undefined
  const settings = resolveNotifications(program.notifications, cardType)
  const ctx = {
    customerName: card.customerName, businessName, points: card.points,
    rewardThreshold: program.rewardThreshold, rewardDescription: program.rewardDescription,
    cardType, balanceCents, amountCents: extra.amountCents,
    ...(coupon ? { couponDescription: coupon.description, usesLeft: coupon.usesLeft, expiresText: coupon.expiresAt ? formatShortDate(coupon.expiresAt, TZ) : null } : {}),
    ...(discountCfg ? { discountText: discountText(discountCfg), expiresText: fullCard?.expiresAt ? formatShortDate(fullCard.expiresAt, TZ) : null } : {}),
  }
  const notices = {
    earn: settings.earn.enabled ? renderNotification(settings.earn.message, ctx) : null,
    prize: settings.prize.enabled ? renderNotification(settings.prize.message, ctx) : null,
    redeem: settings.redeem.enabled ? renderNotification(settings.redeem.message, ctx) : null,
  }

  const redacted = isRedactedDemoCard(fullCard)
  // "Cerca del local": never on the landing demo store or on a demo card (checked here, not only by configuration).
  const nearby = resolveNearby(program.notifications).location
    ? nearbyForPass(resolveNearby(program.notifications), {
        cardType, status: fullCard?.status, points: card.points, rewardThreshold: program.rewardThreshold, balanceCents,
        expiresAt: fullCard?.expiresAt ?? null, usesLeft: fullCard?.usesLeft ?? null,
        isDemo: isDemoTenant(tenant) || !!fullCard?.demoExpiresAt || redacted,
      }, ctx)
    : undefined
  return {
    cardId: card.id,
    memberCode: card.memberCode,
    serialNumber: card.serialNumber,
    authToken: card.authToken,
    programName,
    businessName,
    points: card.points,
    cardType,
    balanceCents,
    ...(cardType === 'cashback' ? { cashbackPercentBp: cashbackConfigOf(program.typeConfig).percentBp } : {}),
    // Balance expiry shown on money cards only while it matters (money on the card, date ahead).
    ...((cardType === 'gift' || cardType === 'cashback') && fullCard?.expiresAt && balanceCents > 0 && fullCard.expiresAt.getTime() > Date.now()
      ? { balanceExpiresAt: fullCard.expiresAt } : {}),
    ...(coupon ? { coupon } : {}),
    ...(discount ? { discount } : {}),
    rewardThreshold: program.rewardThreshold,
    rewardDescription: program.rewardDescription,
    offer: redacted ? null : resolvedOffer,
    customerName: redacted ? '' : card.customerName,
    ...(redacted ? { redacted: true } : {}),
    // A coupon with no use left is void on the phone too (Apple shows it as void, Google moves it to expired passes).
    voided: fullCard?.status === 'voided' || fullCard?.status === 'blocked' || coupon?.state === 'used',
    lastMovement,
    notices: redacted ? { earn: null, prize: null, redeem: null } : notices,
    lastNotice: redacted ? null : (fullCard?.lastNotice ?? null),
    ...(fullCard?.demoExpiresAt ? { expiresAt: fullCard.demoExpiresAt } : {}),
    ...(nearby && nearby.configured ? { nearby } : {}),
    branding,
  }
}
