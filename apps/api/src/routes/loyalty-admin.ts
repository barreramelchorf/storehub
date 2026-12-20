/**
 * Admin loyalty routes (JWT auth + permissions). Tenant-scoped.
 *  - GET|PUT  /api/admin/loyalty/program            loyalty.manage
 *  - GET      /api/admin/loyalty/cards              loyalty.manage
 *  - GET      /api/admin/loyalty/cards/search       loyalty.scan (live search by name or phone)
 *  - GET      /api/admin/loyalty/cards/:id          loyalty.manage
 *  - POST     /api/admin/loyalty/cards/:id/handoff  loyalty.scan (gift and cashback: loyalty.manage)
 *  - POST     /api/admin/loyalty/scan               loyalty.scan
 *  - POST     /api/admin/loyalty/redeem             loyalty.scan (only with the QR's member code)
 *  - POST     /api/admin/loyalty/cards/:id/adjust   loyalty.manage
 *  - GET|POST /api/admin/loyalty/campaigns          loyalty.manage
 *  - GET      /api/admin/loyalty/campaigns/:id      loyalty.manage
 *  - PUT      /api/admin/loyalty/campaigns/:id      loyalty.manage (scheduled only)
 *  - POST     /api/admin/loyalty/campaigns/:id/cancel loyalty.manage (scheduled only)
 */
import type { FastifyInstance } from 'fastify'
import { getWebServiceBaseUrl, getGoogleConfig } from '../lib/loyalty/config.js'
import { logoUrlProblem } from '../lib/loyalty/logo-url.js'
import { managedLogoProblem } from '../lib/branding/logo-store.js'
import { pruneLogosSafely } from '../lib/branding/logo-events.js'
import { syncGoogleClassSafely } from '../lib/loyalty/google-pass.js'
import { db, loyaltyPrograms, loyaltyCards, loyaltyTransactions, loyaltyCampaigns, applePassRegistrations, loyaltyRecoveryTokens, auditLog, tenants } from '@storehub/db'
import { eq, and, sql, gt, isNull, inArray, desc } from 'drizzle-orm'
import { guardCardCode } from '../lib/loyalty/code-guard.js'
import { parseCardQuery, cardMatchSql, searchResultView, SEARCH_MAX_RESULTS } from '../lib/loyalty/card-search.js'
import { checkSearchLock, recordSeenCards } from '../lib/loyalty/search-guard.js'
import { SEARCH_LIMIT } from '../lib/rate-limits.js'
import crypto from 'node:crypto'
import { HANDOFF_TTL_MS, handoffStatus, handoffBlockedReason } from '../lib/loyalty/card-handoff.js'
import { handoffNeedsManager, loyaltyProgramSchema, loyaltyScanSchema, loyaltyRedeemSchema, loyaltyAdjustSchema, loyaltyCampaignSchema, loyaltyCampaignUpdateSchema, scheduleProblem, campaignChangeable, normalizeMxPhone, normalizeMemberCode, cardTypeOf, isMoneyType, giftConfigOf, cashbackConfigOf, balanceExpiryMonthsOf, couponConfigOf, couponState, discountConfigOf, discountExpired, discountText, loyaltyVoidSchema, formatMoney, loyaltyAddonsOf, programCreationProblem, programTakesNew, cardTypeAllowed, CARD_TYPES_ADDON_REMOVED, CARD_TYPES_ADDON_REACTIVATE, CARD_TYPES_ADDON_REQUIRED, resolveNearby, nearbyLocationBodySchema, roundCoordinate, type NearbyLocation } from '@storehub/schemas'
import { adjustBalance, expireIfDue } from '../lib/loyalty/movements.js'
import { authenticate } from '../middleware/auth.js'
import { requirePermission, requireAnyPermission } from '../middleware/permissions.js'
import { hasReachedReward, pointsToReward } from '../lib/loyalty/scan-logic.js'
import { addStamp, dailyLimitReached, redeemPrize } from '../lib/loyalty/movements.js'
import { pushDispatcher } from '../lib/loyalty/push-dispatcher.js'
import { countReachable } from '../lib/loyalty/campaigns.js'
import { lockProgramCampaigns, campaignClash, clashMessage, campaignLockedMessage } from '../lib/loyalty/scheduled-campaigns.js'
import { loyaltyReadOnlyOf } from '../lib/loyalty/store-loyalty.js'
import { installView } from '../lib/loyalty/install-state.js'
import { scanCardView } from '../lib/loyalty/card-view.js'
import { resolveProgramType } from '../lib/loyalty/program-type.js'
import { expiryRuleTightened } from '../lib/loyalty/balance-expiry.js'
import { mergeNearby, nearbyPassChanged } from '../lib/loyalty/nearby-store.js'

/** Whether a program edit changes what the customer sees on the pass. */
function passLookChanged(
  before: { name: string; rewardThreshold: number | null; rewardDescription: string | null; branding: unknown; cardType?: string; typeConfig?: unknown } | undefined,
  after: { name: string; rewardThreshold: number | null; rewardDescription: string | null; branding: unknown; cardType?: string; typeConfig?: unknown },
): boolean {
  if (!before) return false
  // Rules printed on the pass: the cashback percent; the discount percent and its condition; the coupon offer.
  if (after.cardType === 'cashback' && cashbackConfigOf(before.typeConfig).percentBp !== cashbackConfigOf(after.typeConfig).percentBp) return true
  if (after.cardType === 'discount' && discountText(discountConfigOf(before.typeConfig)) !== discountText(discountConfigOf(after.typeConfig))) return true
  if (after.cardType === 'coupon' && couponConfigOf(before.typeConfig).description !== couponConfigOf(after.typeConfig).description) return true
  return before.name !== after.name
    || before.rewardThreshold !== after.rewardThreshold
    || before.rewardDescription !== after.rewardDescription
    || JSON.stringify(before.branding ?? {}) !== JSON.stringify(after.branding ?? {})
}

/**
 * Activating or shortening the balance expiry of a program whose cards hold money needs the owner's explicit OK (the
 * panel shows the legal warning, decision P2). Returns the 409 body to send, or null when the change can be saved.
 */
async function expiryChangeRefusal(program: { id: string; cardType: string; typeConfig: unknown }, nextTypeConfig: unknown, confirmed: boolean | undefined) {
  if (!isMoneyType(program.cardType) || confirmed) return null
  if (!expiryRuleTightened(balanceExpiryMonthsOf(program.cardType, program.typeConfig), balanceExpiryMonthsOf(program.cardType, nextTypeConfig))) return null
  const [withMoney] = await db.select({ id: loyaltyCards.id }).from(loyaltyCards)
    .where(and(eq(loyaltyCards.programId, program.id), gt(loyaltyCards.balanceCents, 0))).limit(1)
  if (!withMoney) return null
  return {
    needsExpiryConfirmation: true, code: 'EXPIRY_CONFIRMATION',
    error: 'Tus clientes ya tienen saldo en este programa. Activar o acortar el vencimiento sin avisarles con al menos 1 mes de anticipación podría infringir leyes de protección al consumidor. El aviso y las fechas son responsabilidad de tu negocio, no de StoreHub.',
  }
}

/** The store's confirmed "Cerca del local" point, from any of its programs (they all carry the same one). */
async function storeNearbyLocation(tenantId: string): Promise<NearbyLocation | null> {
  const rows = await db.select({ notifications: loyaltyPrograms.notifications }).from(loyaltyPrograms).where(eq(loyaltyPrograms.tenantId, tenantId)).orderBy(loyaltyPrograms.createdAt)
  for (const r of rows) { const l = resolveNearby(r.notifications).location; if (l) return l }
  return null
}

/** `notifications` to store on a program save: the form's values with `nearby` merged by the server rules. */
function notificationsToStore(incoming: Record<string, any>, stored: unknown, cardType: string | null | undefined, inherited: NearbyLocation | null) {
  const { nearby: incomingNearby, ...rest } = incoming
  const merged = mergeNearby(stored, incomingNearby, cardType, inherited)
  if (!merged.ok) return merged
  return { ok: true as const, notifications: { ...rest, ...(merged.nearby ? { nearby: merged.nearby } : {}) } }
}

/** D14: a program of a type the store no longer has can be edited and deactivated, but not turned back on. */
function reactivationRefused(before: { active: boolean; cardType: string | null }, nextActive: boolean, tenantConfig: unknown): boolean {
  return !before.active && nextActive && !cardTypeAllowed(before.cardType, loyaltyAddonsOf(tenantConfig))
}

/**
 * What the scanner shows for a card that is not a stamp card (gift, cashback, coupon, discount): the card, its program and the
 * data the panel needs to ask for an amount. READS only; the money moves in a second call (routes/loyalty-balance.ts). Shared by
 * `scan` and by the read-only `lookup` (store without Loyalty), so both show the same thing.
 */
async function moneyCardScanBody(tx: Pick<typeof db, 'select'>, card: typeof loyaltyCards.$inferSelect, program: typeof loyaltyPrograms.$inferSelect, o: { now: Date; spendOnly: boolean; canSpend: boolean }) {
  // A purchase registered minutes ago is shown to the cashier (the same purchase twice is the usual slip).
  const [recent] = await tx.select({ createdAt: loyaltyTransactions.createdAt, type: loyaltyTransactions.type, amountCents: loyaltyTransactions.amountCents, purchaseCents: loyaltyTransactions.purchaseCents })
    .from(loyaltyTransactions)
    .where(and(eq(loyaltyTransactions.cardId, card.id), gt(loyaltyTransactions.createdAt, new Date(o.now.getTime() - 10 * 60_000)), inArray(loyaltyTransactions.type, ['cashback', 'spend', 'discount_use'])))
    .orderBy(desc(loyaltyTransactions.createdAt)).limit(1)
  return {
    card: scanCardView(card),
    cardType: cardTypeOf(program.cardType),
    programName: program.name,
    needsInput: true,
    spendOnly: o.spendOnly,
    canSpend: o.canSpend,
    config: cardTypeOf(program.cardType) === 'cashback' ? cashbackConfigOf(program.typeConfig) : cardTypeOf(program.cardType) === 'coupon' ? couponConfigOf(program.typeConfig)
      : cardTypeOf(program.cardType) === 'discount' ? discountConfigOf(program.typeConfig) : giftConfigOf(program.typeConfig),
    ...(cardTypeOf(program.cardType) === 'discount' ? { discountExpired: discountExpired(card, o.now) } : {}),
    ...(cardTypeOf(program.cardType) === 'coupon' ? { couponState: couponState(card, o.now) } : {}),
    recent: recent ?? null,
  }
}

/** What the scanner shows about the prize: description and how many are ready to redeem. */
function rewardView(points: number, program: { rewardThreshold: number | null; rewardDescription: string | null }) {
  const threshold = program.rewardThreshold && program.rewardThreshold > 0 ? program.rewardThreshold : null
  return {
    description: program.rewardDescription?.trim() || null,
    threshold,
    available: threshold ? Math.floor(points / threshold) : 0,
  }
}

export async function loyaltyAdminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  // ─── Programs (CRUD) ───────────────────────────────────────────────────────
  // List all programs of the tenant.
  app.get('/api/admin/loyalty/programs', { preHandler: requirePermission('loyalty.manage') }, async (request) => {
    return db.query.loyaltyPrograms.findMany({
      where: (p, { eq }) => eq(p.tenantId, request.tenant.id),
      orderBy: (p, { asc }) => [asc(p.createdAt)],
    })
  })

  // Create a program.
  app.post('/api/admin/loyalty/programs', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const parsed = loyaltyProgramSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const data = parsed.data
    const logoProblem = logoUrlProblem(data.branding?.logoUrl, getWebServiceBaseUrl())
    if (logoProblem) return reply.code(400).send({ error: logoProblem })
    const ownLogoProblem = await managedLogoProblem(data.branding?.logoUrl, request.tenant.id)
    if (ownLogoProblem) return reply.code(400).send({ error: ownLogoProblem })

    const type = resolveProgramType(null, data)
    if (!type.ok) return reply.code(type.status).send({ error: type.error })

    // Add-ons (D14): the types other than stamps need `loyaltyCardTypes`; a second program of the SAME type needs
    // `loyaltyMultiProgram`. Editing an existing program is always allowed (PUT); only creating is gated.
    // The tenant row is locked while counting and inserting: two creations at the same time (double click, two tabs)
    // cannot both pass the count.
    const nearbyOut = notificationsToStore(data.notifications, null, type.cardType, await storeNearbyLocation(request.tenant.id))
    if (!nearbyOut.ok) return reply.code(400).send({ error: nearbyOut.error })
    const addons = loyaltyAddonsOf(request.tenant.config)
    const outcome = await db.transaction(async (tx) => {
      await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, request.tenant.id)).for('update')
      const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` })
        .from(loyaltyPrograms)
        .where(and(eq(loyaltyPrograms.tenantId, request.tenant.id), sql`coalesce(${loyaltyPrograms.cardType}, 'stamps') = ${type.cardType}`))
      const creationProblem = programCreationProblem(type.cardType, addons, count ?? 0)
      if (creationProblem) return { error: creationProblem }
      const [row] = await tx.insert(loyaltyPrograms).values({
        tenantId: request.tenant.id,
        name: data.name,
        active: data.active,
        pointsPerVisit: data.pointsPerVisit,
        welcomePoints: type.welcomePoints,
        maxScansPerDay: data.maxScansPerDay,
        rewardThreshold: type.rewardThreshold,
        rewardDescription: type.rewardDescription,
        branding: data.branding,
        notifications: nearbyOut.notifications,
        cardType: type.cardType,
        typeConfig: type.typeConfig,
      }).returning()
      return { created: row }
    })
    if ('error' in outcome) return reply.code(409).send({ error: outcome.error })
    const created = outcome.created
    void syncGoogleClassSafely(created.id, request.log)
    pruneLogosSafely(request.tenant.id, request.log)
    return reply.code(201).send(created)
  })

  // Edit a program.
  app.put('/api/admin/loyalty/programs/:id', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = loyaltyProgramSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const data = parsed.data
    const logoProblem = logoUrlProblem(data.branding?.logoUrl, getWebServiceBaseUrl())
    if (logoProblem) return reply.code(400).send({ error: logoProblem })
    const ownLogoProblem = await managedLogoProblem(data.branding?.logoUrl, request.tenant.id)
    if (ownLogoProblem) return reply.code(400).send({ error: ownLogoProblem })
    const before = await db.query.loyaltyPrograms.findFirst({
      where: (p, { eq, and }) => and(eq(p.id, id), eq(p.tenantId, request.tenant.id)),
    })
    if (!before) return reply.code(404).send({ error: 'Programa no encontrado' })
    const type = resolveProgramType(before, data)
    if (!type.ok) return reply.code(type.status).send({ error: type.error })
    if (reactivationRefused(before, data.active, request.tenant.config)) return reply.code(409).send({ error: CARD_TYPES_ADDON_REACTIVATE })
    const expiryRefusal = await expiryChangeRefusal(before, type.typeConfig, data.confirmExpiryChange)
    if (expiryRefusal) return reply.code(409).send(expiryRefusal)
    const nearbyOut = notificationsToStore(data.notifications, before.notifications, before.cardType, null)
    if (!nearbyOut.ok) return reply.code(400).send({ error: nearbyOut.error })
    const [updated] = await db.update(loyaltyPrograms).set({
      name: data.name,
      active: data.active,
      pointsPerVisit: data.pointsPerVisit,
      welcomePoints: type.welcomePoints,
      maxScansPerDay: data.maxScansPerDay,
      rewardThreshold: type.rewardThreshold,
      rewardDescription: type.rewardDescription,
      branding: data.branding,
      notifications: nearbyOut.notifications,
      typeConfig: type.typeConfig,
    }).where(and(eq(loyaltyPrograms.id, id), eq(loyaltyPrograms.tenantId, request.tenant.id))).returning()
    if (!updated) return reply.code(404).send({ error: 'Programa no encontrado' })
    void syncGoogleClassSafely(updated.id, request.log)
    pruneLogosSafely(request.tenant.id, request.log)
    if (passLookChanged(before, updated) || nearbyPassChanged(before.notifications, updated.notifications)) pushDispatcher.refreshProgram(updated.id).catch((err) => request.log.error({ err }, 'no se pudo encolar el reenvío de tarjetas'))
    return updated
  })

  // ─── "Cerca del local": the store's point (one per store, copied to each of its programs) ──────────────────────
  // Its own endpoint, not PUT /api/admin/settings: that one replaces `config` with the fields of its form and would erase a
  // key it does not know. The point lives in each program's `notifications.nearby.location` (see loyalty-nearby.ts).
  const addressOf = (config: unknown): string | null => {
    const a = (config as { contact?: { address?: unknown } } | null | undefined)?.contact?.address
    return typeof a === 'string' && a.trim() ? a.trim().slice(0, 300) : null
  }

  app.get('/api/admin/loyalty/location', { preHandler: requirePermission('loyalty.manage') }, async (request) => {
    const location = await storeNearbyLocation(request.tenant.id)
    const currentAddress = addressOf(request.tenant.config)
    return {
      location,
      // The address text changed after the owner confirmed the point: ask to check it (nothing is switched off by itself).
      addressChanged: !!location && (location.address ?? null) !== currentAddress,
    }
  })

  app.put('/api/admin/loyalty/location', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const parsed = nearbyLocationBodySchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const location: NearbyLocation = {
      lat: roundCoordinate(parsed.data.lat), lng: roundCoordinate(parsed.data.lng),
      confirmedAt: new Date().toISOString(), address: addressOf(request.tenant.config),
    }
    // One statement for every program of the store: jsonb_set only touches `nearby.location`, so enabled / text / the other
    // notices of each program are not read back and written over (no lost update against a program save).
    const rows = await db.transaction(async (tx) => {
      const updated = await tx.execute(sql`
        update loyalty_programs
           set notifications = jsonb_set(
             coalesce(notifications, '{}'::jsonb), '{nearby}',
             (case when jsonb_typeof(notifications->'nearby') = 'object' then notifications->'nearby' else '{}'::jsonb end)
               || jsonb_build_object('location', jsonb_build_object('lat', ${location.lat}::float8, 'lng', ${location.lng}::float8, 'confirmedAt', ${location.confirmedAt}::text, 'address', ${location.address}::text)), true)
         where tenant_id = ${request.tenant.id}
        returning id, notifications`)
      if (updated.length === 0) return null
      await tx.insert(auditLog).values({
        tenantId: request.tenant.id, userId: request.user.id, eventType: 'loyalty_nearby_location_set', entityType: 'tenant', entityId: request.tenant.id,
        payload: { programs: updated.length },
      })
      return updated as unknown as Array<{ id: string; notifications: unknown }>
    })
    if (!rows) return reply.code(409).send({ error: 'Primero crea un programa de lealtad.' })
    // The programs that use it re-issue their installed cards (silent: locations carry no changeMessage). Same job as a look change.
    let reissued = 0
    for (const r of rows) {
      if (!resolveNearby(r.notifications).enabled) continue
      reissued++
      pushDispatcher.refreshProgram(r.id).catch((err) => request.log.error({ err }, 'no se pudo encolar el reenvío de tarjetas'))
    }
    return { location, programs: rows.length, reissuedPrograms: reissued }
  })

  // Legacy singular endpoints (backward compat): GET returns the first program;
  // PUT upserts the first program (used before multi-program support existed).
  app.get('/api/admin/loyalty/program', { preHandler: requirePermission('loyalty.manage') }, async (request) => {
    const program = await db.query.loyaltyPrograms.findFirst({
      where: (p, { eq }) => eq(p.tenantId, request.tenant.id),
      orderBy: (p, { asc }) => [asc(p.createdAt)],
    })
    return program ?? null
  })

  app.put('/api/admin/loyalty/program', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const parsed = loyaltyProgramSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const tenantId = request.tenant.id
    const data = parsed.data
    const logoProblem = logoUrlProblem(data.branding?.logoUrl, getWebServiceBaseUrl())
    if (logoProblem) return reply.code(400).send({ error: logoProblem })
    const ownLogoProblem = await managedLogoProblem(data.branding?.logoUrl, request.tenant.id)
    if (ownLogoProblem) return reply.code(400).send({ error: ownLogoProblem })

    const existing = await db.query.loyaltyPrograms.findFirst({
      where: (p, { eq }) => eq(p.tenantId, tenantId),
      orderBy: (p, { asc }) => [asc(p.createdAt)],
    })
    const type = resolveProgramType(existing, data)
    if (!type.ok) return reply.code(type.status).send({ error: type.error })
    if (existing ? reactivationRefused(existing, data.active, request.tenant.config) : !cardTypeAllowed(type.cardType, loyaltyAddonsOf(request.tenant.config))) {
      return reply.code(409).send({ error: existing ? CARD_TYPES_ADDON_REACTIVATE : CARD_TYPES_ADDON_REQUIRED })
    }
    const legacyRefusal = existing ? await expiryChangeRefusal(existing, type.typeConfig, data.confirmExpiryChange) : null
    if (legacyRefusal) return reply.code(409).send(legacyRefusal)
    const legacyNearby = notificationsToStore(data.notifications, existing?.notifications ?? null, existing?.cardType ?? type.cardType, null)
    if (!legacyNearby.ok) return reply.code(400).send({ error: legacyNearby.error })
    if (existing) {
      const [updated] = await db.update(loyaltyPrograms).set({
        name: data.name,
        active: data.active,
        pointsPerVisit: data.pointsPerVisit,
        welcomePoints: type.welcomePoints,
        maxScansPerDay: data.maxScansPerDay,
        rewardThreshold: type.rewardThreshold,
        rewardDescription: type.rewardDescription,
        branding: data.branding,
        notifications: legacyNearby.notifications,
        typeConfig: type.typeConfig,
      }).where(eq(loyaltyPrograms.id, existing.id)).returning()
      void syncGoogleClassSafely(updated.id, request.log)
      pruneLogosSafely(request.tenant.id, request.log)
      if (passLookChanged(existing, updated) || nearbyPassChanged(existing.notifications, updated.notifications)) pushDispatcher.refreshProgram(updated.id).catch((err) => request.log.error({ err }, 'no se pudo encolar el reenvío de tarjetas'))
      return updated
    }
    // First program: the tenant row is locked and the check repeated, so two first saves at once create one program.
    const created = await db.transaction(async (tx) => {
      await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenantId)).for('update')
      const [already] = await tx.select({ id: loyaltyPrograms.id }).from(loyaltyPrograms).where(eq(loyaltyPrograms.tenantId, tenantId)).limit(1)
      if (already) return null
      const [row] = await tx.insert(loyaltyPrograms).values({
      tenantId,
      name: data.name,
      active: data.active,
      pointsPerVisit: data.pointsPerVisit,
      welcomePoints: type.welcomePoints,
      maxScansPerDay: data.maxScansPerDay,
      rewardThreshold: type.rewardThreshold,
      rewardDescription: type.rewardDescription,
      branding: data.branding,
      notifications: legacyNearby.notifications,
      cardType: type.cardType,
      typeConfig: type.typeConfig,
      }).returning()
      return row
    })
    if (!created) return reply.code(409).send({ error: 'Ya se creó el programa. Recarga la página.' })
    void syncGoogleClassSafely(created.id, request.log)
    pruneLogosSafely(request.tenant.id, request.log)
    return reply.code(201).send(created)
  })

  // ─── Cards ───────────────────────────────────────────────────────────────
  app.get('/api/admin/loyalty/cards', { preHandler: requirePermission('loyalty.manage') }, async (request) => {
    const { page = '1', pageSize = '30', search, program, installed } = request.query as Record<string, string>
    const limit = Math.min(Math.max(Math.floor(Number(pageSize)) || 30, 1), 100)
    const offset = (Math.max(Math.floor(Number(page)) || 1, 1) - 1) * limit
    const googleOn = !!getGoogleConfig()
    const rows = await db.query.loyaltyCards.findMany({
      // Never the pass auth token or serial number (credentials of the Apple web service).
      columns: { authToken: false, serialNumber: false },
      extras: (c, { sql }) => ({
        appleDevices: sql<number>`(select count(*)::int from apple_pass_registrations r where r.card_id = ${c.id})`.as('apple_devices'),
      }),
      where: (c, { eq, and, or, ilike, sql }) => {
        const conds = [eq(c.tenantId, request.tenant.id)]
        if (program) conds.push(eq(c.programId, program))
        if (search) {
          // Same matcher as the live search (words, no accents or case, phone with any format), plus the old
          // substring match on name/phone/email so nothing the list found before stops being found. No minimum
          // length here: admin and manager already see the whole list.
          const parsed = parseCardQuery(search)
          const terms = [
            ilike(c.customerName, `%${search}%`),
            ilike(c.customerPhone, `%${search}%`),
            ilike(c.customerEmail, `%${search}%`),
          ]
          if (parsed.kind !== 'error') terms.push(sql`(${cardMatchSql(parsed, { customerName: c.customerName, customerPhone: c.customerPhone })})`)
          conds.push(or(...terms)!)
        }
        // Same rule as the panel badges (installView): yes = an iPhone registered or Google says it has users;
        // no = neither, and Google already asked (cards not checked yet are only listed under "all").
        const apple = sql`exists (select 1 from apple_pass_registrations r where r.card_id = ${c.id})`
        const android = googleOn ? sql`${c.googleHasUsers} = true` : sql`false`
        if (installed === 'yes') conds.push(sql`(${apple} or ${android})`)
        if (installed === 'no') {
          conds.push(sql`not (${apple} or ${android})`)
          if (googleOn) conds.push(sql`${c.googleCheckedAt} is not null`)
        }
        return and(...conds)
      },
      with: { program: { columns: { id: true, name: true, cardType: true } } },
      orderBy: (c, { desc }) => [desc(c.createdAt)],
      limit, offset,
    })
    const items = rows.map((r) => ({ ...r, install: installView(r) }))
    return { items, page: Number(page), pageSize: limit }
  })

  // Live search used by the scanner, the POS loyalty window and the cashier's Cards tab: by name or phone, one matcher
  // (lib/loyalty/card-search.ts). Shows the least data possible: name and the last 4 digits of the phone, never the
  // email or the full number. Searching never redeems or spends: the caller can only stamp via POST /scan (cardId, via
  // 'phone'). `inactive=1` (Cards tab) also lists blocked and voided cards so the screen can label them.
  // Limits (spec §4): 60 requests/min per user (rate limiter) and, for users without loyalty.manage, at most 300
  // different cards seen in 10 minutes. The searched text is not logged or stored.
  app.get('/api/admin/loyalty/cards/search', {
    preHandler: requirePermission('loyalty.scan'),
    config: { rateLimit: { ...SEARCH_LIMIT, hook: 'preHandler' as const, keyGenerator: (req: any) => `card-search:${req.tenant?.id}:${req.user?.id ?? req.ip}` } },
  }, async (request, reply) => {
    const { q, inactive } = request.query as { q?: string; inactive?: string }
    const parsed = parseCardQuery(q)
    if (parsed.kind === 'error') return reply.code(400).send({ error: parsed.message })
    const isManager = request.user.permissions.includes('loyalty.manage')
    if (!isManager) {
      const stop = await checkSearchLock(request)
      if (stop) return reply.code(stop.status).header('Retry-After', String(stop.retryAfterSec)).send(stop.body)
    }
    const includeAll = inactive === '1'
    const rows = await db.query.loyaltyCards.findMany({
      where: (c, { eq, and }) => and(
        eq(c.tenantId, request.tenant.id),
        includeAll ? undefined : eq(c.status, 'active'),
        cardMatchSql(parsed, { customerName: c.customerName, customerPhone: c.customerPhone }),
      ),
      columns: { id: true, customerName: true, customerPhone: true, status: true, points: true, balanceCents: true, usesLeft: true, expiresAt: true },
      with: { program: { columns: { id: true, name: true, cardType: true, active: true } } },
      orderBy: (c, { asc, desc }) => [asc(c.customerName), desc(c.createdAt)],
      limit: SEARCH_MAX_RESULTS,
    })
    if (!isManager) {
      const stop = await recordSeenCards(request, rows.map((r) => r.id))
      if (stop) return reply.code(stop.status).header('Retry-After', String(stop.retryAfterSec)).send(stop.body)
    }
    const timeZone = process.env.BUSINESS_TIMEZONE
    return { items: rows.map((r) => searchResultView(r, timeZone, { hideBalance: !isManager })) }
  })

  // Find active cards by phone number (cashier fallback when the customer forgot
  // their phone/pass). Matches on the normalized 10 digits so legacy free-format
  // numbers ("55 4578 3005") still match. Returns minimal data (no email/birthdate).
  // Registered before /cards/:id; Fastify gives static routes priority anyway.
  app.get('/api/admin/loyalty/cards/by-phone', { preHandler: requirePermission('loyalty.scan') }, async (request, reply) => {
    const { phone } = request.query as { phone?: string }
    const normalized = normalizeMxPhone(phone)
    if (!normalized) return reply.code(400).send({ error: 'Teléfono inválido: deben ser 10 dígitos' })
    const items = await db.query.loyaltyCards.findMany({
      where: (c, { eq, and, sql }) => and(
        eq(c.tenantId, request.tenant.id),
        eq(c.status, 'active'),
        sql`right(regexp_replace(coalesce(${c.customerPhone}, ''), '[^0-9]', '', 'g'), 10) = ${normalized}`,
      ),
      columns: { id: true, customerName: true, points: true, balanceCents: true, usesLeft: true, expiresAt: true },
      with: { program: { columns: { id: true, name: true, cardType: true } } },
      limit: 10,
    })
    return { items }
  })

  // Customer detail: card data, program, installed-pass info and a page of the movement history
  // (newest first). Shows personal data: loyalty.manage only. Every query is filtered by the request's tenant.
  // The pass auth token and serial number are NOT returned (they are credentials for the Apple web service).
  app.get('/api/admin/loyalty/cards/:id', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const { page = '1', pageSize = '20' } = request.query as Record<string, string>
    const pageNum = Math.max(1, Math.floor(Number(page)) || 1)
    const limit = Math.min(100, Math.max(1, Math.floor(Number(pageSize)) || 20))
    const tenantId = request.tenant.id

    const card = await db.query.loyaltyCards.findFirst({
      where: (c, { eq, and }) => and(eq(c.id, id), eq(c.tenantId, tenantId)),
      with: { program: { columns: { id: true, name: true, rewardThreshold: true, rewardDescription: true, cardType: true, active: true } } },
    })
    if (!card) return reply.code(404).send({ error: 'Tarjeta no encontrada' })

    const [{ total }] = await db.select({ total: sql<number>`count(*)::int` }).from(loyaltyTransactions)
      .where(and(eq(loyaltyTransactions.cardId, id), eq(loyaltyTransactions.tenantId, tenantId)))
    const rows = await db.query.loyaltyTransactions.findMany({
      where: (t, { eq, and }) => and(eq(t.cardId, id), eq(t.tenantId, tenantId)),
      with: { performer: { columns: { username: true, email: true } } },
      orderBy: (t, { desc }) => [desc(t.createdAt), desc(t.id)],
      limit, offset: (pageNum - 1) * limit,
    })
    const [{ devices }] = await db.select({ devices: sql<number>`count(*)::int` }).from(applePassRegistrations)
      .where(eq(applePassRegistrations.cardId, id))

    const { authToken: _authToken, serialNumber: _serialNumber, ...safe } = card
    const threshold = card.program?.rewardThreshold
    return {
      ...safe,
      prizesAvailable: threshold && threshold > 0 ? Math.floor(card.points / threshold) : 0,
      appleDevices: devices,
      install: installView({ ...card, appleDevices: devices }),
      transactions: {
        items: rows.map(({ performer, ...t }) => ({
          ...t,
          performedByName: performer ? (performer.username || performer.email) : null,
        })),
        page: pageNum, pageSize: limit, total,
      },
    }
  })

  // Void a card (soft-delete / revoke). admin/gerente via loyalty.manage.
  // Marks the card 'voided', invalidates the pass on the customer's device
  // (Apple voided:true via pull + push, Google state EXPIRED), and blocks scans.
  // The row is kept for traceability; a future purge cronjob removes old voided
  // cards. This is the standard industry pattern (soft-delete then deferred purge).
  app.post('/api/admin/loyalty/cards/:id/void', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const card = await db.query.loyaltyCards.findFirst({
      where: (c, { eq, and }) => and(eq(c.id, id), eq(c.tenantId, request.tenant.id)),
    })
    if (!card) return reply.code(404).send({ error: 'Tarjeta no encontrada' })
    if (card.status === 'voided') return reply.code(409).send({ error: 'La tarjeta ya está anulada' })
    if (card.status === 'blocked') return reply.code(409).send({ error: 'La tarjeta está bloqueada. Desbloquéala primero si quieres anularla.' })

    // A card with money on it cannot just disappear: the administrator says what happens to the balance (it is zeroed
    // by a ledger movement, so the history explains it). Locked in a transaction, so a spend at the counter at the
    // same time either goes first (and the void sees the lower balance) or finds the card voided.
    const voidBody = loyaltyVoidSchema.safeParse(request.body ?? {})
    if (!voidBody.success) return reply.code(400).send({ error: voidBody.error.errors[0]?.message ?? 'Datos inválidos' })
    let expiredId: string | undefined
    const voided = await db.transaction(async (tx) => {
      const [found] = await tx.select().from(loyaltyCards)
        .where(and(eq(loyaltyCards.id, id), eq(loyaltyCards.tenantId, request.tenant.id))).for('update')
      if (!found) return { status: 404 as const, body: { error: 'Tarjeta no encontrada' } }
      if (found.status !== 'active') return { status: 409 as const, body: { error: 'La tarjeta ya no está activa' } }
      // An expired balance is recorded as expired, not as refunded or lost by the void.
      const { card: locked, expiredCents } = await expireIfDue(tx, found, new Date(), { triggeredBy: request.user.id })
      if (expiredCents > 0) expiredId = found.id
      if (locked.balanceCents > 0) {
        const resolution = voidBody.data.balance
        if (!resolution) {
          return { status: 409 as const, body: { error: `Esta tarjeta tiene ${formatMoney(locked.balanceCents)} de saldo. Indica qué pasa con ese saldo para anularla.`, needsBalanceResolution: true, balanceCents: locked.balanceCents } }
        }
        const reasonText = { refunded: 'Saldo reembolsado al cliente', transferred: 'Saldo pasado a otra tarjeta', accepted_loss: 'Saldo dado de baja' }[resolution.reason]
        const done = await adjustBalance(tx, locked, { deltaCents: -locked.balanceCents, userId: request.user.id, note: `Tarjeta anulada. ${reasonText}.${resolution.note ? ` ${resolution.note}` : ''}` })
        if (!done.ok) return { status: 409 as const, body: { error: 'No se pudo registrar el saldo. Intenta de nuevo.' } }
      }
      const [row] = await tx.update(loyaltyCards).set({ status: 'voided' }).where(eq(loyaltyCards.id, id)).returning()
      return { status: 200 as const, body: { card: row } }
    })
    if (voided.status !== 200) {
      if (expiredId) pushDispatcher.updateCard(expiredId) // the expiry committed even though the void was refused
      return reply.code(voided.status).send(voided.body)
    }
    const updated = (voided.body as { card: typeof card }).card

    // Invalidate on the device: push so Apple pulls the voided pass; Google PATCH
    // to EXPIRED. pushDispatcher reads the (now voided) card state via buildPassData.
    pushDispatcher.updateCard(id)

    return reply.send({ card: updated })
  })

  // Block a customer (ban). Like void, the pass is invalidated on the device, but a
  // BLOCKED card still counts as a duplicate: the same email/phone can't register
  // again in this program (see duplicateAction). Reversible with /unblock.
  // Scheduled notices summary for the program form: last 30 days by kind and status (loyalty_notice_log).
  app.get('/api/admin/loyalty/programs/:id/notice-stats', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(404).send({ error: 'Programa no encontrado' })
    const rows = (await db.execute(sql`
      select kind, status, count(*)::int as n from loyalty_notice_log
      where program_id = ${id} and tenant_id = ${request.tenant.id} and created_at > (now() at time zone 'UTC') - interval '30 days'
      group by kind, status`)) as unknown as Array<{ kind: string; status: string; n: number }>
    const empty = () => ({ sent: 0, skipped_not_installed: 0, failed: 0, pending: 0 })
    const out: Record<string, Record<string, number>> = { birthday: empty(), inactive: empty() }
    for (const r of rows) if (out[r.kind]) out[r.kind][r.status] = r.n
    return out
  })

  // "Entregar tarjeta": a single-use, 10-minute link to the card shown as a QR at the counter. Opens the
  // same page as the recovery email (completes missing data, then the Wallet buttons). Cashiers (loyalty.scan) can
  // hand over stamps, coupon and discount cards; gift and cashback (bearer value: whoever installs the pass holds the
  // balance) only admin and manager (loyalty.manage). Every handover is in audit_log with the user.
  app.post('/api/admin/loyalty/cards/:id/handoff', { preHandler: requirePermission('loyalty.scan') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(404).send({ error: 'Tarjeta no encontrada' })
    const tenantId = request.tenant.id
    const card = await db.query.loyaltyCards.findFirst({
      where: (c, { eq, and }) => and(eq(c.id, id), eq(c.tenantId, tenantId)),
      columns: { id: true, status: true, usesLeft: true, expiresAt: true },
      with: { program: { columns: { cardType: true } } },
    })
    if (!card) return reply.code(404).send({ error: 'Tarjeta no encontrada' })
    if (handoffNeedsManager(card.program?.cardType) && !request.user.permissions.includes('loyalty.manage')) {
      return reply.code(403).send({ error: 'Solo un administrador o gerente puede entregar esta tarjeta.' })
    }
    const blocked = handoffBlockedReason(card, card.program?.cardType)
    if (blocked) return reply.code(409).send({ error: blocked })

    const now = new Date()
    const expiresAt = new Date(now.getTime() + HANDOFF_TTL_MS)
    const token = crypto.randomBytes(24).toString('hex')
    const created = await db.transaction(async (tx) => {
      // Only one live link per card: any earlier unused link (email or counter) stops working.
      await tx.update(loyaltyRecoveryTokens).set({ expiresAt: now })
        .where(and(eq(loyaltyRecoveryTokens.cardId, card.id), isNull(loyaltyRecoveryTokens.usedAt), gt(loyaltyRecoveryTokens.expiresAt, now)))
      const [row] = await tx.insert(loyaltyRecoveryTokens).values({
        tenantId, cardId: card.id, token, expiresAt, channel: 'counter', createdBy: request.user.id,
      }).returning({ id: loyaltyRecoveryTokens.id })
      await tx.insert(auditLog).values({
        tenantId, userId: request.user.id, eventType: 'loyalty_card_handoff', entityType: 'loyalty_card', entityId: card.id,
        payload: { handoffId: row.id, expiresAt: expiresAt.toISOString() },
      })
      return row
    })
    return reply.code(201).send({
      handoffId: created.id,
      url: `${getWebServiceBaseUrl()}/t/${request.tenant.slug}/loyalty/recover/${token}`,
      expiresAt: expiresAt.toISOString(),
    })
  })

  // State of a counter link (the panel polls it to show "the customer already has it"). Never returns the token.
  app.get('/api/admin/loyalty/cards/:id/handoff/:handoffId', { preHandler: requirePermission('loyalty.scan') }, async (request, reply) => {
    const { id, handoffId } = request.params as { id: string; handoffId: string }
    if (!/^[0-9a-f-]{36}$/i.test(id) || !/^[0-9a-f-]{36}$/i.test(handoffId)) return reply.code(404).send({ error: 'Enlace no encontrado' })
    const row = await db.query.loyaltyRecoveryTokens.findFirst({
      where: (t, { eq, and }) => and(eq(t.id, handoffId), eq(t.cardId, id), eq(t.tenantId, request.tenant.id), eq(t.channel, 'counter')),
      columns: { usedAt: true, expiresAt: true },
    })
    if (!row) return reply.code(404).send({ error: 'Enlace no encontrado' })
    return { status: handoffStatus(row) }
  })

  app.post('/api/admin/loyalty/cards/:id/block', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const card = await db.query.loyaltyCards.findFirst({
      where: (c, { eq, and }) => and(eq(c.id, id), eq(c.tenantId, request.tenant.id)),
    })
    if (!card) return reply.code(404).send({ error: 'Tarjeta no encontrada' })
    if (card.status === 'blocked') return reply.code(409).send({ error: 'El cliente ya está bloqueado' })
    if (card.status === 'voided') return reply.code(409).send({ error: 'La tarjeta está anulada; no se puede bloquear' })

    const [updated] = await db.update(loyaltyCards)
      .set({ status: 'blocked' })
      .where(and(eq(loyaltyCards.id, id), eq(loyaltyCards.tenantId, request.tenant.id)))
      .returning()
    await db.insert(loyaltyTransactions).values({
      tenantId: request.tenant.id, cardId: id, type: 'adjust', points: 0, balanceAfter: card.points,
      performedBy: request.user.id, note: 'Cliente bloqueado',
    })
    pushDispatcher.updateCard(id)
    return reply.send({ card: updated })
  })

  // Lift a block. The card becomes active again and the pass is re-published.
  app.post('/api/admin/loyalty/cards/:id/unblock', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const card = await db.query.loyaltyCards.findFirst({
      where: (c, { eq, and }) => and(eq(c.id, id), eq(c.tenantId, request.tenant.id)),
    })
    if (!card) return reply.code(404).send({ error: 'Tarjeta no encontrada' })
    if (card.status !== 'blocked') return reply.code(409).send({ error: 'El cliente no está bloqueado' })

    const [updated] = await db.update(loyaltyCards)
      .set({ status: 'active' })
      .where(and(eq(loyaltyCards.id, id), eq(loyaltyCards.tenantId, request.tenant.id)))
      .returning()
    await db.insert(loyaltyTransactions).values({
      tenantId: request.tenant.id, cardId: id, type: 'adjust', points: 0, balanceAfter: card.points,
      performedBy: request.user.id, note: 'Cliente desbloqueado',
    })
    pushDispatcher.updateCard(id)
    return reply.send({ card: updated })
  })

  // Physical delete — kept for purge/cleanup (e.g. future cronjob). Not used by
  // the admin UI (which uses void). admin/gerente via loyalty.manage.
  app.delete('/api/admin/loyalty/cards/:id', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const card = await db.query.loyaltyCards.findFirst({
      where: (c, { eq, and }) => and(eq(c.id, id), eq(c.tenantId, request.tenant.id)),
    })
    if (!card) return reply.code(404).send({ error: 'Tarjeta no encontrada' })
    // Money cards keep their ledger forever (it is the record of the customer's money): they are voided, never deleted.
    const delProgram = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId), columns: { cardType: true } })
    if (isMoneyType(delProgram?.cardType) || card.balanceCents > 0) {
      return reply.code(409).send({ error: 'Esta tarjeta maneja saldo y su historial no se puede borrar. Anúlala en su lugar.' })
    }

    await db.delete(applePassRegistrations).where(eq(applePassRegistrations.cardId, id))
    await db.delete(loyaltyRecoveryTokens).where(eq(loyaltyRecoveryTokens.cardId, id))
    await db.delete(loyaltyTransactions).where(eq(loyaltyTransactions.cardId, id))
    await db.delete(loyaltyCards).where(and(eq(loyaltyCards.id, id), eq(loyaltyCards.tenantId, request.tenant.id)))
    return reply.code(204).send()
  })

  // ─── Scan (check-in): +pointsPerVisit, once per business day; asks first when a prize is ready ─
  app.post('/api/admin/loyalty/scan', { preHandler: requirePermission('loyalty.scan') }, async (request, reply) => {
    const parsed = loyaltyScanSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'cardId inválido' })
    const tenantId = request.tenant.id

    // QR payload: short member code (current passes) or the card UUID (older passes).
    const scanned = parsed.data.cardId
    const code = normalizeMemberCode(scanned)
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scanned)
    const now = new Date()
    // D13: codes that do not exist, per cashier. A card UUID (phone lookup, old pass) is not guessable: never limited.
    if (!isUuid) {
      const stop = await guardCardCode(request, code)
      if (stop) {
        if (stop.retryAfterSec) reply.header('Retry-After', String(stop.retryAfterSec))
        return reply.code(stop.status).send(stop.body)
      }
    }

    // One transaction with the card row locked: two scans of the same card at the same time (two cashiers,
    // a double read) are serialized, so the daily cap and the points are counted once each.
    const out = await db.transaction(async (tx) => {
      const [card] = await tx.select().from(loyaltyCards)
        .where(and(isUuid ? eq(loyaltyCards.id, scanned) : eq(loyaltyCards.memberCode, code ?? ''), eq(loyaltyCards.tenantId, tenantId)))
        .for('update')
      if (!card) return { status: 404, body: { error: 'Tarjeta no encontrada' } }
      if (card.status === 'voided') return { status: 409, body: { error: 'Tarjeta anulada. Pide al cliente que se registre de nuevo.' } }
      if (card.status !== 'active') return { status: 409, body: { error: 'Tarjeta bloqueada' } }

      const program = await tx.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId) })
      if (!program) return { status: 409, body: { error: 'Programa inactivo' } }
      // D11: the balance of a deactivated gift or cashback program can still be used, so its card still scans (the
      // panel only offers spending). Stamps, coupon and discount cards of an inactive program do not.
      if (!program.active && !['gift', 'cashback'].includes(cardTypeOf(program.cardType))) return { status: 409, body: { error: 'Programa inactivo' } }
      // D14: without the types add-on the same happens (only spending; coupons and discounts still work).
      const spendOnly = !programTakesNew(program, loyaltyAddonsOf(request.tenant.config))

      // Other card types (gift): the scan only READS. The cashier types an amount and confirms, which is a second
      // call (routes/loyalty-balance.ts, with its own idempotency key). Spending needs the QR's member code: a phone
      // lookup (or an old UUID QR) shows the balance but cannot spend it.
      if (cardTypeOf(program.cardType) !== 'stamps') {
        return { status: 200, body: await moneyCardScanBody(tx, card, program, { now, spendOnly, canSpend: parsed.data.via === 'qr' && !isUuid && !!code }) }
      }

      // Daily limit and the stamp itself: lib/loyalty/stamp.ts (shared with POS sales).
      if (await dailyLimitReached(tx, card.id, program.maxScansPerDay, now)) {
        const limitMsg = program.maxScansPerDay === 1
          ? 'Ya se registró una visita hoy'
          : `Ya se registró el máximo de ${program.maxScansPerDay} visitas hoy`
        return {
          status: 200,
          body: {
            card: scanCardView(card),
            earned: 0,
            alreadyScannedToday: true,
            reachedReward: hasReachedReward(card.points, program.rewardThreshold),
            pointsToReward: pointsToReward(card.points, program.rewardThreshold),
            reward: rewardView(card.points, program),
            message: limitMsg,
          },
        }
      }

      // Prize ready and a QR that can redeem it: record nothing yet and let the cashier choose between redeeming
      // and adding a visit (one or the other, never both). Phone lookups and old UUID QRs cannot redeem, so they
      // add the visit directly. With the daily cap reached (above) no visit is possible and only redeem is offered.
      const reward = rewardView(card.points, program)
      if (parsed.data.action === 'auto' && parsed.data.via === 'qr' && !isUuid && code && reward.available > 0) {
        return {
          status: 200,
          body: {
            card: scanCardView(card),
            earned: 0,
            alreadyScannedToday: false,
            needsChoice: true,
            reachedReward: true,
            pointsToReward: pointsToReward(card.points, program.rewardThreshold),
            reward,
          },
        }
      }

      const { updated, earned, prizeEarned } = await addStamp(tx, card, program, {
        at: now, userId: request.user.id,
        // Audit: visits registered by phone lookup (no QR) are flagged.
        note: parsed.data.via === 'phone' ? 'Visita por teléfono' : null,
      })
      return {
        status: 200,
        body: {
          card: scanCardView(updated),
          earned,
          alreadyScannedToday: false,
          reachedReward: hasReachedReward(updated.points, program.rewardThreshold),
          pointsToReward: pointsToReward(updated.points, program.rewardThreshold),
          reward: rewardView(updated.points, program),
          // This visit completed a prize: it can be redeemed from the next scan on, not in this one.
          prizeEarnedNow: prizeEarned,
        },
        push: { cardId: card.id, prizeEarned },
      }
    })

    // Immediate pass update (background, non-blocking), after the commit. Android gets the "visit" or "prize"
    // notice (if enabled in the program); Apple reads it from the last movement.
    if (out.push) pushDispatcher.updateCard(out.push.cardId, undefined, { prizeEarned: out.push.prizeEarned, earned: true })
    return reply.code(out.status).send(out.body)
  })

  // ─── Look up a card without changing anything (the scanner of a store whose Loyalty is off) ─────────────────
  // Same card lookup as `scan`, but it never adds a visit or a point: it only shows what the card has, so the cashier can charge a
  // balance, use a coupon or redeem a prize the customer already earned (decision D-1; those are the calls that follow, to
  // /operate and /redeem). Open with Loyalty off. No row lock: nothing is written. Stamp cards are shown even when their program
  // is deactivated, because /redeem lets an earned prize be given anyway.
  app.post('/api/admin/loyalty/lookup', { preHandler: requirePermission('loyalty.scan') }, async (request, reply) => {
    const parsed = loyaltyScanSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'cardId inválido' })
    const tenantId = request.tenant.id
    const scanned = parsed.data.cardId
    const code = normalizeMemberCode(scanned)
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scanned)
    if (!isUuid) {
      const stop = await guardCardCode(request, code)
      if (stop) {
        if (stop.retryAfterSec) reply.header('Retry-After', String(stop.retryAfterSec))
        return reply.code(stop.status).send(stop.body)
      }
    }
    const card = await db.query.loyaltyCards.findFirst({
      where: (c, { eq, and }) => and(isUuid ? eq(c.id, scanned) : eq(c.memberCode, code ?? ''), eq(c.tenantId, tenantId)),
    })
    if (!card) return reply.code(404).send({ error: 'Tarjeta no encontrada' })
    if (card.status === 'voided') return reply.code(409).send({ error: 'Tarjeta anulada.' })
    if (card.status !== 'active') return reply.code(409).send({ error: 'Tarjeta bloqueada' })
    const program = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId) })
    if (!program) return reply.code(409).send({ error: 'Programa inactivo' })
    const now = new Date()
    if (cardTypeOf(program.cardType) !== 'stamps') {
      if (!program.active && !['gift', 'cashback'].includes(cardTypeOf(program.cardType))) return reply.code(409).send({ error: 'Programa inactivo' })
      const spendOnly = !programTakesNew(program, loyaltyAddonsOf(request.tenant.config))
      return moneyCardScanBody(db, card, program, { now, spendOnly, canSpend: parsed.data.via === 'qr' && !isUuid && !!code })
    }
    return {
      card: scanCardView(card),
      earned: 0,
      lookupOnly: true,
      reward: rewardView(card.points, program),
      pointsToReward: pointsToReward(card.points, program.rewardThreshold),
    }
  })

  // The panel asks this when the store's own config says Loyalty is off: should the Loyalty section open in read-only mode?
  // True only for a store that HAD Loyalty (it has programs). A store that never had it gets false and sees no Loyalty at all.
  app.get('/api/admin/loyalty/access', { preHandler: requireAnyPermission('loyalty.scan', 'loyalty.manage') }, async (request) => {
    return { loyaltyReadOnly: await loyaltyReadOnlyOf(request.tenant) }
  })

  // ─── Redeem a prize: ONLY with the card's QR ──────────────────────────────
  // The body carries the member code read from the QR; the phone lookup never returns it, so a cashier who only
  // knows a customer's phone number cannot redeem their prize (decision 2026-12-05). One transaction with the card
  // row locked: two redemptions at the same time cannot both pass the points check. `requestId` (one per attempt,
  // unique index, migration 0036) makes a retry or a double tap return the first result instead of redeeming twice.
  // No undo by design (for now): a wrong redemption is corrected by an administrator with a manual adjustment.
  app.post('/api/admin/loyalty/redeem', { preHandler: requirePermission('loyalty.scan') }, async (request, reply) => {
    const parsed = loyaltyRedeemSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const tenantId = request.tenant.id
    const code = normalizeMemberCode(parsed.data.code)!
    const { requestId } = parsed.data
    // D13: same limit as /scan and /operate, before anything that tells whether the code exists (the replay included).
    const stop = await guardCardCode(request, code)
    if (stop) {
      if (stop.retryAfterSec) reply.header('Retry-After', String(stop.retryAfterSec))
      return reply.code(stop.status).send(stop.body)
    }

    const replay = async () => {
      const [prev] = await db.select().from(loyaltyTransactions)
        .where(and(eq(loyaltyTransactions.requestId, requestId), eq(loyaltyTransactions.tenantId, tenantId)))
      if (!prev) return null
      const card = await db.query.loyaltyCards.findFirst({ where: (c, { eq, and }) => and(eq(c.id, prev.cardId), eq(c.tenantId, tenantId)) })
      const program = card ? await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId) }) : null
      if (!card || !program) return null
      return { card: scanCardView(card), redeemed: { description: prev.note }, reward: rewardView(card.points, program), replay: true }
    }

    const earlier = await replay()
    if (earlier) return reply.send(earlier)

    let out: { status: number; body: Record<string, unknown>; cardId?: string }
    try {
      out = await db.transaction(async (tx) => {
        const [card] = await tx.select().from(loyaltyCards)
          .where(and(eq(loyaltyCards.memberCode, code), eq(loyaltyCards.tenantId, tenantId)))
          .for('update')
        if (!card) return { status: 404, body: { error: 'Tarjeta no encontrada' } }
        if (card.status === 'voided') return { status: 409, body: { error: 'Tarjeta anulada; no se puede canjear' } }
        if (card.status !== 'active') return { status: 409, body: { error: 'Tarjeta bloqueada; no se puede canjear' } }

        const program = await tx.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId) })
        if (!program || !program.rewardThreshold) return { status: 409, body: { error: 'El programa no tiene premio configurado' } }
        // The redemption itself: lib/loyalty/movements.ts (shared with prizes redeemed inside a POS sale).
        const done = await redeemPrize(tx, card, program, { userId: request.user.id, requestId })
        if (!done) {
          return { status: 409, body: { error: 'Esta tarjeta todavía no tiene un premio disponible', reward: rewardView(card.points, program) } }
        }
        const { updated, description } = done
        return {
          status: 200,
          body: { card: scanCardView(updated), redeemed: { description }, reward: rewardView(updated.points, program), replay: false },
          cardId: card.id,
        }
      })
    } catch (e: any) {
      // Same requestId committed by a concurrent request (unique index): answer with that redemption.
      if (e?.code === '23505' || e?.cause?.code === '23505') {
        const same = await replay()
        if (same) return reply.send(same)
      }
      throw e
    }

    // Stamps go back on the pass, with the "Al canjear el premio" notice when the program has it on.
    if (out.cardId) pushDispatcher.updateCard(out.cardId, undefined, { redeemed: true })
    return reply.code(out.status).send(out.body)
  })

  // ─── Manual adjustment (admin) ─────────────────────────────────────────────
  app.post('/api/admin/loyalty/cards/:id/adjust', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = loyaltyAdjustSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const tenantId = request.tenant.id

    const card = await db.query.loyaltyCards.findFirst({
      where: (c, { eq, and }) => and(eq(c.id, id), eq(c.tenantId, tenantId)),
    })
    if (!card) return reply.code(404).send({ error: 'Tarjeta no encontrada' })
    const adjProgram = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId), columns: { cardType: true } })
    if (isMoneyType(adjProgram?.cardType)) return reply.code(409).send({ error: 'Esta tarjeta maneja saldo. Usa el ajuste de saldo.' })

    const newPoints = Math.max(0, card.points + parsed.data.points)
    const [updated] = await db.update(loyaltyCards).set({ points: newPoints })
      .where(and(eq(loyaltyCards.id, id), eq(loyaltyCards.tenantId, tenantId))).returning()
    await db.insert(loyaltyTransactions).values({
      tenantId, cardId: id, type: 'adjust', points: parsed.data.points, balanceAfter: newPoints,
      performedBy: request.user.id, note: parsed.data.note,
    })
    pushDispatcher.updateCard(id)
    return reply.send({ card: updated })
  })

  // ─── Campaigns (offer broadcast) ───────────────────────────────────────────
  app.get('/api/admin/loyalty/campaigns', { preHandler: requirePermission('loyalty.manage') }, async (request) => {
    return db.query.loyaltyCampaigns.findMany({
      where: (c, { eq }) => eq(c.tenantId, request.tenant.id),
      orderBy: (c, { desc }) => [desc(c.createdAt)],
      limit: 50,
    })
  })

  app.get('/api/admin/loyalty/campaigns/:id', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const campaign = await db.query.loyaltyCampaigns.findFirst({
      where: (c, { eq, and }) => and(eq(c.id, id), eq(c.tenantId, request.tenant.id)),
    })
    if (!campaign) return reply.code(404).send({ error: 'Campaña no encontrada' })
    return campaign
  })

  app.post('/api/admin/loyalty/campaigns', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const parsed = loyaltyCampaignSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const tenantId = request.tenant.id

    // Resolve target program: explicit programId, else the only one (if single).
    let program
    if (parsed.data.programId) {
      program = await db.query.loyaltyPrograms.findFirst({
        where: (p, { eq, and }) => and(eq(p.id, parsed.data.programId!), eq(p.tenantId, tenantId)),
      })
    } else {
      const all = await db.query.loyaltyPrograms.findMany({ where: (p, { eq }) => eq(p.tenantId, tenantId) })
      program = all.length === 1 ? all[0] : undefined
    }
    if (!program) return reply.code(409).send({ error: 'Especifica el programa de la campaña' })
    // MO-2: no offers to a type of card the store no longer has (the worker checks again when it sends).
    if (!cardTypeAllowed(program.cardType, loyaltyAddonsOf(request.tenant.config))) return reply.code(409).send({ error: CARD_TYPES_ADDON_REMOVED })

    // Target = active cards a notice can reach (an iPhone registered, or Android not ruled out). The worker counts
    // again when it starts sending (and, for a scheduled campaign, at its send time: this number is only a preview).
    const { reachable } = await countReachable(program.id)

    // ── Scheduled: stored as 'scheduled' and sent by the worker's tick when its time comes (lib/loyalty/scheduled-campaigns.ts).
    if (parsed.data.scheduledAt) {
      const scheduledAt = new Date(parsed.data.scheduledAt)
      const expiresAt = parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null
      if (!program.active) return reply.code(409).send({ error: 'Este programa está desactivado. Actívalo para programar ofertas.' })
      const problem = scheduleProblem(scheduledAt, new Date(), expiresAt)
      if (problem) return reply.code(400).send({ error: problem.message })
      const result = await db.transaction(async (tx) => {
        await lockProgramCampaigns(tx, program.id)
        const clash = await campaignClash(tx, program.id, scheduledAt, { includeSent: true })
        if (clash) return { clash }
        const [row] = await tx.insert(loyaltyCampaigns).values({
          tenantId, programId: program.id, message: parsed.data.message, expiresAt, status: 'scheduled', scheduledAt,
          targetCount: reachable, createdBy: request.user.id,
        }).returning()
        await tx.insert(auditLog).values({
          tenantId, userId: request.user.id, eventType: 'loyalty_campaign_scheduled', entityType: 'loyalty_campaign', entityId: row.id,
          payload: { programId: program.id, scheduledAt: scheduledAt.toISOString(), expiresAt: expiresAt?.toISOString() ?? null },
        })
        return { row }
      })
      if ('clash' in result) return reply.code(409).send({ error: clashMessage(result.clash!) })
      return reply.code(201).send(result.row)
    }

    // ── Right away. An offer already scheduled within the next hour of the same program would overwrite this one.
    const clash = await campaignClash(db, program.id, new Date(), { includeSent: false })
    if (clash) return reply.code(409).send({ error: clashMessage(clash) })

    const [campaign] = await db.insert(loyaltyCampaigns).values({
      tenantId,
      programId: program.id,
      message: parsed.data.message,
      expiresAt: parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null,
      status: 'pending',
      targetCount: reachable,
      createdBy: request.user.id,
    }).returning()

    // The worker sends it (rate-limited, resumable). If it cannot even be queued, say so instead of leaving it pending.
    try {
      await pushDispatcher.runCampaign(campaign.id)
    } catch (err) {
      request.log.error({ err, campaignId: campaign.id }, 'no se pudo encolar la campaña')
      await db.update(loyaltyCampaigns).set({ status: 'failed' }).where(eq(loyaltyCampaigns.id, campaign.id))
      return reply.code(503).send({ error: 'No se pudo programar el envío. Intenta de nuevo en un momento.' })
    }

    return reply.code(201).send(campaign)
  })

  // Edit a scheduled campaign (message, validity, date). Only while it is still 'scheduled': the UPDATE is guarded by that
  // status, the same guard the worker's claim uses, so an edit that loses the race to the worker answers 409.
  app.put('/api/admin/loyalty/campaigns/:id', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = loyaltyCampaignUpdateSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    const tenantId = request.tenant.id
    const current = await db.query.loyaltyCampaigns.findFirst({ where: (c, { eq, and }) => and(eq(c.id, id), eq(c.tenantId, tenantId)) })
    if (!current) return reply.code(404).send({ error: 'Campaña no encontrada' })
    if (!campaignChangeable(current.status)) return reply.code(409).send({ error: campaignLockedMessage(current.status, 'editar') })

    const scheduledAt = parsed.data.scheduledAt ? new Date(parsed.data.scheduledAt) : current.scheduledAt!
    const expiresAt = parsed.data.expiresAt !== undefined ? (parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null) : current.expiresAt
    const dateChanged = !!parsed.data.scheduledAt && scheduledAt.getTime() !== current.scheduledAt!.getTime()
    // The lead time, hours and range apply to a NEW date; an edit of the text a few minutes before the send keeps the old one.
    const problem = dateChanged ? scheduleProblem(scheduledAt, new Date(), expiresAt)
      : (expiresAt && expiresAt.getTime() <= scheduledAt.getTime() ? { message: 'La vigencia debe ser después de la hora de envío.' } : null)
    if (problem) return reply.code(400).send({ error: problem.message })

    const result = await db.transaction(async (tx) => {
      await lockProgramCampaigns(tx, current.programId)
      if (dateChanged) {
        const clash = await campaignClash(tx, current.programId, scheduledAt, { includeSent: true, exceptId: id })
        if (clash) return { clash }
      }
      const [row] = await tx.update(loyaltyCampaigns).set({
        ...(parsed.data.message !== undefined ? { message: parsed.data.message } : {}),
        expiresAt, scheduledAt,
      }).where(and(eq(loyaltyCampaigns.id, id), eq(loyaltyCampaigns.tenantId, tenantId), eq(loyaltyCampaigns.status, 'scheduled'))).returning()
      if (!row) return { started: true as const }
      await tx.insert(auditLog).values({
        tenantId, userId: request.user.id, eventType: 'loyalty_campaign_updated', entityType: 'loyalty_campaign', entityId: id,
        payload: {
          changed: [...(parsed.data.message !== undefined && parsed.data.message !== current.message ? ['message'] : []), ...(dateChanged ? ['scheduledAt'] : []),
            ...(parsed.data.expiresAt !== undefined ? ['expiresAt'] : [])],
          scheduledAt: scheduledAt.toISOString(), previousScheduledAt: current.scheduledAt!.toISOString(),
        },
      })
      return { row }
    })
    if ('clash' in result) return reply.code(409).send({ error: clashMessage(result.clash!) })
    if ('started' in result) return reply.code(409).send({ error: campaignLockedMessage('pending', 'editar') })
    return result.row
  })

  // Cancel a scheduled campaign (same status guard as the edit and the worker's claim).
  app.post('/api/admin/loyalty/campaigns/:id/cancel', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const tenantId = request.tenant.id
    const result = await db.transaction(async (tx) => {
      const [row] = await tx.update(loyaltyCampaigns).set({ status: 'cancelled', cancelledAt: new Date(), cancelledBy: request.user.id, cancelReason: 'owner' })
        .where(and(eq(loyaltyCampaigns.id, id), eq(loyaltyCampaigns.tenantId, tenantId), eq(loyaltyCampaigns.status, 'scheduled'))).returning()
      if (!row) return null
      await tx.insert(auditLog).values({
        tenantId, userId: request.user.id, eventType: 'loyalty_campaign_cancelled', entityType: 'loyalty_campaign', entityId: id,
        payload: { programId: row.programId, scheduledAt: row.scheduledAt?.toISOString() ?? null },
      })
      return row
    })
    if (result) return result
    const existing = await db.query.loyaltyCampaigns.findFirst({ where: (c, { eq, and }) => and(eq(c.id, id), eq(c.tenantId, tenantId)), columns: { status: true } })
    if (!existing) return reply.code(404).send({ error: 'Campaña no encontrada' })
    return reply.code(409).send({ error: campaignLockedMessage(existing.status, 'cancelar') })
  })

  // How many cards a campaign of this program would reach now (shown before sending).
  app.get('/api/admin/loyalty/campaigns/audience', { preHandler: requirePermission('loyalty.manage') }, async (request, reply) => {
    const { program: programId } = request.query as { program?: string }
    const programs = await db.query.loyaltyPrograms.findMany({ where: (p, { eq }) => eq(p.tenantId, request.tenant.id), columns: { id: true } })
    const program = programId ? programs.find((p) => p.id === programId) : programs.length === 1 ? programs[0] : undefined
    if (!program) return reply.code(409).send({ error: 'Especifica el programa' })
    return countReachable(program.id)
  })
}
