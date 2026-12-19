import forge from 'node-forge'
import zlib from 'node:zlib'

// A throwaway self-signed certificate (never Apple's): enough to build and sign a real .pkpass and read its pass.json.
export function setupTestAppleEnv() {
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
}

/** Reads one file of a zip (stored or deflated) by name. */
export function zipEntry(buf: Buffer, name: string): Buffer | null {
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

