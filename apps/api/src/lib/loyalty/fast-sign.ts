/**
 * Native RSA signing for Apple Wallet passes.
 *
 * passkit-generator builds the pass signature (PKCS#7 / CMS, detached) with node-forge, which does the
 * RSA private-key operation in pure JavaScript: 1.2-3.6 s per pass on the server's CPU (measured
 * 2026-12-04), most of the time a customer waits after tapping "Agregar a Apple Wallet".
 *
 * forge still builds the whole CMS structure (attributes, certificates, ASN.1). Only the final
 * `key.sign(md, 'RSASSA-PKCS1-V1_5')` call is replaced by Node's crypto (OpenSSL). RSASSA-PKCS1-v1_5
 * is deterministic, so the signature bytes are identical to forge's (checked in fast-sign.test.ts).
 *
 * passkit parses the key with `forge.pki.decryptRsaPrivateKey(pem, passphrase)`; we wrap that function
 * so the returned key signs natively. passkit and this module import the same node-forge copy
 * (pinned to the same version in package.json), so the wrapper applies to passkit's calls.
 */
import crypto from 'node:crypto'
import forge from 'node-forge'

// DER prefix of DigestInfo (RFC 8017 §9.2, note 1) per hash; the digest bytes follow it.
const DIGEST_INFO_PREFIX: Record<string, string> = {
  sha1: '3021300906052b0e03021a05000414',
  sha256: '3031300d060960864801650304020105000420',
}

// forge's typings declare sign(md | string); passkit/pkcs7 always pass a MessageDigest.
type ForgeKey = Omit<forge.pki.rsa.PrivateKey, 'sign'> & { sign: (md: forge.md.MessageDigest, scheme?: unknown) => string }

/** Makes `key.sign` use Node's crypto for RSASSA-PKCS1-v1_5; any other scheme keeps forge's code. */
export function withNativeSign(key: ForgeKey, pem: string, passphrase?: string): ForgeKey {
  const nodeKey = crypto.createPrivateKey(passphrase ? { key: pem, passphrase } : { key: pem })
  const forgeSign = key.sign.bind(key) as ForgeKey['sign']
  key.sign = (md, scheme) => {
    const prefix = DIGEST_INFO_PREFIX[md.algorithm]
    if ((scheme !== undefined && scheme !== 'RSASSA-PKCS1-V1_5') || !prefix) return forgeSign(md, scheme)
    const digestInfo = Buffer.concat([Buffer.from(prefix, 'hex'), Buffer.from(md.digest().getBytes(), 'binary')])
    // privateEncrypt with PKCS#1 v1.5 padding (block type 1) over DigestInfo = RSASSA-PKCS1-v1_5.
    const sig = crypto.privateEncrypt({ key: nodeKey, padding: crypto.constants.RSA_PKCS1_PADDING }, digestInfo)
    return sig.toString('binary') // forge works with binary strings
  }
  return key
}

let installed = false
/** Idempotent: wraps forge.pki.decryptRsaPrivateKey once per process. */
export function installNativePassSigning() {
  if (installed) return
  installed = true
  const original = forge.pki.decryptRsaPrivateKey.bind(forge.pki)
  forge.pki.decryptRsaPrivateKey = ((pem: string, passphrase?: string) => {
    const key = original(pem, passphrase) as unknown as ForgeKey | null
    if (!key) return key as never
    try {
      return withNativeSign(key, pem, passphrase) as unknown as forge.pki.rsa.PrivateKey
    } catch {
      return key as unknown as forge.pki.rsa.PrivateKey // Node could not load the key: keep forge's (slower) signing rather than failing the pass
    }
  }) as typeof forge.pki.decryptRsaPrivateKey
}
