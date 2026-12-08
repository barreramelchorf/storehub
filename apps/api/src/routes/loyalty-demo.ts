/**
 * Landing demo routes (.kiro/specs/landing.md). Public, NOT tenant-scoped: they always act on the demo store, never on
 * a store chosen by the request.
 *  - GET  /api/public/demo/config                → is the demo available, goal and prize
 *  - POST /api/public/demo/cards                 → create a 24 h demo card (name only), returns the browser token
 *  - GET  /api/public/demo/cards/:id             → state of the card (stamps, installed on the phone, time left)
 *  - POST /api/public/demo/cards/:id/visit       → "Simular una visita" (a stamp + the notification)
 *  - POST /api/public/demo/cards/:id/win         → "Ganar mi premio" (fills the card up to the goal, ONE prize notice)
 *  - POST /api/public/demo/cards/:id/redeem      → "Canjear premio"
 *  - POST /api/public/demo/cards/:id/notice      → simulated birthday / "Te extrañamos" / example offer notice (no real data)
 *
 * Safety (every card route): the card must have demo_expires_at set AND belong to the demo store AND the request must
 * carry the token given when the card was created (x-demo-token; only its SHA-256 is stored). Anything else is a 404,
 * so the routes can never move stamps of a real card. Stamps and prizes use the same addStamp / redeemPrize as the
 * scanner; the one-stamp-per-day rule is simply not asked here (a per-card gap and a lifetime cap replace it).
 * Visitor names are never logged.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { db, loyaltyCards, loyaltyTransactions, applePassRegistrations, auditLog } from '@storehub/db'
import { renderNotification, resolveNotifications } from '@storehub/schemas'
import { and, desc, eq, isNotNull, sql } from 'drizzle-orm'
import { addStamp, redeemPrize } from '../lib/loyalty/movements.js'
import { insertCard } from '../lib/loyalty/create-card.js'
import { createDemoLoader } from '../lib/loyalty/demo-loader.js'
import { pushDispatcher, sendCardUpdate } from '../lib/loyalty/push-dispatcher.js'
import { renderCampaignMessage } from '../lib/loyalty/campaigns.js'
import { isAppleConfigured, isGoogleConfigured, getWebServiceBaseUrl } from '../lib/loyalty/config.js'
import { DEMO_ACTION_RATE, DEMO_CREATE_RATE, DEMO_STATUS_RATE } from '../lib/rate-limits.js'
import {
  DEMO_MAX_CREATED_PER_HOUR, DEMO_MAX_LIVE_CARDS, DEMO_MAX_NOTICES_PER_CARD, DEMO_MAX_OFFERS, DEMO_MAX_PRIZES, DEMO_MAX_REDEEMS, DEMO_OFFERS, DEMO_TTL_MS,
  androidMaySkipSound, canRedeem, canSendNotice, canStamp, canWin, cleanDemoName, demoInstallState, demoMaxEarned, demoOverloaded, demoTenantSlug,
  demoTokenMatches, hashDemoToken, isDemoExpired, minutesLeft, newDemoToken, soundsLeft, winAmount,
  type DemoNoticeKind, type SimulatedKind,
} from '../lib/loyalty/demo-logic.js'

type Card = typeof loyaltyCards.$inferSelect
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const createSchema = z.object({ name: z.unknown() })
const redeemSchema = z.object({ requestId: z.string().uuid() })
const winSchema = redeemSchema
const noticeSchema = z.object({ kind: z.enum(['birthday', 'inactive', 'offer']), requestId: z.string().uuid() })

let demoLog: { warn: (msg: string) => void } = { warn: (m) => console.warn(m) }
const cacheMs = Number(process.env.DEMO_CACHE_MS)
/**
 * The demo store, its program and its system user, cached for a few seconds (DEMO_CACHE_MS, default 10 s). Null unless
 * everything is in place; the reason is logged once (lib/loyalty/demo-loader.ts).
 */
const demoLoader = createDemoLoader({
  slug: demoTenantSlug,
  findTenant: (slug) => db.query.tenants.findFirst({ where: (t, { eq }) => eq(t.slug, slug) }),
  findActivePrograms: (tenantId) => db.query.loyaltyPrograms.findMany({ where: (p, { eq, and }) => and(eq(p.tenantId, tenantId), eq(p.active, true)) }),
  findSystemUserId: async (tenantId, email) => (await db.query.users.findFirst({ where: (u, { eq, and }) => and(eq(u.tenantId, tenantId), eq(u.email, email)) }))?.id,
  log: { warn: (m) => demoLog.warn(m) },
  ttlMs: Number.isFinite(cacheMs) && cacheMs >= 0 && process.env.DEMO_CACHE_MS ? cacheMs : 10_000,
})
export const loadDemo = () => demoLoader.load()
type Demo = NonNullable<Awaited<ReturnType<typeof loadDemo>>>

function token(request: FastifyRequest): string | undefined {
  const h = request.headers['x-demo-token']
  return typeof h === 'string' ? h : undefined
}

const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'Tarjeta no encontrada' })
const GONE_BODY = { error: 'Tu tarjeta de prueba ya caducó. Crea otra para seguir probando.', expired: true }
const gone = (reply: FastifyReply) => reply.code(410).send(GONE_BODY)
const busy = (reply: FastifyReply) => reply.code(429).send({ error: 'La demo está muy concurrida. Intenta de nuevo en un minuto.' })
const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: 'La demo no está disponible por ahora.' })

/** A demo card of the demo store, or null. Does not check the token or the expiry. */
function isDemoCardOf(card: Card | undefined | null, demo: Demo): card is Card {
  return !!card && card.tenantId === demo.tenant.id && card.demoExpiresAt !== null
}

async function movementCounts(ex: Pick<typeof db, 'select'>, cardId: string) {
  const [row] = await ex.select({
    // Points earned by the system user (visits and "Ganar mi premio"); redemptions are not subtracted: it is a lifetime cap.
    earned: sql<number>`(coalesce(sum(${loyaltyTransactions.points}) filter (where ${loyaltyTransactions.type} = 'earn' and ${loyaltyTransactions.performedBy} is not null), 0))::int`,
    redeems: sql<number>`(count(*) filter (where ${loyaltyTransactions.type} = 'redeem'))::int`,
  }).from(loyaltyTransactions).where(eq(loyaltyTransactions.cardId, cardId))
  return { earned: row?.earned ?? 0, redeems: row?.redeems ?? 0 }
}

// Every notice the demo sends is one audit_log row (event_type 'demo_notice', payload { kind, variant?, requestId? }). The worker
// never reads these rows (no loyalty_notice_log), the 24 h cleanup already deletes the audit rows of the card, and no text is
// stored (it carries the name). They give: the notices already sent (sound count, caps, "once" flags), the offer rotation and the
// requestId of retried taps. They are written in the same transaction that locks the card row, so two taps never cross.
const noticeRows = (cardId: string) => and(eq(auditLog.entityType, 'loyalty_card'), eq(auditLog.entityId, cardId), eq(auditLog.eventType, 'demo_notice'))
const kindOf = (k: DemoNoticeKind) => sql`${auditLog.payload}->>'kind' = ${k}`

async function noticeCounts(ex: Pick<typeof db, 'select'>, cardId: string) {
  const day = new Date(Date.now() - 24 * 3600_000).toISOString()
  const [row] = await ex.select({
    total: sql<number>`count(*)::int`,
    birthday: sql<number>`(count(*) filter (where ${kindOf('birthday')}))::int`,
    inactive: sql<number>`(count(*) filter (where ${kindOf('inactive')}))::int`,
    offer: sql<number>`(count(*) filter (where ${kindOf('offer')}))::int`,
    last24h: sql<number>`(count(*) filter (where ${auditLog.createdAt} > ${day}::timestamp))::int`,
  }).from(auditLog).where(noticeRows(cardId))
  // Typed select so the timestamp comes back as a real Date.
  const [last] = await ex.select({ createdAt: auditLog.createdAt }).from(auditLog).where(noticeRows(cardId)).orderBy(desc(auditLog.createdAt)).limit(1)
  return { noticesTotal: row?.total ?? 0, birthday: row?.birthday ?? 0, inactive: row?.inactive ?? 0, offer: row?.offer ?? 0, last24h: row?.last24h ?? 0, lastNoticeAt: last?.createdAt ?? null }
}

async function recordNotice(tx: Tx, demo: Demo, cardId: string, kind: DemoNoticeKind, extra: { variant?: number; requestId?: string } = {}) {
  await tx.insert(auditLog).values({
    tenantId: demo.tenant.id, userId: demo.systemUserId, eventType: 'demo_notice', entityType: 'loyalty_card', entityId: cardId,
    payload: { kind, ...(extra.variant !== undefined ? { variant: extra.variant } : {}), ...(extra.requestId ? { requestId: extra.requestId } : {}) },
  })
}

/** A tap already answered (same requestId on this card): the first answer is repeated and nothing is sent again. */
async function alreadyDone(tx: Tx, cardId: string, requestId: string): Promise<boolean> {
  const [row] = await tx.select({ id: auditLog.id }).from(auditLog).where(and(noticeRows(cardId), sql`${auditLog.payload}->>'requestId' = ${requestId}`)).limit(1)
  return !!row
}

/** Cards created plus notices sent in the last minute, across all visitors (the site-wide load of the demo: each notice makes the phone pull the pass again). */
async function actionsLastMinute(tenantId: string): Promise<number> {
  const since = new Date(Date.now() - 60_000).toISOString()
  const [r] = await db.select({
    cards: sql<number>`(select count(*) from loyalty_cards where tenant_id = ${tenantId} and created_at > ${since}::timestamp)::int`,
    notices: sql<number>`(select count(*) from audit_log where tenant_id = ${tenantId} and event_type = 'demo_notice' and created_at > ${since}::timestamp)::int`,
  }).from(sql`(select 1) as one`)
  return (r?.cards ?? 0) + (r?.notices ?? 0)
}

async function installOf(ex: Pick<typeof db, 'select'>, card: Card) {
  const [reg] = await ex.select({ n: sql<number>`count(*)::int` }).from(applePassRegistrations).where(eq(applePassRegistrations.cardId, card.id))
  return demoInstallState({ appleDevices: reg?.n ?? 0, googleLinkOpened: card.googleLinkOpenedAt !== null, googleHasUsers: card.googleHasUsers })
}

async function cardView(card: Card, demo: Demo, ex: Pick<typeof db, 'select'> = db) {
  const goal = demo.program.rewardThreshold as number
  const ppv = demo.program.pointsPerVisit || 1
  // One after another: inside a transaction everything goes through its single connection.
  const counts = await movementCounts(ex, card.id)
  const notices = await noticeCounts(ex, card.id)
  const install = await installOf(ex, card)
  const prizeReady = card.points >= goal
  const room = notices.noticesTotal < DEMO_MAX_NOTICES_PER_CARD
  const settings = resolveNotifications(demo.program.notifications)
  return {
    cardId: card.id,
    points: card.points,
    goal,
    prizeReady,
    /** Prizes earned and not redeemed yet. */
    prizes: Math.floor(card.points / goal),
    rewardDescription: demo.program.rewardDescription,
    canVisit: !prizeReady && room && counts.earned + ppv <= demoMaxEarned(goal),
    /** "Ganar mi premio" fills up to the next multiple of the goal; this is how many stamps it would add. */
    winAdd: winAmount(card.points, goal),
    canWin: room && counts.earned + winAmount(card.points, goal) <= demoMaxEarned(goal),
    canRedeem: prizeReady && canRedeem(counts.redeems),
    stampsLeft: Math.max(0, demoMaxEarned(goal) - counts.earned),
    prizesLeft: Math.max(0, DEMO_MAX_PRIZES - Math.floor(counts.earned / goal)),
    redeemsLeft: Math.max(0, DEMO_MAX_REDEEMS - counts.redeems),
    installed: install.installed,
    iphone: install.iphone,
    android: install.android,
    /** Simulated notices: once flags, offers left, and the days of the program's "Te extrañamos" (shown in the page). */
    notices: {
      birthday: { used: notices.birthday > 0, canSend: room && notices.birthday === 0 },
      inactive: { used: notices.inactive > 0, canSend: room && notices.inactive === 0, days: settings.inactive.days },
      offer: { sent: notices.offer, left: Math.max(0, DEMO_MAX_OFFERS - notices.offer), canSend: room && notices.offer < DEMO_MAX_OFFERS },
    },
    /** Notices already sent to this card in the last 24 h and the ones with sound Google still allows today (Android only shows it). */
    noticesLast24h: notices.last24h,
    soundsLeft: soundsLeft(notices.last24h),
    androidMaySkipSound: androidMaySkipSound(notices.last24h),
    expiresAt: card.demoExpiresAt,
    minutesLeft: card.demoExpiresAt ? minutesLeft(card.demoExpiresAt) : 0,
    // Wallet links, so a second device (the phone opening the page from the QR) can add this same card.
    ...walletLinks(card.id),
  }
}

function walletLinks(cardId: string) {
  const base = getWebServiceBaseUrl()
  return {
    appleUrl: isAppleConfigured() ? `${base}/api/public/loyalty/card/${cardId}/apple.pkpass` : null,
    googleUrl: isGoogleConfigured() ? `${base}/api/public/loyalty/card/${cardId}/google` : null,
  }
}

export async function loyaltyDemoRoutes(app: FastifyInstance) {
  demoLog = app.log
  // At startup, so a missing seed shows up in the log right away (and once), not only when a visitor arrives.
  void loadDemo().catch((err) => app.log.error({ err }, '[demo] no se pudo revisar la tienda demo'))
  app.get('/api/public/demo/config', { config: { rateLimit: DEMO_STATUS_RATE } }, async (_request, reply) => {
    const demo = await loadDemo()
    reply.header('Cache-Control', 'no-store')
    if (!demo) return { available: false }
    return {
      available: true,
      businessName: demo.tenant.name,
      goal: demo.program.rewardThreshold,
      rewardDescription: demo.program.rewardDescription,
      ttlHours: DEMO_TTL_MS / 3600_000,
      apple: isAppleConfigured(),
      google: isGoogleConfigured(),
      // What the page needs to draw the card with the same component as the panel preview (PassPreview): the demo store's
      // own look, so the page shows what the visitor's phone shows. Public data of the demo store only.
      programName: demo.program.name,
      programBranding: demo.program.branding ?? {},
      tenantBranding: (demo.tenant.config as { branding?: Record<string, unknown> } | null)?.branding ?? {},
    }
  })

  app.post('/api/public/demo/cards', { config: { rateLimit: DEMO_CREATE_RATE } }, async (request, reply) => {
    const demo = await loadDemo()
    if (!demo) return unavailable(reply)
    const parsed = createSchema.safeParse(request.body)
    const name = parsed.success ? cleanDemoName(parsed.data.name) : null
    if (!name) return reply.code(400).send({ error: 'Escribe tu nombre (hasta 40 letras).' })

    // Global caps, counted in the database so they hold across API replicas.
    const [caps] = await db.select({
      live: sql<number>`(count(*) filter (where ${loyaltyCards.demoExpiresAt} > now() at time zone 'UTC'))::int`,
      lastHour: sql<number>`(count(*) filter (where ${loyaltyCards.createdAt} > (now() at time zone 'UTC') - interval '1 hour'))::int`,
    }).from(loyaltyCards).where(and(eq(loyaltyCards.tenantId, demo.tenant.id), isNotNull(loyaltyCards.demoExpiresAt)))
    if ((caps?.live ?? 0) >= DEMO_MAX_LIVE_CARDS || (caps?.lastHour ?? 0) >= DEMO_MAX_CREATED_PER_HOUR || demoOverloaded(await actionsLastMinute(demo.tenant.id))) {
      return reply.code(429).send({ error: 'La demo está muy concurrida. Intenta de nuevo en unos minutos.' })
    }

    const demoToken = newDemoToken()
    const expiresAt = new Date(Date.now() + DEMO_TTL_MS)
    const card = await insertCard({
      tenantId: demo.tenant.id,
      programId: demo.program.id,
      customerName: name,
      points: 0,
      totalVisits: 0,
      demoExpiresAt: expiresAt,
      demoTokenHash: hashDemoToken(demoToken),
    })
    reply.header('Cache-Control', 'no-store')
    return reply.code(201).send({ ...(await cardView(card, demo)), demoToken })
  })

  /** Format of the id and presence of the token header, before any query. Sends the 404 itself and returns null. */
  function precheck(request: FastifyRequest, reply: FastifyReply): { id: string; token: string } | null {
    const { id } = request.params as { id: string }
    const t = token(request)
    if (!UUID_RE.test(id) || !t || t.length < 20 || t.length > 100) { notFound(reply); return null }
    return { id, token: t }
  }

  /**
   * Proves the card is a demo card of this browser WITHOUT locking it: only after the token matches may a request lock the row
   * (someone who knows an id, which shows in the .pkpass links, must not be able to stall that visitor's requests).
   */
  async function peekCard(reply: FastifyReply, demo: Demo, pre: { id: string; token: string }) {
    const [card] = await db.select().from(loyaltyCards)
      .where(and(eq(loyaltyCards.id, pre.id), eq(loyaltyCards.tenantId, demo.tenant.id), isNotNull(loyaltyCards.demoExpiresAt)))
    if (!isDemoCardOf(card, demo) || !demoTokenMatches(pre.token, card.demoTokenHash)) { notFound(reply); return null }
    if (card.status !== 'active' || isDemoExpired(card.demoExpiresAt)) { gone(reply); return null }
    return card
  }

  /** The card row locked for the movement; null when it vanished, expired or was voided since the peek. */
  async function lockCard(tx: Tx, demo: Demo, id: string) {
    const [card] = await tx.select().from(loyaltyCards)
      .where(and(eq(loyaltyCards.id, id), eq(loyaltyCards.tenantId, demo.tenant.id), isNotNull(loyaltyCards.demoExpiresAt))).for('update')
    if (!isDemoCardOf(card, demo) || card.status !== 'active' || isDemoExpired(card.demoExpiresAt)) return null
    return card
  }

  app.get('/api/public/demo/cards/:id', { config: { rateLimit: DEMO_STATUS_RATE } }, async (request, reply) => {
    const pre = precheck(request, reply)
    if (!pre) return
    const demo = await loadDemo()
    if (!demo) return unavailable(reply)
    const card = await peekCard(reply, demo, pre)
    if (!card) return
    reply.header('Cache-Control', 'no-store')
    return cardView(card, demo)
  })

  const MSG = {
    tooFast: 'Espera unos segundos antes del siguiente aviso.',
    noVisits: 'Ya probaste todas las visitas de esta tarjeta de prueba. Crea otra tarjeta para seguir.',
    noPrizes: 'Ya ganaste los 3 premios que permite esta tarjeta de prueba. Canjea los que tengas o crea otra tarjeta.',
    noNotices: 'Esta tarjeta de prueba ya recibió todos los avisos que permite la demo. Crea otra tarjeta para seguir.',
    notInstalled: 'Agrega la tarjeta a tu celular primero.',
  }

  app.post('/api/public/demo/cards/:id/visit', { config: { rateLimit: DEMO_ACTION_RATE } }, async (request, reply) => {
    const pre = precheck(request, reply)
    if (!pre) return
    const demo = await loadDemo()
    if (!demo) return unavailable(reply)
    if (!(await peekCard(reply, demo, pre))) return
    if (demoOverloaded(await actionsLastMinute(demo.tenant.id))) return busy(reply)
    const out = await db.transaction(async (tx) => {
      const card = await lockCard(tx, demo, pre.id)
      if (!card) return { status: 410, body: GONE_BODY }
      const goal = demo.program.rewardThreshold as number
      if (card.points >= goal) {
        return { status: 409, body: { error: 'Ya completaste tus sellos. Toca "Canjear premio".', ...(await cardView(card, demo, tx)) } }
      }
      const counts = await movementCounts(tx, card.id)
      const notices = await noticeCounts(tx, card.id)
      const decision = canStamp({ earned: counts.earned, goal, pointsPerVisit: demo.program.pointsPerVisit || 1, noticesTotal: notices.noticesTotal, lastNoticeAt: notices.lastNoticeAt })
      if (!decision.ok) {
        if (decision.reason === 'too_fast') return { status: 429, body: { error: 'Espera unos segundos antes de la siguiente visita.', retryAfterMs: decision.retryAfterMs ?? 3000 } }
        return { status: 409, body: { error: decision.reason === 'max_points' ? MSG.noVisits : MSG.noNotices, ...(await cardView(card, demo, tx)) } }
      }
      const done = await addStamp(tx, card, demo.program, { at: new Date(), userId: demo.systemUserId, note: 'Demo' })
      await recordNotice(tx, demo, card.id, done.prizeEarned ? 'prize' : 'visit')
      return { status: 200, body: { ...(await cardView(done.updated, demo, tx)), earned: done.earned, prizeEarnedNow: done.prizeEarned }, push: { cardId: card.id, prizeEarned: done.prizeEarned } }
    })
    if (out.push) pushDispatcher.updateCard(out.push.cardId, undefined, { prizeEarned: out.push.prizeEarned, earned: true })
    reply.header('Cache-Control', 'no-store')
    return reply.code(out.status).send(out.body)
  })

  // "Ganar mi premio": fills the card up to the NEXT multiple of the goal with the same addStamp the scanner uses (one movement per
  // stamp, in order, so the last one is the one that crosses the goal) and sends ONE notice: the prize one, like a real store does on the
  // visit that completes the goal. No visit notice per stamp.
  app.post('/api/public/demo/cards/:id/win', { config: { rateLimit: DEMO_ACTION_RATE } }, async (request, reply) => {
    const pre = precheck(request, reply)
    if (!pre) return
    const parsed = winSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Solicitud inválida' })
    const { requestId } = parsed.data
    const demo = await loadDemo()
    if (!demo) return unavailable(reply)
    if (!(await peekCard(reply, demo, pre))) return
    if (demoOverloaded(await actionsLastMinute(demo.tenant.id))) return busy(reply)
    const out = await db.transaction(async (tx) => {
      const card = await lockCard(tx, demo, pre.id)
      if (!card) return { status: 410, body: GONE_BODY }
      if (await alreadyDone(tx, card.id, requestId)) return { status: 200, body: { ...(await cardView(card, demo, tx)), won: true, replay: true } }
      const goal = demo.program.rewardThreshold as number
      const counts = await movementCounts(tx, card.id)
      const notices = await noticeCounts(tx, card.id)
      const decision = canWin({ points: card.points, goal, earned: counts.earned, noticesTotal: notices.noticesTotal, lastNoticeAt: notices.lastNoticeAt })
      if (!decision.ok) {
        if (decision.reason === 'too_fast') return { status: 429, body: { error: MSG.tooFast, retryAfterMs: decision.retryAfterMs ?? 3000 } }
        return { status: 409, body: { error: decision.reason === 'max_points' ? MSG.noPrizes : MSG.noNotices, ...(await cardView(card, demo, tx)) } }
      }
      // Each stamp is one addStamp. Distinct timestamps keep their order: the pass reads the LAST movement to choose its notice.
      const ppv = Math.max(1, demo.program.pointsPerVisit || 1)
      const stamps = Math.ceil(decision.add / ppv)
      const base = Date.now()
      let current = card
      let prizeEarned = false
      for (let i = 0; i < stamps; i++) {
        const done = await addStamp(tx, current, demo.program, { at: new Date(base + i), userId: demo.systemUserId, note: 'Demo: ganar premio' })
        current = done.updated
        prizeEarned = prizeEarned || done.prizeEarned
      }
      await recordNotice(tx, demo, card.id, 'prize', { requestId })
      return { status: 200, body: { ...(await cardView(current, demo, tx)), won: true, added: decision.add, replay: false }, push: { cardId: card.id, prizeEarned } }
    })
    if (out.push) pushDispatcher.updateCard(out.push.cardId, undefined, { prizeEarned: out.push.prizeEarned, earned: true })
    reply.header('Cache-Control', 'no-store')
    return reply.code(out.status).send(out.body)
  })

  // Simulated notices. They need no real data (no birthday is asked or saved, the last visit does not change) and write nothing the
  // worker reads (no loyalty_notice_log): they only send the text to this card, through the same last step the real ones use.
  app.post('/api/public/demo/cards/:id/notice', { config: { rateLimit: DEMO_ACTION_RATE } }, async (request, reply) => {
    const pre = precheck(request, reply)
    if (!pre) return
    const parsed = noticeSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Solicitud inválida' })
    const { kind, requestId } = parsed.data
    const demo = await loadDemo()
    if (!demo) return unavailable(reply)
    const peeked = await peekCard(reply, demo, pre)
    if (!peeked) return
    // A card that is not on a phone yet: nothing would arrive (the server sends to installed cards only).
    if ((await installOf(db, peeked)).installed === 'no') return reply.code(409).send({ error: MSG.notInstalled, notInstalled: true })
    if (demoOverloaded(await actionsLastMinute(demo.tenant.id))) return busy(reply)
    const out = await db.transaction(async (tx) => {
      const card = await lockCard(tx, demo, pre.id)
      if (!card) return { status: 410, body: GONE_BODY }
      if (await alreadyDone(tx, card.id, requestId)) return { status: 200, body: { ...(await cardView(card, demo, tx)), sent: kind, replay: true } }
      const notices = await noticeCounts(tx, card.id)
      const decision = canSendNotice(kind as SimulatedKind, { earned: 0, ...notices }, new Date())
      if (!decision.ok) {
        if (decision.reason === 'too_fast') return { status: 429, body: { error: MSG.tooFast, retryAfterMs: decision.retryAfterMs ?? 3000 } }
        const error = decision.reason === 'already'
          ? (kind === 'birthday' ? 'Ya probaste el aviso de cumpleaños con esta tarjeta.' : 'Ya probaste el aviso de "Te extrañamos" con esta tarjeta.')
          : decision.reason === 'max_offers' ? 'Ya probaste todas las ofertas de ejemplo de esta tarjeta.' : MSG.noNotices
        return { status: 409, body: { error, ...(await cardView(card, demo, tx)) } }
      }
      const goal = demo.program.rewardThreshold as number
      const settings = resolveNotifications(demo.program.notifications)
      const ctx = { customerName: card.customerName, businessName: demo.tenant.name, points: card.points, rewardThreshold: goal, rewardDescription: demo.program.rewardDescription }
      // The program's own texts (even if the program has that notice switched off: the demo exists to show it).
      const text = kind === 'offer'
        ? renderCampaignMessage(DEMO_OFFERS[decision.variant ?? 0], ctx)
        : renderNotification(settings[kind === 'birthday' ? 'birthday' : 'inactive'].message, ctx)
      await recordNotice(tx, demo, card.id, kind, { variant: decision.variant, requestId })
      return { status: 200, body: { ...(await cardView(card, demo, tx)), sent: kind, replay: false }, send: { cardId: card.id, text, offer: kind === 'offer' } }
    })
    if (out.send) {
      // After the commit and without waiting, like the visit notice. Birthday and last visit: the last step of deliverNotice ("Último aviso"
      // in Apple, addMessage in Google). Offer: the per-card step of a campaign (the offer is saved on the card and sent).
      const { cardId, text, offer } = out.send
      setImmediate(() => { void (offer ? sendCardUpdate(cardId, text) : sendCardUpdate(cardId, undefined, { noticeText: text })) })
    }
    reply.header('Cache-Control', 'no-store')
    return reply.code(out.status).send(out.body)
  })

  app.post('/api/public/demo/cards/:id/redeem', { config: { rateLimit: DEMO_ACTION_RATE } }, async (request, reply) => {
    const pre = precheck(request, reply)
    if (!pre) return
    const parsed = redeemSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Solicitud inválida' })
    const { requestId } = parsed.data
    const demo = await loadDemo()
    if (!demo) return unavailable(reply)
    if (!(await peekCard(reply, demo, pre))) return
    if (demoOverloaded(await actionsLastMinute(demo.tenant.id))) return busy(reply)

    const run = () => db.transaction(async (tx) => {
      const card = await lockCard(tx, demo, pre.id)
      if (!card) return { status: 410, body: GONE_BODY }
      // Same requestId twice (double tap, retry): answer with the first redemption instead of redeeming again.
      const [prev] = await tx.select({ id: loyaltyTransactions.id }).from(loyaltyTransactions)
        .where(and(eq(loyaltyTransactions.requestId, requestId), eq(loyaltyTransactions.cardId, card.id)))
      if (prev) return { status: 200, body: { ...(await cardView(card, demo, tx)), redeemed: true, replay: true } }
      const counts = await movementCounts(tx, card.id)
      if (!canRedeem(counts.redeems)) {
        return { status: 409, body: { error: 'Ya canjeaste el máximo de premios de esta tarjeta de prueba. Crea otra para seguir.', ...(await cardView(card, demo, tx)) } }
      }
      const done = await redeemPrize(tx, card, demo.program, { userId: demo.systemUserId, requestId })
      if (!done) return { status: 409, body: { error: 'Aún no completas tus sellos.', ...(await cardView(card, demo, tx)) } }
      await recordNotice(tx, demo, card.id, 'redeem')
      return { status: 200, body: { ...(await cardView(done.updated, demo, tx)), redeemed: true, replay: false }, push: card.id }
    })
    let out: Awaited<ReturnType<typeof run>>
    try {
      out = await run()
    } catch (e: any) {
      // Same requestId committed by a concurrent request (unique index): the retry answers with that redemption.
      if (e?.code === '23505' || e?.cause?.code === '23505') out = await run()
      else throw e
    }
    if (out.push) pushDispatcher.updateCard(out.push, undefined, { redeemed: true })
    reply.header('Cache-Control', 'no-store')
    return reply.code(out.status).send(out.body)
  })
}
