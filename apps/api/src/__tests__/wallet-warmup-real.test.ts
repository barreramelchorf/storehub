import { describe, it, expect, beforeAll, vi } from 'vitest'

// The pass build itself needs no database; warmup.ts imports it only to list programs.
vi.mock('@storehub/db', () => ({ db: {} }))
import forge from 'node-forge'

// Unlike wallet-warmup.test.ts (everything mocked), this one builds a REAL signed pass with passkit: the synthetic
// data must satisfy passkit's own validation (e.g. an authentication token of at least 16 characters).

function selfSigned(cn: string, signer?: { key: forge.pki.rsa.PrivateKey; cert: forge.pki.Certificate }) {
  const keys = forge.pki.rsa.generateKeyPair(1024)
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey; cert.serialNumber = String(Math.floor(Math.random() * 1e9))
  cert.validity.notBefore = new Date(Date.now() - 3600_000); cert.validity.notAfter = new Date(Date.now() + 86400_000)
  cert.setSubject([{ name: 'commonName', value: cn }]); cert.setIssuer(signer ? signer.cert.subject.attributes : [{ name: 'commonName', value: cn }])
  cert.sign(signer ? signer.key : keys.privateKey)
  return { key: keys.privateKey, cert }
}

describe('precalentamiento: el pase sintético es válido para passkit', () => {
  beforeAll(() => {
    const ca = selfSigned('Fake WWDR')
    const leaf = selfSigned('Pass Type ID: pass.test.warmup', ca)
    process.env.APPLE_PASS_TYPE_ID = 'pass.test.warmup'
    process.env.APPLE_TEAM_ID = 'TEAM123456'
    process.env.APPLE_WWDR_CERT = forge.pki.certificateToPem(ca.cert)
    process.env.APPLE_PASS_CERT = forge.pki.certificateToPem(leaf.cert)
    process.env.APPLE_PASS_KEY = forge.pki.privateKeyToPem(leaf.key)
  })

  it('buildApplePass arma y firma el pase sintético (con y sin marca de programa)', async () => {
    const { buildApplePass } = await import('../lib/loyalty/apple-pass')
    const { syntheticPass } = await import('../lib/loyalty/warmup')
    for (const [points, threshold] of [[0, 8], [1, 8], [0, null]] as const) {
      const buf = await buildApplePass(syntheticPass({ programName: 'warmup', businessName: 'Tienda', branding: { bgColor: '#112233' } }, points, threshold))
      expect(buf.subarray(0, 2).toString()).toBe('PK') // zip
      expect(buf.length).toBeGreaterThan(1000)
    }
  }, 60_000)
})
