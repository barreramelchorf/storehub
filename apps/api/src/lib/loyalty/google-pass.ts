/**
 * Google Wallet loyalty pass generation and updates.
 *
 * Model:
 *  - One LoyaltyClass per program. Created on first "Add to Google Wallet"; updated only by
 *    syncGoogleClass (program save + API startup), never while a customer saves a card.
 *  - One LoyaltyObject per card.
 *  - "Add to Google Wallet" is a signed JWT (RS256) referencing the object.
 *  - Updates are done via REST PATCH on the object — Google propagates to
 *    devices (no device push tokens to manage, unlike Apple).
 *
 * Auth to the REST API uses a service-account JWT bearer (OAuth2 assertion
 * grant), signed with the SA private key. All signing uses `jose` (already a
 * dependency), so no extra Google SDK is required.
 */
import { SignJWT, importPKCS8 } from 'jose'
import { getGoogleConfig, getWebServiceBaseUrl } from './config.js'
import { type PassData, DEFAULT_BRANDING } from './pass-data.js'
import { validHexColor, stampState, rewardProgress, isMoneyType, formatMoneyShort, formatPercentBp, formatShortDate, cardTypeOf } from '@storehub/schemas'
import type { ProgramPassData } from './pass-builder.js'
import { googleFallbackLogoUrl, googleHeroUrl } from './wallet-assets.js'
import { googleManagedLogoUrl } from './logo-images.js'
import { parseManagedLogoUrl } from '../branding/logo-image.js'

/** What the class needs: program-level content only (no card). */
type ClassData = Pick<ProgramPassData, 'programName' | 'businessName' | 'branding'>

const WALLET_API = 'https://walletobjects.googleapis.com/walletobjects/v1'
const SAVE_ORIGIN_AUDIENCE = 'google'

/** classId is stable per program; objectId is stable per card. */
function classId(issuerId: string, programId: string): string {
  return `${issuerId}.program_${programId}`
}
function objectId(issuerId: string, cardId: string): string {
  return `${issuerId}.card_${cardId}`
}

async function importKey(pem: string) {
  // SA private keys are PKCS#8 ("-----BEGIN PRIVATE KEY-----").
  return importPKCS8(pem.replace(/\\n/g, '\n'), 'RS256')
}

/** Mint a short-lived OAuth2 access token for the Wallet REST API. */
async function getAccessToken(): Promise<string | null> {
  const cfg = getGoogleConfig()
  if (!cfg) return null
  const key = await importKey(cfg.privateKey)
  const now = Math.floor(Date.now() / 1000)
  const assertion = await new SignJWT({
    scope: 'https://www.googleapis.com/auth/wallet_object.issuer',
  })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(cfg.clientEmail)
    .setSubject(cfg.clientEmail)
    .setAudience('https://oauth2.googleapis.com/token')
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(key)

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  })
  if (!res.ok) return null
  const json = (await res.json()) as { access_token?: string }
  return json.access_token ?? null
}

/** Google must fetch images from a public absolute URL; resolve relative paths. */
export function absoluteImageUrl(url: string | undefined | null): string {
  const base = getWebServiceBaseUrl()
  if (!url) return `${base}/api/public/loyalty/default-logo.png`
  if (/^https?:\/\//i.test(url)) return url
  return `${base}${url.startsWith('/') ? '' : '/'}${url}`
}

/**
 * Image URLs Google will download, resolved (and, for generated images, already uploaded to
 * storage) BEFORE the payload is sent. See wallet-assets.ts for why.
 */
export interface ClassImages { logoUri: string }
export interface ObjectImages { heroUri: string | null }

export async function resolveClassImages(data: ClassData): Promise<ClassImages> {
  const logoUrl = data.branding.logoUrl
  // Logos uploaded from the panel are redrawn at 660x660 (logo-images.ts). A missing file or a legacy
  // URL keeps the previous behavior.
  if (parseManagedLogoUrl(logoUrl)) {
    return { logoUri: (await googleManagedLogoUrl(logoUrl, data.branding.bgColor)) ?? await googleFallbackLogoUrl(data.branding) }
  }
  return { logoUri: logoUrl ? absoluteImageUrl(logoUrl) : await googleFallbackLogoUrl(data.branding) }
}
export async function resolveObjectImages(data: PassData): Promise<ObjectImages> {
  if (cardTypeOf(data.cardType) !== 'stamps') return { heroUri: null } // the stamp grid is only for stamp cards (no type = stamps)
  return { heroUri: await googleHeroUrl(data.points, data.rewardThreshold, data.branding) }
}

export function buildClassPayload(data: ClassData, issuerId: string, programId: string, images: ClassImages) {
  return {
    id: classId(issuerId, programId),
    issuerName: data.businessName,
    programName: data.programName,
    reviewStatus: 'UNDER_REVIEW',
    hexBackgroundColor: validHexColor(data.branding.bgColor) ?? DEFAULT_BRANDING.bgColor,
    // programLogo is REQUIRED by Google. Without a logo: one pending stamp of the program
    // (same fallback as the Apple pass), a content-addressed file (see resolveClassImages).
    programLogo: { sourceUri: { uri: images.logoUri } },
    // Google calls this URL when a customer saves or deletes a card of this class (best-effort; see
    // routes/loyalty-google-callback.ts). Only used to show "Instalada en Android"; sending never depends on it.
    callbackOptions: { url: googleCallbackUrl() },
  }
}

/** Public URL of our Google Wallet save/delete callback (same base as the Apple web service). */
export function googleCallbackUrl(): string {
  return `${getWebServiceBaseUrl()}/api/wallet/google/callback`
}

export function buildObjectPayload(
  data: PassData,
  issuerId: string,
  programId: string,
  images: ObjectImages,
  opts: { omitMessages?: boolean } = {},
) {
  // Same rule as Apple: progress toward the next prize + prizes waiting (Google's native
  // "points" and "secondary points" slots, shown at the top of the card).
  const money = isMoneyType(data.cardType)
  const coupon = data.cardType === 'coupon' ? data.coupon : undefined
  const discount = data.cardType === 'discount' ? data.discount : undefined
  const plain = !!coupon || !!discount
  const state = stampState(data.points, data.rewardThreshold)
  const progress = money || plain ? null : rewardProgress(data.points, data.rewardThreshold)
  const expiresAt = coupon?.expiresAt ?? discount?.expiresAt ?? null
  // Money cards (gift): the balance as text in the same "points" slot, e.g. "$250" ("$1,250.50" has cents).
  // Coupon: uses left in the "points" slot (short: Google recommends ~7 characters), the offer in a text module.
  const loyaltyPoints = discount
    ? { label: 'Descuento', balance: { string: discount.percentText } }
    : coupon
    ? { label: 'Usos', balance: { int: coupon.usesLeft } }
    : money
    ? { label: 'Saldo', balance: { string: formatMoneyShort(data.balanceCents) } }
    : progress
    ? { label: state.mode === 'stamps' ? 'Sellos' : 'Puntos', balance: { string: `${progress.current} de ${progress.threshold}` } }
    : { label: 'Puntos', balance: { int: data.points } }
  const secondaryLoyaltyPoints = progress ? { label: 'Premios', balance: { int: progress.prizes } } : undefined
  const messages = !opts.omitMessages && data.offer && data.offer.length > 0
    ? [{ id: 'offer', body: data.offer }]
    : []
  const textModulesData: Array<{ id: string; header: string; body: string }> = []
  if (discount) {
    if (discount.conditions) textModulesData.push({ id: 'conditions', header: 'Aplica', body: discount.conditions })
    if (discount.expiresAt) textModulesData.push({ id: 'expires', header: 'Vence', body: formatShortDate(discount.expiresAt, process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City') })
  }
  if (coupon) {
    textModulesData.push({ id: 'coupon', header: 'Cupón', body: coupon.description })
    if (coupon.expiresAt) textModulesData.push({ id: 'expires', header: 'Vence', body: formatShortDate(coupon.expiresAt, process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City') })
  }
  if (money && data.balanceExpiresAt) {
    // Text only (no validTimeInterval): a load renews the balance, the pass itself does not expire.
    textModulesData.push({ id: 'expires', header: 'Vence', body: `Tu saldo vence el ${formatShortDate(data.balanceExpiresAt, process.env.BUSINESS_TIMEZONE ?? 'America/Mexico_City')}` })
  }
  if (money && data.cashbackPercentBp) {
    textModulesData.push({ id: 'cashback', header: 'Cashback', body: `Ganas ${formatPercentBp(data.cashbackPercentBp)} de tus compras en saldo para usar aquí.` })
  }
  if (!money && !plain && data.rewardThreshold && data.rewardThreshold > 0) {
    const unit = state.mode === 'stamps' ? (data.rewardThreshold === 1 ? 'sello' : 'sellos') : 'puntos'
    textModulesData.push({
      id: 'reward',
      header: 'Premio',
      body: `${data.rewardDescription ?? 'Recompensa'} (${data.rewardThreshold} ${unit})`,
    })
  }
  // Per-card hero image with the stamp grid (Google shows object.heroImage, else the
  // class one). Content-addressed URL: a different drawing is a different URL, so Google
  // fetches the new picture instead of reusing a cached one.
  const heroImage = !money && !plain && state.mode === 'stamps' && images.heroUri
    ? { sourceUri: { uri: images.heroUri },
        contentDescription: { defaultValue: { language: 'es', value: `${state.filled} de ${state.total} sellos` } } }
    : undefined
  return {
    id: objectId(issuerId, data.cardId),
    classId: classId(issuerId, programId),
    state: data.voided ? 'EXPIRED' : 'ACTIVE',
    // Coupon expiry: Google moves the pass to expired passes by itself after this moment.
    ...(expiresAt ? { validTimeInterval: { end: { date: expiresAt.toISOString() } } } : {}),
    // Expired demo card: null clears the name in Google (a PATCH merges, so omitting it would keep it).
    accountName: data.redacted ? null : data.customerName,
    // Shown as "Member ID" in the card details: the same short code as under the QR.
    accountId: data.memberCode,
    loyaltyPoints,
    ...(secondaryLoyaltyPoints ? { secondaryLoyaltyPoints } : {}),
    // Android always prints text under the QR (alternateText, else accountId/value):
    // use the short member code so it reads like a card number, not a UUID.
    barcode: { type: 'QR_CODE', value: data.memberCode, alternateText: data.memberCode },
    ...(heroImage ? { heroImage } : {}),
    // "Cerca del local" (Google's Nearby notification; Google picks the text and the distance). A program with a location
    // but a card that does not carry it sends null so a PATCH clears what an earlier update set (same as `messages: null`).
    // Programs that never set a location send nothing: their PATCHes stay exactly as before.
    ...(data.nearby ? { merchantLocations: data.nearby.location ? [{ latitude: data.nearby.location.latitude, longitude: data.nearby.location.longitude }] : null } : {}),
    ...(textModulesData.length > 0 ? { textModulesData } : {}),
    ...(data.redacted ? { messages: null } : messages.length > 0 ? { messages } : {}),
  }
}

/**
 * Body for PATCHing an existing object. Google merges a PATCH into what it has, so a card created
 * with `balance.int` (points mode) that now gets `balance.string` (stamps mode) would carry both and
 * Google rejects it ("More than one type of loyalty point balances cannot be set"); every later update
 * of that card fails. Sending the other balance types as null clears them (checked against Google on
 * staging, 2026-12-07). Same for the "Premios" slot when the program no longer has a prize goal.
 */
const BALANCE_TYPES = ['string', 'int', 'double', 'money'] as const
export function buildObjectPatch(payload: ReturnType<typeof buildObjectPayload>) {
  const exclusive = (b: Record<string, unknown>) =>
    Object.fromEntries(BALANCE_TYPES.map((t) => [t, b[t] ?? null]))
  const secondary = (payload as { secondaryLoyaltyPoints?: { label: string; balance: Record<string, unknown> } }).secondaryLoyaltyPoints
  return {
    ...payload,
    loyaltyPoints: { ...payload.loyaltyPoints, balance: exclusive(payload.loyaltyPoints.balance) },
    secondaryLoyaltyPoints: secondary ? { ...secondary, balance: exclusive(secondary.balance) } : null,
  }
}

async function apiRequest(method: string, path: string, token: string, body?: unknown) {
  return fetch(`${WALLET_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
}

async function failIfNotOk(res: Response, what: string) {
  if (res.ok) return
  const text = await res.text().catch(() => '')
  throw new Error(`Google Wallet: ${what} falló (${res.status}) ${text.slice(0, 300)}`)
}

/**
 * Make sure the LoyaltyClass exists. Used by "Add to Google Wallet": it creates the class
 * when missing and NEVER updates an existing one (Google's samples do the same), so a
 * class-sync problem can't stop a customer from saving a card. Updates live in
 * syncGoogleClass, run when a program is saved and at API startup.
 */
async function ensureClassExists(data: ClassData, issuerId: string, programId: string, token: string) {
  const payload = buildClassPayload(data, issuerId, programId, await resolveClassImages(data))
  const getRes = await apiRequest('GET', `/loyaltyClass/${payload.id}`, token)
  if (getRes.status === 404) {
    await failIfNotOk(await apiRequest('POST', '/loyaltyClass', token, payload), 'crear clase')
    return
  }
  await failIfNotOk(getRes, 'consultar clase')
}

/**
 * Body for updating an existing class. Google requires reviewStatus UNDER_REVIEW (or
 * DRAFT) on every update; omitting it re-validates the stored APPROVED and fails with
 * 400 "Invalid review status APPROVED. Use UNDER_REVIEW instead."
 * (see google-wallet/rest-samples, demo-loyalty.js: updateClass / patchClass).
 */
export function buildClassPatch(payload: ReturnType<typeof buildClassPayload>) {
  return { ...payload, reviewStatus: 'UNDER_REVIEW' as const }
}

/** Fields of the class we own; anything else in Google's copy is left alone. */
export function classFieldsDiffer(
  current: { issuerName?: string; programName?: string; hexBackgroundColor?: string; programLogo?: { sourceUri?: { uri?: string } }; callbackOptions?: { url?: string } },
  desired: ReturnType<typeof buildClassPayload>,
): string[] {
  const diffs: string[] = []
  if ((current.issuerName ?? '') !== desired.issuerName) diffs.push('issuerName')
  if ((current.programName ?? '') !== desired.programName) diffs.push('programName')
  if ((current.hexBackgroundColor ?? '').toLowerCase() !== desired.hexBackgroundColor.toLowerCase()) diffs.push('hexBackgroundColor')
  if ((current.programLogo?.sourceUri?.uri ?? '') !== desired.programLogo.sourceUri.uri) diffs.push('programLogo')
  if ((current.callbackOptions?.url ?? '') !== desired.callbackOptions.url) diffs.push('callbackOptions')
  return diffs
}

export type ClassSyncResult =
  | { status: 'skipped'; reason: string }
  | { status: 'created' }
  | { status: 'unchanged' }
  | { status: 'updated'; fields: string[]; reviewStatus?: string }

/**
 * Bring the program's LoyaltyClass in line with the program: GET it, create it if
 * missing, PATCH (with UNDER_REVIEW) only the fields that changed. Throws on Google errors;
 * callers decide whether that matters (program save does not fail because of it).
 */
export async function syncGoogleClass(programId: string): Promise<ClassSyncResult> {
  const cfg = getGoogleConfig()
  if (!cfg) return { status: 'skipped', reason: 'Google Wallet no configurado' }
  // Lazy: keep this module loadable without a database (payload builders are unit-tested).
  const { loadProgramPassData } = await import('./pass-builder.js')
  const data = await loadProgramPassData(programId)
  if (!data) return { status: 'skipped', reason: 'programa no encontrado' }
  // MO-3: a store without Loyalty must not create or change a class in Google Wallet (a program saved by hand, a logo change).
  const { db } = await import('@storehub/db')
  const owner = await db.query.loyaltyPrograms.findFirst({ where: (p, { eq }) => eq(p.id, programId), columns: { tenantId: true } })
  const { storeHasLoyalty } = await import('./store-loyalty.js')
  if (!owner || !(await storeHasLoyalty(owner.tenantId))) return { status: 'skipped', reason: 'la tienda no tiene Lealtad' }
  const token = await getAccessToken()
  if (!token) throw new Error('Google Wallet: no se pudo obtener access token (revisar service account)')

  const desired = buildClassPayload(data, cfg.issuerId, programId, await resolveClassImages(data))
  const getRes = await apiRequest('GET', `/loyaltyClass/${desired.id}`, token)
  if (getRes.status === 404) {
    await failIfNotOk(await apiRequest('POST', '/loyaltyClass', token, desired), 'crear clase')
    return { status: 'created' }
  }
  await failIfNotOk(getRes, 'consultar clase')
  const fields = classFieldsDiffer(await getRes.json(), desired)
  if (fields.length === 0) return { status: 'unchanged' }
  await failIfNotOk(await apiRequest('PATCH', `/loyaltyClass/${desired.id}`, token, buildClassPatch(desired)), 'actualizar clase')
  // A new logo is the one change that makes a store look at its class again: read back the review
  // status so a class that stops being approved shows up in the logs (observability only).
  if (fields.includes('programLogo')) {
    const after = await apiRequest('GET', `/loyaltyClass/${desired.id}`, token).catch(() => null)
    const reviewStatus = after && after.ok ? ((await after.json().catch(() => ({}))) as { reviewStatus?: string }).reviewStatus : undefined
    return { status: 'updated', fields, reviewStatus }
  }
  return { status: 'updated', fields }
}

type Logger = { info: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void }

/**
 * Transient = worth retrying: Google 5xx/429, or no HTTP answer at all (network, storage).
 * A 4xx means the request itself is wrong; retrying would fail the same way.
 */
export function isTransientGoogleError(err: unknown): boolean {
  const m = /falló \((\d{3})\)/.exec(err instanceof Error ? err.message : String(err))
  if (!m) return true
  const status = Number(m[1])
  return status >= 500 || status === 429
}

/**
 * Sync one program's class, logging the outcome. Never throws (program save must not fail).
 * `retryDelaysMs`: waits before each retry of a transient failure (startup uses it; a
 * program save does not, the admin can save again).
 */
export async function syncGoogleClassSafely(programId: string, log: Logger, retryDelaysMs: number[] = []): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await syncGoogleClass(programId)
      if (result.status !== 'skipped' && result.status !== 'unchanged') {
        log.info({ programId, attempt, ...result }, 'google wallet: clase sincronizada')
        if (result.status === 'updated' && result.reviewStatus && !['APPROVED', 'UNDER_REVIEW'].includes(result.reviewStatus.toUpperCase())) {
          log.error({ programId, reviewStatus: result.reviewStatus }, 'google wallet: la clase no quedó aprobada ni en revisión tras cambiar el logo')
        }
      }
      return
    } catch (err) {
      const delay = retryDelaysMs[attempt]
      if (delay === undefined || !isTransientGoogleError(err)) {
        log.error({ err, programId, attempt }, 'google wallet: no se pudo sincronizar la clase')
        return
      }
      log.info({ programId, attempt, delay }, 'google wallet: falla pasajera al sincronizar la clase, se reintenta')
      await new Promise((r) => setTimeout(r, delay))
    }
  }
}

/** Startup retries for transient failures: 5 s, 30 s, 2 min. */
export const STARTUP_SYNC_RETRY_MS = [5_000, 30_000, 120_000]

/**
 * Sync the classes of every program of tenants with the loyalty add-on on. Run once at
 * API startup so changes made outside the program form (store name/colors) or while
 * Google was down get applied. Idempotent: unchanged classes are not touched.
 */
export async function syncAllGoogleClasses(log: Logger): Promise<void> {
  if (!getGoogleConfig()) return
  const { db } = await import('@storehub/db')
  const tenants = await db.query.tenants.findMany({ columns: { id: true, config: true } })
  const enabled = new Set(tenants.filter((t) => (t.config as any)?.modules?.loyalty === true).map((t) => t.id))
  if (enabled.size === 0) return
  const programs = await db.query.loyaltyPrograms.findMany({ columns: { id: true, tenantId: true } })
  for (const p of programs) {
    if (enabled.has(p.tenantId)) await syncGoogleClassSafely(p.id, log, STARTUP_SYNC_RETRY_MS)
  }
}

/**
 * Create the object (if needed) and return the "Add to Google Wallet" JWT link.
 * Throws if Google is not configured or the Google API rejects a request.
 */
export async function buildGoogleSaveUrl(data: PassData, programId: string): Promise<string> {
  const cfg = getGoogleConfig()
  if (!cfg) throw new Error('Google Wallet no está configurado (falta service account)')

  const token = await getAccessToken()
  if (!token) throw new Error('Google Wallet: no se pudo obtener access token (revisar service account)')
  await ensureClassExists(data, cfg.issuerId, programId, token)
  const obj = buildObjectPayload(data, cfg.issuerId, programId, await resolveObjectImages(data))
  const getRes = await apiRequest('GET', `/loyaltyObject/${obj.id}`, token)
  if (getRes.status === 404) {
    // A new object has nothing to clear: no null `merchantLocations` on create.
    const { merchantLocations, ...rest } = obj as typeof obj & { merchantLocations?: unknown }
    await failIfNotOk(await apiRequest('POST', '/loyaltyObject', token, merchantLocations ? obj : rest), 'crear objeto')
  } else {
    await failIfNotOk(getRes, 'consultar objeto')
  }

  // The save JWT embeds the object by reference (id); class/object already exist
  // server-side. Signed with the SA key (RS256).
  const key = await importKey(cfg.privateKey)
  const claims = {
    iss: cfg.clientEmail,
    aud: SAVE_ORIGIN_AUDIENCE,
    typ: 'savetowallet',
    payload: {
      loyaltyObjects: [{ id: objectId(cfg.issuerId, data.cardId) }],
    },
  }
  const jwt = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuedAt()
    .sign(key)

  return `https://pay.google.com/gp/v/save/${jwt}`
}

/**
 * PATCH the loyalty object to reflect new points / offer. Safe no-op if unconfigured.
 *
 * When `notify` is true and there is an offer, the offer is delivered with the
 * AddMessage API as TEXT_AND_NOTIFY (the only way to get a push on Android for
 * free text). Google caps this at 3 notifying messages per pass per 24h; if the
 * quota is exceeded we fall back to a plain TEXT message (updates, no push).
 */
export async function updateGoogleObject(
  data: PassData,
  programId: string,
  opts: { notify?: boolean; prizeEarned?: boolean; earned?: boolean; redeemed?: boolean; noticeText?: string } = {},
): Promise<GoogleObjectState | null> {
  const cfg = getGoogleConfig()
  if (!cfg) return null
  const token = await getAccessToken()
  if (!token) return null
  const notify = !!opts.notify && !!data.offer && data.offer.length > 0
  const obj = buildObjectPayload(data, cfg.issuerId, programId, await resolveObjectImages(data), { omitMessages: notify })
  const res = await apiRequest('PATCH', `/loyaltyObject/${obj.id}`, token, buildObjectPatch(obj))
  // 404 = the customer never opened the Google link (the object is created then); not an error.
  if (res.status === 404) return { found: false, hasUsers: false }
  if (!res.ok) {
    console.warn(`[google-wallet] PATCH objeto falló (${res.status})`, (await res.text().catch(() => '')).slice(0, 300))
    return null
  }
  const state: GoogleObjectState = { found: true, hasUsers: hasUsersOf(await res.json().catch(() => null)) }
  if (notify) await addOfferMessage(obj.id, data.offer as string, token)
  // Visit notices (only from a real scan, never on a re-issue), with the program's texts:
  // the visit that reaches the reward sends the prize notice, other visits the visit notice, a redemption its own.
  // Google allows 3 notifying messages per pass per 24h (addOfferMessage degrades to TEXT).
  // Scheduled notices (birthday, last visit) bring their own text.
  const visitNotice = opts.noticeText || (opts.redeemed ? data.notices?.redeem : opts.prizeEarned ? data.notices?.prize : opts.earned ? data.notices?.earn : null)
  if (visitNotice) await addOfferMessage(obj.id, visitNotice, token)
  return state
}

/** found: Google has the object (the customer opened our link at least once); hasUsers: Google's flag, null if absent. */
export interface GoogleObjectState { found: boolean; hasUsers: boolean | null }

function hasUsersOf(obj: unknown): boolean | null {
  const v = (obj as { hasUsers?: unknown } | null)?.hasUsers
  return typeof v === 'boolean' ? v : null
}

/** Ask Google about one card's object (reconcile job). null = not configured or Google failed (try again later). */
export async function getGoogleObjectState(cardId: string, token?: string): Promise<GoogleObjectState | null> {
  const cfg = getGoogleConfig()
  if (!cfg) return null
  const t = token ?? await getAccessToken()
  if (!t) return null
  const res = await apiRequest('GET', `/loyaltyObject/${objectId(cfg.issuerId, cardId)}`, t)
  if (res.status === 404) return { found: false, hasUsers: false }
  if (!res.ok) return null
  return { found: true, hasUsers: hasUsersOf(await res.json().catch(() => null)) }
}

/** One access token for a batch of calls (valid 1 h). */
export async function googleAccessToken(): Promise<string | null> {
  return getGoogleConfig() ? getAccessToken() : null
}

/** Card id from a Google object id ("<issuer>.card_<uuid>"), only for our issuer. */
export function cardIdFromObjectId(objectIdFull: string, issuerId: string): string | null {
  const m = /^(\d+)\.card_([0-9a-f-]{36})$/i.exec(objectIdFull)
  return m && m[1] === issuerId ? m[2] : null
}

/** AddMessage with notification; degrades to TEXT when the 24h quota is hit. */
async function addOfferMessage(objectIdFull: string, offer: string, token: string) {
  const id = `offer_${Date.now()}`
  for (const messageType of ['TEXT_AND_NOTIFY', 'TEXT'] as const) {
    const res = await apiRequest('POST', `/loyaltyObject/${objectIdFull}/addMessage`, token, {
      message: { id, body: offer, messageType },
    })
    if (res.ok) return
    const text = (await res.text().catch(() => '')).slice(0, 300)
    console.warn(`[google-wallet] addMessage ${messageType} falló (${res.status})`, text)
    // Only retry as plain TEXT when the failure is the notification quota.
    if (!(messageType === 'TEXT_AND_NOTIFY' && /quota/i.test(text))) return
  }
}
