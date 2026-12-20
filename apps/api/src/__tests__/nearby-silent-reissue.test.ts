import { describe, it, expect, beforeAll, vi } from 'vitest'
import { setupTestAppleEnv, zipEntry } from './helpers/test-pkpass.js'

/**
 * Re-issue silencioso (Fernando: ningún iPhone debe sonar por encender "Cerca del local").
 * Se arma el pase REAL (pass-builder desde filas de base de datos simuladas → apple-pass firmado) con la función apagada y
 * encendida, y se compara pass.json: lo único que puede cambiar es `locations`; ningún valor de un campo con changeMessage
 * ("Oferta", "Último aviso") cambia, que es lo que hace sonar a iOS. Para Google, que el PATCH no lleve mensajes.
 */

type Rows = { program: any; card: any; tenant: any; lastTx?: any }
let rows: Rows
vi.mock('@storehub/db', () => ({
  db: { query: {
    loyaltyPrograms: { findFirst: async () => rows.program },
    loyaltyCards: { findFirst: async () => rows.card },
    tenants: { findFirst: async () => rows.tenant },
    loyaltyTransactions: { findFirst: async () => rows.lastTx },
  } },
}))

beforeAll(() => setupTestAppleEnv())

const LOC = { lat: 19.4326, lng: -99.1332, confirmedAt: '2026-12-10T00:00:00Z', address: null }
const cardRow = { id: 'c1', serialNumber: 'serial-1', memberCode: 'ABCD2345', authToken: 'tok-1234567890abcdef', customerName: 'Ana López', points: 3, programId: 'p1' }

function make(opts: { type?: string; nearby?: unknown; card?: Record<string, unknown>; tenant?: Record<string, unknown>; typeConfig?: unknown } = {}): Rows {
  return {
    program: {
      id: 'p1', tenantId: 't1', name: 'Puntos', branding: {}, rewardThreshold: 5, rewardDescription: 'Café gratis', cardType: opts.type ?? 'stamps',
      typeConfig: opts.typeConfig ?? {}, notifications: opts.nearby === undefined ? {} : { nearby: opts.nearby },
    },
    card: { currentOffer: 'Doble sello hoy', status: 'active', lastNotice: 'Llevas 3 de 5 sellos', demoExpiresAt: null, balanceCents: 0, usesLeft: null, expiresAt: null, ...opts.card },
    tenant: { name: 'Café', slug: 'cafe-real', config: {}, ...opts.tenant },
  }
}

async function passJson(r: Rows) {
  rows = r
  const { buildPassData } = await import('../lib/loyalty/pass-builder.js')
  const { buildApplePass } = await import('../lib/loyalty/apple-pass.js')
  const data = await buildPassData(cardRow)
  const pass = JSON.parse(zipEntry(await buildApplePass(data), 'pass.json')!.toString())
  return { data, pass }
}
const allFields = (pass: any) => ['primaryFields', 'secondaryFields', 'auxiliaryFields', 'headerFields', 'backFields'].flatMap((k) => pass.storeCard[k] ?? [])
const notifying = (pass: any) => allFields(pass).filter((f: any) => f.changeMessage).map((f: any) => ({ key: f.key, value: f.value, changeMessage: f.changeMessage }))
const withoutLocations = (pass: any) => { const { locations, ...rest } = pass; return rest }

describe('encender "Cerca del local" no cambia ningún campo que avise (Apple)', () => {
  it('sellos: apagado → encendido solo agrega `locations`; los campos con changeMessage son idénticos', async () => {
    const off = await passJson(make({ nearby: { enabled: false, message: '', location: LOC } }))
    const never = await passJson(make()) // programa que nunca tuvo punto: el pase de hoy
    const on = await passJson(make({ nearby: { enabled: true, message: '', location: LOC } }))
    expect(off.pass.locations).toBeUndefined()
    expect(withoutLocations(off.pass)).toEqual(never.pass) // apagado = exactamente como antes de esta función
    expect(on.pass.locations).toEqual([{ latitude: 19.4326, longitude: -99.1332, relevantText: 'Estás cerca de Café. ¡Pasa por tu sello!' }])
    expect(withoutLocations(on.pass)).toEqual(withoutLocations(off.pass))
    // el valor de cada campo que avisa es el mismo: iOS no tiene nada que anunciar
    expect(notifying(on.pass)).toEqual(notifying(off.pass))
    expect(notifying(on.pass).map((f: any) => f.key).sort()).toEqual(['notice', 'offer'])
    expect(notifying(on.pass).find((f: any) => f.key === 'offer')!.value).toBe('Doble sello hoy')
  })

  it('cambiar el texto o el punto tampoco toca los campos (solo locations)', async () => {
    const a = await passJson(make({ nearby: { enabled: true, message: 'Te faltan {faltan}', location: LOC } }))
    const b = await passJson(make({ nearby: { enabled: true, message: 'Ya casi: {faltan}', location: { ...LOC, lat: 19.5, lng: -99.2 } } }))
    expect(a.pass.locations[0].relevantText).toBe('Te faltan 2 sellos')
    expect(b.pass.locations[0]).toEqual({ latitude: 19.5, longitude: -99.2, relevantText: 'Ya casi: 2 sellos' })
    expect(withoutLocations(b.pass)).toEqual(withoutLocations(a.pass))
  })

  it('una tarjeta que deja de ser elegible pierde `locations` y nada más', async () => {
    const coupon = { type: 'coupon', typeConfig: { description: '2x1', uses: 2, validity: { mode: 'none' } }, nearby: { enabled: true, message: '', location: LOC } }
    const ok = await passJson(make({ ...coupon, card: { usesLeft: 1 } }))
    expect(ok.pass.locations?.[0].relevantText).toBe('Estás cerca de Café. Tu cupón sigue vigente')
    const used = await passJson(make({ ...coupon, card: { usesLeft: 0 } }))
    expect(used.pass.locations).toBeUndefined()
    const cb = { type: 'cashback', typeConfig: { percentBp: 500 }, nearby: { enabled: true, message: '', location: LOC } }
    expect((await passJson(make({ ...cb, card: { balanceCents: 900 } }))).pass.locations?.[0].relevantText).toBe('Estás cerca de Café. Tienes saldo para usar')
    expect((await passJson(make({ ...cb, card: { balanceCents: 0 } }))).pass.locations).toBeUndefined()
    const gift = await passJson(make({ type: 'gift', typeConfig: {}, nearby: { enabled: true, message: '', location: LOC }, card: { balanceCents: 90000 } }))
    expect(gift.pass.locations).toBeUndefined()
  })

  it('tarjeta anulada o bloqueada: sin ubicación', async () => {
    for (const status of ['voided', 'blocked']) {
      expect((await passJson(make({ nearby: { enabled: true, message: '', location: LOC }, card: { status } }))).pass.locations).toBeUndefined()
    }
  })

  it('tienda demo: sin ubicación aunque esté configurada y encendida (por slug, por config.demo y por tarjeta de demo)', async () => {
    const nearby = { enabled: true, message: '', location: LOC }
    expect((await passJson(make({ nearby, tenant: { slug: 'demo-storehub' } }))).pass.locations).toBeUndefined()
    expect((await passJson(make({ nearby, tenant: { slug: 'otra', config: { demo: true } } }))).pass.locations).toBeUndefined()
    expect((await passJson(make({ nearby, card: { demoExpiresAt: new Date(Date.now() + 3600_000) } }))).pass.locations).toBeUndefined()
    const demo = await passJson(make({ nearby, tenant: { slug: 'demo-storehub' } }))
    expect(demo.data.nearby).toBeUndefined() // ni siquiera "configurada": el pase demo queda como siempre
  })
})

describe('Google: el PATCH con ubicación no lleva mensajes ni cambia otros campos', () => {
  it('merchantLocations solo con punto; null para limpiar; nada si el programa nunca tuvo punto', async () => {
    const { buildObjectPayload, buildObjectPatch } = await import('../lib/loyalty/google-pass.js')
    const build = async (r: Rows) => { rows = r; const { buildPassData } = await import('../lib/loyalty/pass-builder.js'); return buildPassData(cardRow, null) }
    const obj = (d: any) => buildObjectPayload(d, 'issuer', 'p1', { heroUri: null }) as any

    const never = obj(await build(make()))
    const off = obj(await build(make({ nearby: { enabled: false, message: '', location: LOC } })))
    const on = obj(await build(make({ nearby: { enabled: true, message: '', location: LOC } })))

    expect('merchantLocations' in never).toBe(false) // PATCH de hoy, sin cambios
    expect(off.merchantLocations).toBeNull() // lo limpia en Google
    expect(on.merchantLocations).toEqual([{ latitude: 19.4326, longitude: -99.1332 }])
    expect(buildObjectPatch(on).merchantLocations).toEqual(on.merchantLocations)

    // fuera de merchantLocations el objeto es idéntico; sin mensajes nuevos ni preferencia de notificación
    const strip = ({ merchantLocations, ...rest }: any) => rest
    expect(strip(on)).toEqual(strip(never))
    expect(strip(off)).toEqual(strip(never))
    for (const o of [on, off]) { expect(o.notifyPreference).toBeUndefined(); expect(o.messages).toBeUndefined() }
  })
})
