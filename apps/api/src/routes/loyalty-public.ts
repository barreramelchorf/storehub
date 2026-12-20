/**
 * Public loyalty routes (no auth, tenant resolved by host).
 *  - GET  /api/public/loyalty/enroll           → program info for the signup page
 *  - POST /api/public/loyalty/enroll           → create a card, return wallet links
 *  - GET  /api/public/loyalty/card/:id/apple.pkpass  → signed .pkpass download
 *  - GET  /api/public/loyalty/card/:id/google        → redirect to Google save URL
 */
import { warnIfSlow } from '../lib/slow-log.js'
import type { FastifyInstance } from 'fastify'
import crypto from 'node:crypto'
import { db, loyaltyCards, loyaltyPrograms, loyaltyRecoveryTokens, loyaltyTransactions } from '@storehub/db'
import { eq, and, gt, desc, isNull, ne, sql } from 'drizzle-orm'
import { loyaltyAddonsOf, cardTypeAllowed, type LoyaltyAddons, loyaltyEnrollSchema, loyaltyRecoverRequestSchema, loyaltyRecoverCompleteSchema, missingCardData, allowsPublicEnrollment, cardTypeOf, cashbackConfigOf, formatPercentBp, couponConfigOf, couponExpiry, couponClosedReason, couponState, formatShortDate,
  discountConfigOf, discountText, discountExpired, validityExpiry, validityEnded, cardDeliveryProblem, resolveNearby, validHexColor } from '@storehub/schemas'
import { ENROLL_IP_LIMIT, RECOVER_IP_LIMIT } from '../lib/rate-limits.js'
import { duplicateAction, welcomePointsFor, shouldSendRecovery } from '../lib/loyalty/enroll-logic.js'
import { buildApplePass } from '../lib/loyalty/apple-pass.js'
import { PLACEHOLDER_PNG } from '../lib/loyalty/apple-pass.js'
import { buildGoogleSaveUrl } from '../lib/loyalty/google-pass.js'
import { buildPassData, type CardRow } from '../lib/loyalty/pass-builder.js'
import { insertCard, CardRefused } from '../lib/loyalty/create-card.js'
import { isAppleConfigured, isGoogleConfigured, getWebServiceBaseUrl } from '../lib/loyalty/config.js'
import { sendLoyaltyRecoveryEmail } from '../lib/email.js'

const TZ = process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City'

/** Coupons handed out by a program (voided cards do not count toward its limit). */
async function issuedCoupons(ex: Pick<typeof db, 'select'>, programId: string): Promise<number> {
  const [row] = await ex.select({ n: sql<number>`count(*)::int` }).from(loyaltyCards).where(and(eq(loyaltyCards.programId, programId), ne(loyaltyCards.status, 'voided')))
  return row?.n ?? 0
}

function loyaltyEnabled(tenantConfig: unknown): boolean {
  const modules = (tenantConfig as { modules?: Record<string, boolean> } | null)?.modules
  return modules?.loyalty === true
}

/**
 * Resolve which program the enrollment targets.
 * - If programId is given, use that specific active program of the tenant.
 * - If not given (legacy links / single-program tenants), fall back to the only
 *   active program — but only when there's exactly one, to avoid ambiguity.
 * Returns null if it can't resolve unambiguously.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// An id from a URL that is not a UUID cannot exist: answer 'not found' instead of letting Postgres reject it.
// D14: a program of a type the store no longer has (types add-on removed) takes no new enrollments.
const openToPublic = (p: { cardType: string | null; typeConfig: unknown }, addons: LoyaltyAddons) =>
  allowsPublicEnrollment(p.cardType, p.typeConfig) && cardTypeAllowed(p.cardType, addons)

// `tenantConfig` null: no add-on gate (card recovery: a customer with balance must still get the pass back).
async function resolveProgram(tenantId: string, tenantConfig: unknown | null, programId?: string) {
  const addons: LoyaltyAddons = tenantConfig === null ? { multiProgram: true, cardTypes: true } : loyaltyAddonsOf(tenantConfig)
  if (programId) {
    if (!UUID_RE.test(programId)) return null
    const found = await db.query.loyaltyPrograms.findFirst({
      where: (p, { eq, and }) => and(eq(p.id, programId), eq(p.tenantId, tenantId), eq(p.active, true)),
    })
    // Gift cards are sold by staff: the public page never enrolls into them.
    return found && openToPublic(found, addons) ? found : null
  }
  // Only programs customers can join by themselves count: a store that adds a gift program keeps its single
  // stamps program resolving from the old links and QR codes (without the program id).
  const active = (await db.query.loyaltyPrograms.findMany({
    where: (p, { eq, and }) => and(eq(p.tenantId, tenantId), eq(p.active, true)),
  })).filter((p) => openToPublic(p, addons))
  return active.length === 1 ? active[0] : null
}

// Imported stamps cards may lack the phone or birth year (asked before handing out the pass). Money cards never ask.
/** Coupon cards: what the customer sees on the recovery page. Empty for other types. */
async function couponViewOf(card: typeof loyaltyCards.$inferSelect) {
  const program = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId), columns: { cardType: true, typeConfig: true } })
  if (cardTypeOf(program?.cardType) === 'discount') {
    return { discount: { text: discountText(discountConfigOf(program?.typeConfig)), expired: discountExpired(card), expiresText: card.expiresAt ? formatShortDate(card.expiresAt, TZ) : null } }
  }
  if (cardTypeOf(program?.cardType) !== 'coupon') return {}
  const cfg = couponConfigOf(program?.typeConfig)
  return { coupon: { description: cfg.description, usesLeft: card.usesLeft ?? 0, state: couponState(card), expiresText: card.expiresAt ? formatShortDate(card.expiresAt, TZ) : null } }
}

async function programTypeOf(card: typeof loyaltyCards.$inferSelect) {
  const program = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId), columns: { cardType: true } })
  return cardTypeOf(program?.cardType)
}

async function missingFor(card: typeof loyaltyCards.$inferSelect) {
  const program = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, card.programId), columns: { cardType: true, typeConfig: true } })
  return allowsPublicEnrollment(program?.cardType, program?.typeConfig) ? missingCardData(card) : { phone: false, birthDate: false }
}

async function toCardRow(id: string): Promise<CardRow | null> {
  if (!UUID_RE.test(id)) return null
  const card = await db.query.loyaltyCards.findFirst({ where: (c, { eq }) => eq(c.id, id) })
  if (!card) return null
  return {
    id: card.id,
    serialNumber: card.serialNumber,
    memberCode: card.memberCode,
    authToken: card.authToken,
    customerName: card.customerName,
    points: card.points,
    programId: card.programId,
  }
}

/**
 * Issue a single-use recovery link (30 min) and email it to the address registered
 * on the card. Throttled per card so nobody can flood a customer's inbox: at most
 * one email every 5 minutes and 3 per hour (see enroll-logic.ts). Returns:
 *  - 'sent'      a new link was created and emailed
 *  - 'throttled' skipped because a link was sent recently (the earlier one still works)
 *  - 'no_email'  the card has no email on file (legacy cards)
 */
async function issueRecoveryEmail(
  tenant: { id: string; slug: string; name: string },
  card: { id: string; customerName: string; customerEmail: string | null },
): Promise<'sent' | 'throttled' | 'no_email'> {
  if (!card.customerEmail) return 'no_email'

  const hourAgo = new Date(Date.now() - 60 * 60 * 1000)
  const recent = await db.select({ createdAt: loyaltyRecoveryTokens.createdAt })
    .from(loyaltyRecoveryTokens)
    // Only email links count: links generated at the counter must not block (or be blocked by) email.
    .where(and(eq(loyaltyRecoveryTokens.cardId, card.id), eq(loyaltyRecoveryTokens.channel, 'email'), gt(loyaltyRecoveryTokens.createdAt, hourAgo)))
    .orderBy(desc(loyaltyRecoveryTokens.createdAt))
  if (!shouldSendRecovery(recent[0]?.createdAt ?? null, recent.length)) return 'throttled'

  const token = crypto.randomBytes(24).toString('hex')
  await db.insert(loyaltyRecoveryTokens).values({
    tenantId: tenant.id,
    cardId: card.id,
    token,
    expiresAt: new Date(Date.now() + 30 * 60 * 1000), // 30 min
  })
  const recoveryUrl = `${getWebServiceBaseUrl()}/t/${tenant.slug}/loyalty/recover/${token}`
  await sendLoyaltyRecoveryEmail({
    to: card.customerEmail,
    customerName: card.customerName,
    tenantName: tenant.name,
    recoveryUrl,
  }).catch(() => {})
  return 'sent'
}

export async function loyaltyPublicRoutes(app: FastifyInstance) {
  // Program info for the enrollment page (optionally for a specific program)
  app.get('/api/public/loyalty/enroll', async (request, reply) => {
    if (!loyaltyEnabled(request.tenant.config)) {
      return reply.code(404).send({ error: 'Programa de lealtad no disponible' })
    }
    const { program: programId } = request.query as { program?: string }
    const program = await resolveProgram(request.tenant.id, request.tenant.config, programId)
    if (!program) {
      // Could not resolve: either no program, or multiple and none specified.
      return reply.code(404).send({ error: 'Programa de lealtad no disponible', needsProgram: true })
    }
    // Option C: program branding wins, inherit tenant store branding when unset.
    const pb = (program.branding ?? {}) as Record<string, string>
    const tb = ((request.tenant.config as any)?.branding ?? {}) as Record<string, string>
    return {
      programId: program.id,
      programName: program.name,
      cardType: cardTypeOf(program.cardType),
      // Cashback and coupon programs show their rule instead of a prize goal.
      highlight: cardTypeOf(program.cardType) === 'cashback' ? `💰 Gana ${formatPercentBp(cashbackConfigOf(program.typeConfig).percentBp)} de cashback en cada compra`
        : cardTypeOf(program.cardType) === 'coupon' ? `🎟 ${couponConfigOf(program.typeConfig).description}`
        : cardTypeOf(program.cardType) === 'discount' ? `🏷 ${discountText(discountConfigOf(program.typeConfig))}` : null,
      // A coupon promotion that ended or ran out of coupons: the page says so instead of showing the form.
      closedReason: cardTypeOf(program.cardType) === 'coupon'
        ? couponClosedReason(couponConfigOf(program.typeConfig), await issuedCoupons(db, program.id), new Date(), TZ)
        : cardTypeOf(program.cardType) === 'discount' && validityEnded(discountConfigOf(program.typeConfig).validity, new Date(), TZ) ? 'Esta promoción ya terminó.' : null,
      rewardDescription: program.rewardDescription,
      rewardThreshold: program.rewardThreshold,
      // "Cerca del local" is on for this program: the page shows the one-line transparency note (NEARBY_PRIVACY_NOTE).
      nearbyEnabled: resolveNearby(program.notifications).enabled,
      branding: {
        bgColor: validHexColor(pb.bgColor) ?? validHexColor(tb.primaryColor) ?? undefined,
        fgColor: validHexColor(pb.fgColor) ?? undefined,
        labelColor: validHexColor(pb.labelColor) ?? validHexColor(tb.secondaryColor) ?? undefined,
        logoUrl: pb.logoUrl ?? tb.logoUrl,
      },
      businessName: request.tenant.name,
    }
  })

  // List active programs of the tenant (for pickers / multi-program UIs).
  app.get('/api/public/loyalty/programs', async (request, reply) => {
    if (!loyaltyEnabled(request.tenant.config)) {
      return reply.code(404).send({ error: 'Programa de lealtad no disponible' })
    }
    const programs = (await db.query.loyaltyPrograms.findMany({
      where: (p, { eq, and }) => and(eq(p.tenantId, request.tenant.id), eq(p.active, true)),
      columns: { id: true, name: true, rewardDescription: true, rewardThreshold: true, cardType: true, typeConfig: true },
    })).filter((p) => openToPublic(p, loyaltyAddonsOf(request.tenant.config))).map(({ cardType: _t, typeConfig: _c, ...p }) => p)
    return { programs, businessName: request.tenant.name }
  })

  // Self-enrollment: create a card, return wallet links
  app.post('/api/public/loyalty/enroll', { config: { rateLimit: ENROLL_IP_LIMIT } }, async (request, reply) => {
    if (!loyaltyEnabled(request.tenant.config)) {
      return reply.code(404).send({ error: 'Programa de lealtad no disponible' })
    }

    const parsed = loyaltyEnrollSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    }
    const { customerName, customerEmail, customerPhone, birthDate, programId } = parsed.data

    const program = await resolveProgram(request.tenant.id, request.tenant.config, programId)
    if (!program) {
      return reply.code(404).send({ error: 'Programa de lealtad no disponible', needsProgram: true })
    }

    const email = customerEmail.trim().toLowerCase()

    // Duplicate detection: one card per email PER PROGRAM and one per phone PER
    // PROGRAM. Voided cards don't count (a revoked card can register again), but
    // BLOCKED cards do: a banned customer can't come back with the same email/phone.
    const byEmail = await db.query.loyaltyCards.findFirst({
      where: (c, { eq, ne, and, sql }) => and(
        eq(c.programId, program.id),
        ne(c.status, 'voided'),
        sql`lower(${c.customerEmail}) = ${email}`,
      ),
    })
    // customerPhone is already normalized to 10 digits; compare against the last
    // 10 digits of the stored value so legacy free-format numbers also match.
    const byPhone = byEmail ? undefined : await db.query.loyaltyCards.findFirst({
      where: (c, { eq, ne, and, sql }) => and(
        eq(c.programId, program.id),
        ne(c.status, 'voided'),
        sql`right(regexp_replace(coalesce(${c.customerPhone}, ''), '[^0-9]', '', 'g'), 10) = ${customerPhone}`,
      ),
    })
    const existing = byEmail ?? byPhone
    const action = duplicateAction(existing?.status)

    if (action === 'reject') {
      // Neutral message: don't reveal that the customer was blocked.
      return reply.code(403).send({ error: 'No fue posible completar tu registro. Contacta al negocio.' })
    }

    if (action === 'recover' && existing) {
      // On a match we DO NOT create a new card: we send a single-use recovery link
      // to the email registered on the existing card, so only its owner can get it.
      // Throttled sends are silent (an earlier link is still valid).
      const outcome = await issueRecoveryEmail(request.tenant, existing)
      if (outcome === 'no_email') {
        // Legacy cards may lack an email; without it there's nowhere to send recovery.
        return reply.code(409).send({ error: 'Ese celular ya tiene una tarjeta. Pide ayuda en el negocio para recuperarla.' })
      }
      return reply.code(200).send({ recovery: true, matchedBy: byEmail ? 'email' : 'phone' })
    }

    // New card. If this person already had a (now voided) card in this program,
    // don't hand out the welcome points a second time.
    const priorRevoked = await db.query.loyaltyCards.findFirst({
      where: (c, { eq, and, or, sql }) => and(
        eq(c.programId, program.id),
        eq(c.status, 'voided'),
        or(
          sql`lower(${c.customerEmail}) = ${email}`,
          sql`right(regexp_replace(coalesce(${c.customerPhone}, ''), '[^0-9]', '', 'g'), 10) = ${customerPhone}`,
        ),
      ),
      columns: { id: true },
    })

    const welcome = welcomePointsFor(program.welcomePoints ?? 0, !!priorRevoked)

    // Coupons: the program row is locked while counting and inserting (insertCard runs the check in its transaction), so
    // two registrations at the same time cannot go over the program's limit; the expiry is fixed on the card when issued.
    const isCoupon = cardTypeOf(program.cardType) === 'coupon'
    const couponCfg = isCoupon ? couponConfigOf(program.typeConfig) : null
    const discountCfg = cardTypeOf(program.cardType) === 'discount' ? discountConfigOf(program.typeConfig) : null
    if (discountCfg && validityEnded(discountCfg.validity, new Date(), TZ)) return reply.code(409).send({ error: 'Esta promoción ya terminó.' })
    let card: typeof loyaltyCards.$inferSelect | undefined
    let closed: string | null = null
    try {
      card = await insertCard({
        tenantId: request.tenant.id,
        programId: program.id,
        customerName,
        customerEmail: email,
        customerPhone,
        birthDate: birthDate && birthDate !== '' ? birthDate : null,
        points: welcome,
        totalVisits: welcome > 0 ? 1 : 0,
        ...(couponCfg ? { usesLeft: couponCfg.uses, expiresAt: couponExpiry(couponCfg, new Date(), TZ) } : {}),
        ...(discountCfg ? { expiresAt: validityExpiry(discountCfg.validity, new Date(), TZ) } : {}),
      }, couponCfg ? async (tx) => {
        await tx.select({ id: loyaltyPrograms.id }).from(loyaltyPrograms).where(eq(loyaltyPrograms.id, program.id)).for('update')
        return couponClosedReason(couponCfg, await issuedCoupons(tx, program.id), new Date(), TZ)
      } : undefined)
    } catch (err) {
      if (!(err instanceof CardRefused)) throw err
      closed = err.message
    }

    if (closed || !card) return reply.code(409).send({ error: closed ?? 'No fue posible completar tu registro.' })

    // Record welcome points as an auditable 'earn' transaction.
    if (welcome > 0) {
      await db.insert(loyaltyTransactions).values({
        tenantId: request.tenant.id,
        cardId: card.id,
        type: 'earn',
        points: welcome,
        balanceAfter: welcome,
        note: 'Puntos de bienvenida (registro)',
      })
    }

    const base = getWebServiceBaseUrl()
    return reply.code(201).send({
      cardId: card.id,
      appleUrl: isAppleConfigured() ? `${base}/api/public/loyalty/card/${card.id}/apple.pkpass` : null,
      googleUrl: isGoogleConfigured() ? `${base}/api/public/loyalty/card/${card.id}/google` : null,
    })
  })

  // Quick recovery request from the enrollment page: the customer gives EITHER the
  // email OR the phone they registered with. The response is ALWAYS the same generic
  // one (OWASP: don't reveal whether an account exists) and the email is sent in the
  // background so response time doesn't leak it either. Only ACTIVE cards are
  // recoverable; blocked/voided ones silently get nothing.
  app.post('/api/public/loyalty/recover', { config: { rateLimit: RECOVER_IP_LIMIT } }, async (request, reply) => {
    if (!loyaltyEnabled(request.tenant.config)) {
      return reply.code(404).send({ error: 'Programa de lealtad no disponible' })
    }
    const parsed = loyaltyRecoverRequestSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.errors[0]?.message ?? 'Datos inválidos' })
    }
    const { email, phone, programId } = parsed.data
    const program = await resolveProgram(request.tenant.id, null, programId)
    if (!program) {
      return reply.code(404).send({ error: 'Programa de lealtad no disponible', needsProgram: true })
    }

    const normalizedEmail = email?.trim().toLowerCase()
    const card = await db.query.loyaltyCards.findFirst({
      where: (c, { eq, and, or, sql }) => {
        const matches = []
        if (normalizedEmail) matches.push(sql`lower(${c.customerEmail}) = ${normalizedEmail}`)
        if (phone) matches.push(sql`right(regexp_replace(coalesce(${c.customerPhone}, ''), '[^0-9]', '', 'g'), 10) = ${phone}`)
        return and(eq(c.programId, program.id), eq(c.status, 'active'), or(...matches))
      },
    })

    // A used/expired coupon or an expired discount is not sent again (its pass is already voided/expired on the phone).
    // The answer is the same either way: this endpoint never tells whether a card exists.
    if (card && !cardDeliveryProblem(card, program.cardType, { timeZone: process.env.BUSINESS_TIMEZONE })) {
      const tenant = { id: request.tenant.id, slug: request.tenant.slug, name: request.tenant.name }
      void issueRecoveryEmail(tenant, card).catch((err) => request.log.error({ err }, 'recovery email failed'))
    }
    return reply.send({ ok: true })
  })

  // Validate a recovery link WITHOUT spending it. Email scanners and browser
  // prefetch follow links with GET, so GET must be inert: it only tells the page
  // who the card belongs to. The token is spent by the POST below (button click).
  app.get('/api/public/loyalty/recover/:token', async (request, reply) => {
    const { token } = request.params as { token: string }
    const row = await db.query.loyaltyRecoveryTokens.findFirst({
      where: (t, { eq, and }) => and(eq(t.token, token), eq(t.tenantId, request.tenant.id)),
    })
    if (!row) return reply.code(404).send({ error: 'Enlace inválido' })
    if (row.usedAt) return reply.code(410).send({ error: 'Este enlace ya fue usado' })
    if (row.expiresAt.getTime() < Date.now()) return reply.code(410).send({ error: 'Este enlace expiró' })

    const card = await db.query.loyaltyCards.findFirst({ where: (c, { eq }) => eq(c.id, row.cardId), with: { program: { columns: { cardType: true } } } })
    if (!card) return reply.code(404).send({ error: 'Tarjeta no encontrada' })
    // Same rule as "Entregar tarjeta" (cardDeliveryProblem): a link made before the coupon was used does not hand out a dead pass.
    const undeliverable = cardDeliveryProblem(card, card.program?.cardType, { timeZone: process.env.BUSINESS_TIMEZONE })
    if (undeliverable) return reply.code(410).send({ error: undeliverable.customer })

    // Only the first name (a greeting) and what the card is missing: imported cards may lack
    // the phone or the birth year, asked for before handing out the pass.
    // Gift cards sold at the counter carry no phone or birth date and never ask for them.
    const missing = await missingFor(card)
    return reply.send({
      customerName: card.customerName.split(' ')[0],
      cardType: (await programTypeOf(card)),
      missing,
      // Known month/day of a birthday without year, so the page can say which date we have.
      ...(missing.birthDate && card.birthDate ? { birthMonthDay: String(card.birthDate).slice(5, 10) } : {}),
    })
  })

  // Spend the recovery link and return the EXISTING card's wallet links. The claim
  // is atomic (UPDATE ... WHERE used_at IS NULL AND not expired), so two concurrent
  // clicks can't both succeed.
  app.post('/api/public/loyalty/recover/:token', async (request, reply) => {
    const { token } = request.params as { token: string }
    const row = await db.query.loyaltyRecoveryTokens.findFirst({
      where: (t, { eq, and }) => and(eq(t.token, token), eq(t.tenantId, request.tenant.id)),
    })
    if (!row) return reply.code(404).send({ error: 'Enlace inválido' })
    if (row.usedAt) return reply.code(410).send({ error: 'Este enlace ya fue usado' })
    if (row.expiresAt.getTime() < Date.now()) return reply.code(410).send({ error: 'Este enlace expiró' })

    // Check the card BEFORE spending the token, so an unusable card doesn't burn it.
    const card = await db.query.loyaltyCards.findFirst({ where: (c, { eq }) => eq(c.id, row.cardId), with: { program: { columns: { cardType: true } } } })
    if (!card) return reply.code(404).send({ error: 'Tarjeta no encontrada' })
    // Same rule as "Entregar tarjeta" (cardDeliveryProblem): a link made before the coupon was used does not hand out a dead pass.
    const undeliverable = cardDeliveryProblem(card, card.program?.cardType, { timeZone: process.env.BUSINESS_TIMEZONE })
    if (undeliverable) return reply.code(410).send({ error: undeliverable.customer })

    // Missing data (imported cards): validated BEFORE spending the token, so a typo doesn't
    // burn the link. Only possible here: the link proves the person owns the card's email.
    const body = loyaltyRecoverCompleteSchema.safeParse(request.body ?? {})
    if (!body.success) return reply.code(400).send({ error: body.error.errors[0]?.message ?? 'Datos inválidos' })
    const missing = await missingFor(card)
    const patch: Partial<typeof loyaltyCards.$inferInsert> = {}
    if (missing.phone) {
      if (!body.data.customerPhone) return reply.code(400).send({ error: 'Escribe tu celular', field: 'customerPhone' })
      // One card per phone per program (same rule as enrollment; voided cards don't count).
      const taken = await db.query.loyaltyCards.findFirst({
        where: (c, { eq, ne, and, sql }) => and(
          eq(c.programId, card.programId), ne(c.id, card.id), ne(c.status, 'voided'),
          sql`right(regexp_replace(coalesce(${c.customerPhone}, ''), '[^0-9]', '', 'g'), 10) = ${body.data.customerPhone}`,
        ),
        columns: { id: true },
      })
      if (taken) return reply.code(409).send({ error: 'Ese celular ya está en otra tarjeta. Pide ayuda en el negocio.', field: 'customerPhone' })
      patch.customerPhone = body.data.customerPhone
    }
    if (missing.birthDate) {
      if (!body.data.birthDate) return reply.code(400).send({ error: 'Escribe tu fecha de nacimiento completa', field: 'birthDate' })
      patch.birthDate = body.data.birthDate
      patch.birthYearUnknown = false
    }

    const [claimed] = await db.update(loyaltyRecoveryTokens)
      .set({ usedAt: new Date() })
      .where(and(eq(loyaltyRecoveryTokens.id, row.id), isNull(loyaltyRecoveryTokens.usedAt), gt(loyaltyRecoveryTokens.expiresAt, new Date())))
      .returning({ id: loyaltyRecoveryTokens.id })
    if (!claimed) return reply.code(410).send({ error: 'Este enlace ya fue usado o expiró' })
    if (Object.keys(patch).length > 0) await db.update(loyaltyCards).set(patch).where(eq(loyaltyCards.id, card.id))

    const base = getWebServiceBaseUrl()
    return reply.send({
      customerName: card.customerName,
      points: card.points,
      cardType: (await programTypeOf(card)),
      balanceCents: card.balanceCents,
      ...(await couponViewOf(card)),
      appleUrl: isAppleConfigured() ? `${base}/api/public/loyalty/card/${card.id}/apple.pkpass` : null,
      googleUrl: isGoogleConfigured() ? `${base}/api/public/loyalty/card/${card.id}/google` : null,
    })
  })
}

/**
 * Pass download routes — NOT tenant-scoped. These are opened directly by the
 * browser ("Add to Wallet") against the platform domain, so there's no
 * x-tenant-slug header. The tenant is implied by the card id itself, so we
 * resolve everything from the card without needing resolveTenant.
 */
export async function loyaltyPassRoutes(app: FastifyInstance) {
  // Apple .pkpass download
  app.get('/api/public/loyalty/card/:id/apple.pkpass', async (request, reply) => {
    if (!isAppleConfigured()) return reply.code(503).send({ error: 'Apple Wallet no configurado' })
    const { id } = request.params as { id: string }
    const cardRow = await toCardRow(id)
    if (!cardRow) return reply.code(404).send({ error: 'Tarjeta no encontrada' })

    const data = await buildPassData(cardRow)
    const buffer = await warnIfSlow(request.log, 'apple.pkpass', { cardId: id }, () => buildApplePass(data))
    reply
      .header('Content-Type', 'application/vnd.apple.pkpass')
      .header('Content-Disposition', `attachment; filename="${cardRow.serialNumber}.pkpass"`)
    return reply.send(buffer)
  })

  // Default logo for Google classes of programs without a logo (Google requires one)
  // Stamp grid for Google Wallet's per-card hero image (Google downloads it by URL).
  // Rendered from the program's current colors/threshold; `?v=` in the URL only busts caches.
  app.get('/api/public/loyalty/default-logo.png', async (_request, reply) => {
    return reply.header('Content-Type', 'image/png').header('Cache-Control', 'public, max-age=86400').send(PLACEHOLDER_PNG)
  })

  // Google save redirect
  app.get('/api/public/loyalty/card/:id/google', async (request, reply) => {
    if (!isGoogleConfigured()) return reply.code(503).send({ error: 'Google Wallet no configurado' })
    const { id } = request.params as { id: string }
    const cardRow = await toCardRow(id)
    if (!cardRow) return reply.code(404).send({ error: 'Tarjeta no encontrada' })

    // From now on Android may have this card: campaigns and notices include it on Google (see install-state.ts).
    // Recorded before building the link, so even if Google fails right now the card is not left out later.
    await db.update(loyaltyCards).set({ googleLinkOpenedAt: sql`coalesce(${loyaltyCards.googleLinkOpenedAt}, now())` })
      .where(eq(loyaltyCards.id, id))
    const data = await buildPassData(cardRow)
    const url = await warnIfSlow(request.log, 'google.save', { cardId: id }, () => buildGoogleSaveUrl(data, cardRow.programId))
    return reply.redirect(url)
  })
}
