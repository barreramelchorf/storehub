import { describe, it, expect, beforeAll } from 'vitest'
import forge from 'node-forge'
import zlib from 'node:zlib'

// A throwaway self-signed certificate (never Apple's): enough to build and sign a real .pkpass and read its pass.json.
beforeAll(() => {
  const keys = forge.pki.rsa.generateKeyPair(1024)
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = '01'
  cert.validity.notBefore = new Date(Date.now() - 86400_000)
  cert.validity.notAfter = new Date(Date.now() + 86400_000)
  const attrs = [{ name: 'commonName', value: 'test.invalid' }]
  cert.setSubject(attrs); cert.setIssuer(attrs)
  cert.sign(keys.privateKey, forge.md.sha256.create())
  process.env.APPLE_PASS_TYPE_ID = 'pass.test.invalid'
  process.env.APPLE_TEAM_ID = 'TEST000000'
  process.env.APPLE_PASS_CERT = forge.pki.certificateToPem(cert)
  process.env.APPLE_PASS_KEY = forge.pki.privateKeyToPem(keys.privateKey)
  process.env.APPLE_WWDR_CERT = forge.pki.certificateToPem(cert)
  process.env.LOYALTY_WEB_SERVICE_URL = 'https://storehub.test'
})

/** Reads one file of a zip (stored or deflated) by name. */
function zipEntry(buf: Buffer, name: string): Buffer | null {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  let off = buf.readUInt32LE(eocd + 16)
  const count = buf.readUInt16LE(eocd + 10)
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(off + 10), csize = buf.readUInt32LE(off + 20)
    const nlen = buf.readUInt16LE(off + 28), xlen = buf.readUInt16LE(off + 30), clen = buf.readUInt16LE(off + 32), lho = buf.readUInt32LE(off + 42)
    const fname = buf.subarray(off + 46, off + 46 + nlen).toString()
    if (fname === name) {
      const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28)
      const data = buf.subarray(start, start + csize)
      return method === 0 ? data : zlib.inflateRawSync(data)
    }
    off += 46 + nlen + xlen + clen
  }
  return null
}

const base = {
  cardId: 'c1', memberCode: 'ABCD2345', serialNumber: 'serial-1', authToken: 'tok-0123456789abcdef0123', programName: 'Regalo Xalli', businessName: 'Xalli',
  customerName: 'Ana López', branding: { bgColor: '#112233' }, offer: null, lastNotice: null, notices: { earn: null, prize: null, redeem: null },
}

describe('pase de Apple (.pkpass firmado con un certificado de prueba)', () => {
  it('regalo: saldo en el campo principal, sin tira de sellos, sin campos de premio', async () => {
    const { buildApplePass } = await import('../lib/loyalty/apple-pass.js')
    const buf = await buildApplePass({ ...base, cardType: 'gift', balanceCents: 125050, points: 4, rewardThreshold: null, rewardDescription: null } as any)
    const pass = JSON.parse(zipEntry(buf, 'pass.json')!.toString())
    expect(pass.storeCard.primaryFields).toEqual([{ key: 'balance', label: 'SALDO', value: '$1,250.50' }])
    expect(pass.storeCard.secondaryFields ?? []).toEqual([])
    expect(JSON.stringify(pass)).not.toContain('PREMIOS')
    expect(zipEntry(buf, 'strip.png')).toBeNull()
    expect(pass.barcodes[0].message).toBe('ABCD2345')
    // No placeholder values in the new fields (a "—" once reached real iPhones): the notice field only exists with text.
    expect(pass.storeCard.backFields.find((f: any) => f.key === 'notice')).toBeUndefined()
  })
  it('regalo: aunque le llegue un sello por otro camino, el pase solo muestra el saldo', async () => {
    const { buildApplePass } = await import('../lib/loyalty/apple-pass.js')
    const buf = await buildApplePass({ ...base, cardType: 'gift', balanceCents: 0, points: 12, rewardThreshold: 10, rewardDescription: 'Café' } as any)
    const pass = JSON.parse(zipEntry(buf, 'pass.json')!.toString())
    expect(pass.storeCard.primaryFields[0].value).toBe('$0.00')
    expect(JSON.stringify(pass)).not.toContain('PREMIOS')
    expect(pass.storeCard.backFields.find((f: any) => f.key === 'reward')).toBeUndefined()
  })
  it('cashback: saldo en el principal y la regla en un campo fijo', async () => {
    const { buildApplePass } = await import('../lib/loyalty/apple-pass.js')
    const buf = await buildApplePass({ ...base, cardType: 'cashback', balanceCents: 4500, points: 0, rewardThreshold: null, rewardDescription: null, cashbackPercentBp: 500 } as any)
    const pass = JSON.parse(zipEntry(buf, 'pass.json')!.toString())
    expect(pass.storeCard.primaryFields).toEqual([{ key: 'balance', label: 'SALDO', value: '$45.00' }])
    expect(pass.storeCard.secondaryFields).toEqual([{ key: 'cashback', label: 'CASHBACK', value: '5 % de tus compras' }])
    expect(zipEntry(buf, 'strip.png')).toBeNull()
  })
  it('cupón: la oferta en el principal; usos solo si son varios; vencimiento nativo; usado = pase inválido', async () => {
    const { buildApplePass } = await import('../lib/loyalty/apple-pass.js')
    const exp = new Date('2027-01-01T05:59:59.999Z')
    const coupon = { description: '2x1 en cafés', usesLeft: 2, totalUses: 3, expiresAt: exp, state: 'available' }
    let pass = JSON.parse(zipEntry(await buildApplePass({ ...base, cardType: 'coupon', balanceCents: 0, points: 0, coupon } as any), 'pass.json')!.toString())
    expect(pass.storeCard.primaryFields).toEqual([{ key: 'coupon', label: 'CUPÓN', value: '2x1 en cafés' }])
    expect(pass.storeCard.secondaryFields).toEqual([{ key: 'uses', label: 'USOS', value: '2 de 3' }, { key: 'expires', label: 'VENCE', value: '31 dic 2026' }])
    expect(new Date(pass.expirationDate).toISOString()).toBe('2027-01-01T05:59:59.999Z')
    expect(pass.voided).toBeUndefined()
    // Single use and no expiry: neither field nor expirationDate.
    pass = JSON.parse(zipEntry(await buildApplePass({ ...base, cardType: 'coupon', balanceCents: 0, points: 0, coupon: { ...coupon, totalUses: 1, usesLeft: 1, expiresAt: null } } as any), 'pass.json')!.toString())
    expect(pass.storeCard.secondaryFields ?? []).toEqual([])
    expect(pass.expirationDate).toBeUndefined()
    pass = JSON.parse(zipEntry(await buildApplePass({ ...base, cardType: 'coupon', balanceCents: 0, points: 0, voided: true, coupon: { ...coupon, usesLeft: 0, state: 'used' } } as any), 'pass.json')!.toString())
    expect(pass.voided).toBe(true)
  })
  it('descuento: el % en el principal; condición y vencimiento solo si existen', async () => {
    const { buildApplePass } = await import('../lib/loyalty/apple-pass.js')
    const exp = new Date('2027-07-01T05:59:59.999Z')
    let pass = JSON.parse(zipEntry(await buildApplePass({ ...base, cardType: 'discount', balanceCents: 0, points: 3, rewardThreshold: 5, rewardDescription: 'x', discount: { percentText: '10 %', conditions: 'en bebidas', expiresAt: exp } } as any), 'pass.json')!.toString())
    expect(pass.storeCard.primaryFields).toEqual([{ key: 'discount', label: 'DESCUENTO', value: '10 %' }])
    expect(pass.storeCard.secondaryFields).toEqual([{ key: 'conditions', label: 'APLICA', value: 'en bebidas' }, { key: 'expires', label: 'VENCE', value: '30 jun 2027' }])
    expect(pass.storeCard.backFields.find((f: any) => f.key === 'reward')).toBeUndefined()
    expect(pass.expirationDate).toBeDefined()
    pass = JSON.parse(zipEntry(await buildApplePass({ ...base, cardType: 'discount', balanceCents: 0, points: 0, discount: { percentText: '10 %', conditions: '', expiresAt: null } } as any), 'pass.json')!.toString())
    expect(pass.storeCard.secondaryFields ?? []).toEqual([])
    expect(pass.expirationDate).toBeUndefined()
    expect(zipEntry(await buildApplePass({ ...base, cardType: 'discount', balanceCents: 0, points: 3, rewardThreshold: 5, discount: { percentText: '10 %', conditions: '', expiresAt: null } } as any), 'strip.png')).toBeNull()
  })
  it('saldo con vencimiento: VENCE como texto, sin expirationDate', async () => {
    const { buildApplePass } = await import('../lib/loyalty/apple-pass.js')
    const pass = JSON.parse(zipEntry(await buildApplePass({ ...base, cardType: 'gift', balanceCents: 5000, points: 0, balanceExpiresAt: new Date('2027-01-01T05:59:59.999Z') } as any), 'pass.json')!.toString())
    expect(pass.storeCard.secondaryFields).toEqual([{ key: 'expires', label: 'VENCE', value: '31 dic 2026' }])
    expect(pass.expirationDate).toBeUndefined()
  })
  it('sellos: mismos campos que antes (contador, premios, premio en el reverso)', async () => {
    const { buildApplePass } = await import('../lib/loyalty/apple-pass.js')
    const buf = await buildApplePass({ ...base, cardType: 'stamps', balanceCents: 0, points: 3, rewardThreshold: 10, rewardDescription: 'Café' } as any)
    const pass = JSON.parse(zipEntry(buf, 'pass.json')!.toString())
    expect(pass.storeCard.secondaryFields).toEqual([{ key: 'points', label: 'SELLOS', value: '3 de 10' }, { key: 'prizes', label: 'PREMIOS', value: 0 }])
    expect(pass.storeCard.primaryFields ?? []).toEqual([])
    expect(zipEntry(buf, 'strip.png')).not.toBeNull()
    expect(pass.storeCard.backFields.map((f: any) => f.key)).toEqual(['offer', 'reward', 'member', 'program'])
  })
})
