import { describe, it, expect } from 'vitest'
import crypto from 'node:crypto'
import forge from 'node-forge'
import { withNativeSign, installNativePassSigning } from '../lib/loyalty/fast-sign'

function sha1Of(text: string) { const md = forge.md.sha1.create(); md.update(text); return md }

describe('firma nativa de pases (fast-sign)', () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()

  it('produce exactamente la misma firma que node-forge (RSASSA-PKCS1-v1_5, SHA-1 y SHA-256)', () => {
    for (const make of [() => sha1Of('manifest'), () => { const md = forge.md.sha256.create(); md.update('manifest'); return md }]) {
      const forgeKey = forge.pki.privateKeyFromPem(pem) as any
      const expected = forgeKey.sign(make(), 'RSASSA-PKCS1-V1_5')
      const fast = withNativeSign(forge.pki.privateKeyFromPem(pem) as any, pem)
      expect(Buffer.from(fast.sign(make(), 'RSASSA-PKCS1-V1_5'), 'binary').toString('hex'))
        .toBe(Buffer.from(expected, 'binary').toString('hex'))
    }
  })

  it('funciona con llave cifrada y la reconoce passkit vía decryptRsaPrivateKey', () => {
    const encrypted = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'clave-de-prueba' }).toString()
    const expected = (forge.pki.privateKeyFromPem(pem) as any).sign(sha1Of('x'), 'RSASSA-PKCS1-V1_5')
    installNativePassSigning(); installNativePassSigning() // idempotente
    const key = forge.pki.decryptRsaPrivateKey(encrypted, 'clave-de-prueba') as any
    expect(Buffer.from(key.sign(sha1Of('x'), 'RSASSA-PKCS1-V1_5'), 'binary').equals(Buffer.from(expected, 'binary'))).toBe(true)
  })

  it('la firma PKCS#7 completa verifica con el certificado', () => {
    installNativePassSigning()
    const keys = forge.pki.rsa.generateKeyPair(1024)
    const cert = forge.pki.createCertificate(); cert.publicKey = keys.publicKey; cert.serialNumber = '01'
    cert.validity.notBefore = new Date(); cert.validity.notAfter = new Date(Date.now() + 86400000)
    cert.setSubject([{ name: 'commonName', value: 'prueba' }]); cert.setIssuer([{ name: 'commonName', value: 'prueba' }]); cert.sign(keys.privateKey)
    const keyPem = forge.pki.privateKeyToPem(keys.privateKey)
    const sd = forge.pkcs7.createSignedData(); sd.content = forge.util.createBuffer('{"pass.json":"abc"}')
    sd.addCertificate(cert)
    sd.addSigner({ key: forge.pki.decryptRsaPrivateKey(keyPem) as any, certificate: cert, digestAlgorithm: forge.pki.oids.sha1,
      authenticatedAttributes: [{ type: forge.pki.oids.contentType, value: forge.pki.oids.data }, { type: forge.pki.oids.messageDigest }, { type: forge.pki.oids.signingTime }] })
    sd.sign({ detached: true })
    // Verify the signer's signature over the authenticated attributes with Node's crypto.
    const signer: any = (sd as any).signers[0]
    const attrsDer = forge.asn1.toDer(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, signer.authenticatedAttributesAsn1.value)).getBytes()
    const ok = crypto.verify('sha1', Buffer.from(attrsDer, 'binary'), forge.pki.publicKeyToPem(keys.publicKey), Buffer.from(signer.signature, 'binary'))
    expect(ok).toBe(true)
  })
})

describe('memo de llaves y certificados', () => {
  it('reutiliza la llave y el certificado ya leídos, y sigue firmando igual', () => {
    installNativePassSigning()
    const keys = forge.pki.rsa.generateKeyPair(1024)
    const pem = forge.pki.privateKeyToPem(keys.privateKey)
    const cert = forge.pki.createCertificate(); cert.publicKey = keys.publicKey; cert.serialNumber = '02'
    cert.validity.notBefore = new Date(); cert.validity.notAfter = new Date(Date.now() + 86400000); cert.sign(keys.privateKey)
    const certPem = forge.pki.certificateToPem(cert)
    expect(forge.pki.decryptRsaPrivateKey(pem)).toBe(forge.pki.decryptRsaPrivateKey(pem))
    expect(forge.pki.certificateFromPem(certPem)).toBe(forge.pki.certificateFromPem(certPem))
    const md = forge.md.sha1.create(); md.update('y')
    const expected = keys.privateKey.sign(md)
    const md2 = forge.md.sha1.create(); md2.update('y')
    expect((forge.pki.decryptRsaPrivateKey(pem) as any).sign(md2, 'RSASSA-PKCS1-V1_5')).toBe(expected)
  })
})
