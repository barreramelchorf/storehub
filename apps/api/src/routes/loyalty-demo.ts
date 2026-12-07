/**
 * Landing demo routes (.kiro/specs/landing.md). Public, NOT tenant-scoped: they always act on the demo store, never on
 * a store chosen by the request.
 *  - GET  /api/public/demo/config                → is the demo available, goal and prize
 *  - POST /api/public/demo/cards                 → create a 24 h demo card (name only), returns the browser token
 *  - GET  /api/public/demo/cards/:id             → state of the card (stamps, installed on the phone, time left)
 *  - POST /api/public/demo/cards/:id/visit       → "Simular una visita" (a stamp + the notification)
 *  - POST /api/public/demo/cards/:id/redeem      → "Canjear premio"
 *
 * Safety (every card route): the card must have demo_expires_at set AND belong to the demo store AND the request must
 * carry the token given when the card was created (x-demo-token; only its SHA-256 is stored). Anything else is a 404,
 * so the routes can never move stamps of a real card. Stamps and prizes use the same addStamp / redeemPrize as the
 * scanner; the one-stamp-per-day rule is simply not asked here (a per-card gap and a lifetime cap replace it).
 * Visitor names are never logged.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { db, loyaltyCards, loyaltyTransactions, applePassRegistrations } from '@storehub/db'
import { and, desc, eq, isNotNull, sql } from 'drizzle-orm'
import { addStamp, redeemPrize } from '../lib/loyalty/movements.js'
import { insertCard } from '../lib/loyalty/create-card.js'
import { createDemoLoader } from '../lib/loyalty/demo-loader.js'
import { pushDispatcher } from '../lib/loyalty/push-dispatcher.js'
import { isAppleConfigured, isGoogleConfigured, getWebServiceBaseUrl } from '../lib/loyalty/config.js'
import { DEMO_ACTION_RATE, DEMO_CREATE_RATE, DEMO_STATUS_RATE } from '../lib/rate-limits.js'
import {
  DEMO_MAX_CREATED_PER_HOUR, DEMO_MAX_LIVE_CARDS, DEMO_MAX_REDEEMS, DEMO_MAX_STAMPS, DEMO_TTL_MS,
  androidMaySkipSound, canRedeem, canStamp, cleanDemoName, demoInstallState, demoTokenMatches, hashDemoToken,
  demoOverloaded, demoTenantSlug, isDemoExpired, minutesLeft, newDemoToken,
} from '../lib/loyalty/demo-logic.js'

type Card = typeof loyaltyCards.$inferSelect
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const createSchema = z.object({ name: z.unknown() })
const redeemSchema = z.object({ requestId: z.string().uuid() })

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
  const day = new Date(Date.now() - 24 * 3600_000)
  const [row] = await ex.select({
    stamps: sql<number>`(count(*) filter (where ${loyaltyTransactions.type} = 'earn' and ${loyaltyTransactions.performedBy} is not null))::int`,
    redeems: sql<number>`(count(*) filter (where ${loyaltyTransactions.type} = 'redeem'))::int`,
    recent: sql<number>`(count(*) filter (where ${loyaltyTransactions.type} in ('earn', 'redeem') and ${loyaltyTransactions.performedBy} is not null and ${loyaltyTransactions.createdAt} > ${day.toISOString()}::timestamp))::int`,
  }).from(loyaltyTransactions).where(eq(loyaltyTransactions.cardId, cardId))
  // Typed select so the timestamp comes back as a real Date (a raw max() would return text without a time zone).
  const [last] = await ex.select({ createdAt: loyaltyTransactions.createdAt }).from(loyaltyTransactions)
    .where(and(eq(loyaltyTransactions.cardId, cardId), eq(loyaltyTransactions.type, 'earn'), isNotNull(loyaltyTransactions.performedBy)))
    .orderBy(desc(loyaltyTransactions.createdAt)).limit(1)
  return { stamps: row?.stamps ?? 0, redeems: row?.redeems ?? 0, recent: row?.recent ?? 0, lastVisitAt: last?.createdAt ?? null }
}

/** Cards created plus visits and redemptions in the last minute, across all visitors (the site-wide load of the demo). */
async function actionsLastMinute(tenantId: string): Promise<number> {
  const since = new Date(Date.now() - 60_000).toISOString()
  const [r] = await db.select({
    cards: sql<number>`(select count(*) from loyalty_cards where tenant_id = ${tenantId} and created_at > ${since}::timestamp)::int`,
    moves: sql<number>`(select count(*) from loyalty_transactions where tenant_id = ${tenantId} and created_at > ${since}::timestamp)::int`,
  }).from(sql`(select 1) as one`)
  return (r?.cards ?? 0) + (r?.moves ?? 0)
}

async function cardView(card: Card, demo: Demo, ex: Pick<typeof db, 'select'> = db) {
  const goal = demo.program.rewardThreshold as number
  const counts = await movementCounts(ex, card.id)
  const [reg] = await ex.select({ n: sql<number>`count(*)::int` }).from(applePassRegistrations).where(eq(applePassRegistrations.cardId, card.id))
  const install = demoInstallState({ appleDevices: reg?.n ?? 0, googleLinkOpened: card.googleLinkOpenedAt !== null, googleHasUsers: card.googleHasUsers })
  const prizeReady = card.points >= goal
  return {
    cardId: card.id,
    points: card.points,
    goal,
    prizeReady,
    rewardDescription: demo.program.rewardDescription,
    canVisit: !prizeReady && counts.stamps < DEMO_MAX_STAMPS,
    canRedeem: prizeReady && canRedeem(counts.redeems),
    stampsLeft: Math.max(0, DEMO_MAX_STAMPS - counts.stamps),
    redeemsLeft: Math.max(0, DEMO_MAX_REDEEMS - counts.redeems),
    installed: install.installed,
    iphone: install.iphone,
    android: install.android,
    // Hint for the page only (Android may not make a sound from the 4th notice of the day); never refuses anything.
    androidMaySkipSound: androidMaySkipSound(counts.recent),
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
      const decision = canStamp({ stamps: counts.stamps, lastVisitAt: counts.lastVisitAt })
      if (!decision.ok) {
        return decision.reason === 'max_stamps'
          ? { status: 409, body: { error: 'Ya probaste todas las visitas de esta tarjeta de prueba. Crea otra tarjeta para seguir.', ...(await cardView(card, demo, tx)) } }
          : { status: 429, body: { error: 'Espera unos segundos antes de la siguiente visita.', retryAfterMs: decision.retryAfterMs ?? 3000 } }
      }
      const done = await addStamp(tx, card, demo.program, { at: new Date(), userId: demo.systemUserId, note: 'Demo' })
      return { status: 200, body: { ...(await cardView(done.updated, demo, tx)), earned: done.earned, prizeEarnedNow: done.prizeEarned }, push: { cardId: card.id, prizeEarned: done.prizeEarned } }
    })
    if (out.push) pushDispatcher.updateCard(out.push.cardId, undefined, { prizeEarned: out.push.prizeEarned, earned: true })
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
