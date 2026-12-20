import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { generateKeyPair, exportPKCS8 } from 'jose'

// Google configured with a throwaway key; DB-backed program data is stubbed.
let privateKey = ''
vi.mock('../lib/loyalty/config.js', async (orig) => ({
  ...(await orig<typeof import('../lib/loyalty/config.js')>()),
  getGoogleConfig: () => ({ issuerId: 'ISS', clientEmail: 'sa@test.iam', privateKey }),
  getWebServiceBaseUrl: () => 'https://storehub.test',
}))
const programData = { programName: 'Café gratis', businessName: 'Xalli', branding: { bgColor: '#112233' } }
vi.mock('../lib/loyalty/pass-builder.js', () => ({
  loadProgramPassData: vi.fn(async (id: string) => (id === 'missing' ? null : programData)),
}))
// The store's Loyalty switch is stubbed here (its real SQL and TypeScript rule are tested in store-loyalty.test.ts and the e2e).
let storeHasLoyalty = true
vi.mock('../lib/loyalty/store-loyalty.js', () => ({ storeHasLoyalty: async () => storeHasLoyalty }))
vi.mock('@storehub/db', () => ({ db: { query: { loyaltyPrograms: { findFirst: async () => ({ tenantId: 't1' }) } } } }))
const LOGO = 'https://storehub.test/api/public/storage/loyalty-assets/0123456789abcdef0123456789abcdef.png'
vi.mock('../lib/loyalty/wallet-assets.js', () => ({ googleFallbackLogoUrl: async () => LOGO, googleHeroUrl: async () => null }))

const { syncGoogleClass, syncGoogleClassSafely, isTransientGoogleError, classFieldsDiffer, buildClassPayload, buildGoogleSaveUrl, updateGoogleObject } =
  await import('../lib/loyalty/google-pass.js')
const { resolveProgramPassData } = await vi.importActual<typeof import('../lib/loyalty/pass-builder.js')>('../lib/loyalty/pass-builder.js')

type Call = { method: string; url: string; body?: any }
let calls: Call[] = []
/** Fake Google: `classState` is what GET /loyaltyClass returns (null = 404). */
function fakeGoogle(classState: Record<string, unknown> | null, opts: { patchStatus?: number } = {}) {
  calls = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = (init.method ?? 'GET').toUpperCase()
    calls.push({ method, url, body: init.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
    if (url.includes('oauth2.googleapis.com')) return Response.json({ access_token: 'tok' })
    if (url.includes('/loyaltyClass')) {
      if (method === 'GET') return classState ? Response.json(classState) : new Response('{}', { status: 404 })
      if (method === 'PATCH') {
        const status = opts.patchStatus ?? 200
        return new Response(status === 200 ? '{}' : '{"error":{"message":"Invalid review status"}}', { status })
      }
      return Response.json({})
    }
    if (url.includes('/loyaltyObject')) return method === 'GET' ? new Response('{}', { status: 404 }) : Response.json({})
    return new Response('not found', { status: 404 })
  }))
}
const classCalls = (m: string) => calls.filter((c) => c.url.includes('/loyaltyClass') && c.method === m)

beforeAll(async () => {
  const { privateKey: k } = await generateKeyPair('RS256', { extractable: true })
  privateKey = await exportPKCS8(k)
})
afterEach(() => { vi.unstubAllGlobals(); storeHasLoyalty = true })

const desired = () => buildClassPayload(programData as any, 'ISS', 'p1', { logoUri: LOGO })
const approvedInSync = () => ({ ...desired(), reviewStatus: 'APPROVED' })

describe('classFieldsDiffer', () => {
  it('sin cambios no hay diferencias (color sin importar mayúsculas)', () => {
    expect(classFieldsDiffer({ ...desired(), hexBackgroundColor: '#112233'.toUpperCase() }, desired())).toEqual([])
  })
  it('detecta nombre, programa, color y logo', () => {
    expect(classFieldsDiffer({ ...desired(), issuerName: 'Otro', hexBackgroundColor: '#000000' }, desired()))
      .toEqual(['issuerName', 'hexBackgroundColor'])
    expect(classFieldsDiffer({}, desired())).toEqual(['issuerName', 'programName', 'hexBackgroundColor', 'programLogo', 'callbackOptions'])
    // The save/delete callback URL is ours: a class without it (or with another URL) gets it on the next sync.
    expect(classFieldsDiffer({ ...desired(), callbackOptions: { url: 'https://otro/cb' } }, desired())).toEqual(['callbackOptions'])
  })
})

describe('syncGoogleClass', () => {
  it('crea la clase si no existe', async () => {
    fakeGoogle(null)
    expect(await syncGoogleClass('p1')).toEqual({ status: 'created' })
    expect(classCalls('POST')).toHaveLength(1)
    expect(classCalls('PATCH')).toHaveLength(0)
  })
  it('no toca una clase aprobada que ya está al día', async () => {
    fakeGoogle(approvedInSync())
    expect(await syncGoogleClass('p1')).toEqual({ status: 'unchanged' })
    expect(classCalls('PATCH')).toHaveLength(0)
  })
  it('si cambió algo, PATCH con reviewStatus UNDER_REVIEW (requisito de Google)', async () => {
    fakeGoogle({ ...approvedInSync(), hexBackgroundColor: '#ffffff' })
    expect(await syncGoogleClass('p1')).toEqual({ status: 'updated', fields: ['hexBackgroundColor'] })
    const [patch] = classCalls('PATCH')
    expect(patch.body.reviewStatus).toBe('UNDER_REVIEW')
    expect(patch.body.hexBackgroundColor).toBe('#112233')
  })
  it('programa inexistente: no llama a Google', async () => {
    fakeGoogle(null)
    expect(await syncGoogleClass('missing')).toEqual({ status: 'skipped', reason: 'programa no encontrado' })
  })

  it('una tienda sin Lealtad no crea ni cambia la clase en Google (MO-3)', async () => {
    fakeGoogle(null)
    storeHasLoyalty = false
    expect(await syncGoogleClass('p1')).toEqual({ status: 'skipped', reason: 'la tienda no tiene Lealtad' })
    expect(calls, 'ni siquiera se le pregunta a Google').toEqual([])
    expect(calls).toHaveLength(0)
  })
  it('syncGoogleClassSafely nunca lanza aunque Google rechace el PATCH', async () => {
    fakeGoogle({ ...approvedInSync(), programName: 'viejo' }, { patchStatus: 400 })
    const log = { info: vi.fn(), error: vi.fn() }
    await expect(syncGoogleClassSafely('p1', log)).resolves.toBeUndefined()
    expect(log.error).toHaveBeenCalledOnce()
  })
})

describe('buildGoogleSaveUrl (botón "Agregar a Google Wallet")', () => {
  const pass = { ...programData, cardId: 'c1', serialNumber: 's1', authToken: 'tok-1234567890abcdef', points: 3, customerName: 'Ana', rewardThreshold: null, rewardDescription: null, offer: null, voided: false }
  it('con una clase aprobada y DESACTUALIZADA no la parcha y la tarjeta se agrega igual', async () => {
    // Exactly the incident: an approved class whose PATCH Google would reject.
    fakeGoogle({ ...approvedInSync(), programName: 'nombre viejo' }, { patchStatus: 400 })
    const url = await buildGoogleSaveUrl(pass as any, 'p1')
    expect(url).toMatch(/^https:\/\/pay\.google\.com\/gp\/v\/save\//)
    expect(classCalls('PATCH')).toHaveLength(0)
    expect(calls.some((c) => c.url.endsWith('/loyaltyObject') && c.method === 'POST')).toBe(true)
  })
  it('si la clase no existe la crea antes de la tarjeta', async () => {
    fakeGoogle(null)
    await buildGoogleSaveUrl(pass as any, 'p1')
    expect(classCalls('POST')).toHaveLength(1)
    expect(classCalls('PATCH')).toHaveLength(0)
  })
})

describe('resolveProgramPassData', () => {
  it('el programa manda; si no, hereda de la tienda', () => {
    const r = resolveProgramPassData(
      { name: 'P', branding: { bgColor: '#010203' } },
      { name: 'Tienda', config: { branding: { primaryColor: '#999999', secondaryColor: '#888888', logoUrl: 'https://x/l.png' } } },
    )
    expect(r).toEqual({ programName: 'P', businessName: 'Tienda', branding: { bgColor: '#010203', fgColor: undefined, labelColor: '#888888', logoUrl: 'https://x/l.png' } })
    expect(resolveProgramPassData({ name: 'P', branding: null }, null).businessName).toBe('P')
  })
})

beforeEach(() => { calls = [] })

describe('updateGoogleObject: avisos de visita con los textos del programa', () => {
  const card = {
    cardId: 'c1', memberCode: 'ABCD2345', serialNumber: 's1', authToken: 't', programName: 'P', businessName: 'Xalli',
    points: 4, rewardThreshold: 10, rewardDescription: 'Café', customerName: 'Ana', branding: {},
    notices: { earn: 'Llevas 4 de 10 sellos', prize: '¡Ganaste Café!', redeem: '¡Disfruta tu Café!' },
  }
  const messages = () => calls.filter((c) => c.url.endsWith('/addMessage')).map((c) => c.body.message.body)
  it('visita normal → aviso de visita; la que llega a la meta → aviso de premio', async () => {
    fakeGoogle(null); await updateGoogleObject(card as any, 'p1', { earned: true })
    expect(messages()).toEqual(['Llevas 4 de 10 sellos'])
    fakeGoogle(null); await updateGoogleObject(card as any, 'p1', { earned: true, prizeEarned: true })
    expect(messages()).toEqual(['¡Ganaste Café!'])
    fakeGoogle(null); await updateGoogleObject(card as any, 'p1', { redeemed: true })
    expect(messages()).toEqual(['¡Disfruta tu Café!'])
    // Scheduled notices (birthday, last visit) send their own text.
    fakeGoogle(null); await updateGoogleObject(card as any, 'p1', { noticeText: '¡Feliz cumpleaños, Ana!' })
    expect(messages()).toEqual(['¡Feliz cumpleaños, Ana!'])
  })
  it('aviso apagado (null) o re-emisión sin visita → no manda mensaje', async () => {
    fakeGoogle(null); await updateGoogleObject({ ...card, notices: { earn: null, prize: null, redeem: null } } as any, 'p1', { earned: true, prizeEarned: true })
    expect(messages()).toEqual([])
    fakeGoogle(null); await updateGoogleObject({ ...card, notices: { earn: null, prize: null, redeem: null } } as any, 'p1', { redeemed: true })
    expect(messages()).toEqual([])
    fakeGoogle(null); await updateGoogleObject(card as any, 'p1')
    expect(messages()).toEqual([])
  })
})

describe('reintentos de la sincronización (solo fallas pasajeras)', () => {
  const log = { info: vi.fn(), error: vi.fn() }
  it('clasifica: 5xx/429/red se reintentan; 4xx no', () => {
    expect(isTransientGoogleError(new Error('Google Wallet: actualizar clase falló (503) x'))).toBe(true)
    expect(isTransientGoogleError(new Error('Google Wallet: actualizar clase falló (429) x'))).toBe(true)
    expect(isTransientGoogleError(new Error('fetch failed'))).toBe(true)
    expect(isTransientGoogleError(new Error('Google Wallet: actualizar clase falló (400) Image cannot be loaded'))).toBe(false)
  })
  it('un 503 se reintenta hasta lograrlo; un 400 no se reintenta', async () => {
    fakeGoogle({ ...approvedInSync(), issuerName: 'Viejo' }, { patchStatus: 503 })
    await syncGoogleClassSafely('p1', log, [0, 0])
    expect(classCalls('PATCH').length).toBe(3)
    fakeGoogle({ ...approvedInSync(), issuerName: 'Viejo' }, { patchStatus: 400 })
    await syncGoogleClassSafely('p1', log, [0, 0])
    expect(classCalls('PATCH').length).toBe(1)
  })
})
