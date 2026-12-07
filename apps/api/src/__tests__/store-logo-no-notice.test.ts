import { describe, it, expect, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'

vi.mock('@storehub/db', () => ({ db: { query: {} } }))

// "Tus clientes no reciben ningún aviso" al cambiar el logo. Lo que se puede comprobar sin teléfono:
// el pase de Apple cambia SOLO en las imágenes (ningún campo ni changeMessage) y la clase/objeto de
// Google no llevan mensajes ni preferencia de notificación. Lo que falta es verlo en un teléfono real.

const have = (cmd: string) => { try { execFileSync('which', [cmd]); return true } catch { return false } }
const canRun = have('openssl') && have('unzip')

const TENANT = '11111111-1111-4111-8111-111111111111'

describe.skipIf(!canRun)('cambiar el logo no cambia ningún campo del pase de Apple', () => {
  it('pass.json es idéntico con dos logos distintos (solo cambian las imágenes)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'logo-pass-'))
    try {
      const gen = (name: string) => {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dir}/${name}.key`, '-out', `${dir}/${name}.crt`, '-subj', `/CN=${name}`, '-days', '2'], { stdio: 'ignore' })
        return { key: readFileSync(`${dir}/${name}.key`, 'utf8'), crt: readFileSync(`${dir}/${name}.crt`, 'utf8') }
      }
      const signer = gen('signer'); const wwdr = gen('wwdr')
      Object.assign(process.env, { APPLE_PASS_TYPE_ID: 'pass.test.invalid', APPLE_TEAM_ID: 'TEAM000000', APPLE_PASS_CERT: signer.crt, APPLE_PASS_KEY: signer.key, APPLE_WWDR_CERT: wwdr.crt })

      const { normalizeLogo, logoFileUrl } = await import('../lib/branding/logo-image.js')
      const { saveLogo, setLogoReaderForTests } = await import('../lib/branding/logo-store.js')
      const { setAssetStoreForTests } = await import('../lib/loyalty/wallet-assets.js')
      const { buildApplePass } = await import('../lib/loyalty/apple-pass.js')

      const files = new Map<string, Buffer>()
      setAssetStoreForTests({
        exists: async (k) => files.has(k), put: async (k, b) => { files.set(k, b) },
        list: async () => [], remove: async () => {},
      })
      setLogoReaderForTests(async (k) => files.get(k)!)
      const mk = async (color: string) => {
        const logo = await normalizeLogo(await sharp({ create: { width: 900, height: 900, channels: 3, background: color } }).png().toBuffer())
        await saveLogo(TENANT, logo)
        return logoFileUrl(TENANT, logo.hash, 'master')
      }
      const data = (logoUrl?: string): any => ({
        cardId: 'c1', memberCode: 'ABCD1234', serialNumber: 'serial-1', authToken: 'a'.repeat(32),
        programName: 'Puntos', businessName: 'Tienda', customerName: 'Cliente', points: 3, rewardThreshold: 5,
        rewardDescription: 'Café gratis', lastNotice: 'Llevas 3 de 5 sellos', branding: { logoUrl, bgColor: '#1f2937' },
      })
      const passJson = async (logoUrl?: string) => {
        const buf = await buildApplePass(data(logoUrl))
        writeFileSync(`${dir}/p.pkpass`, buf)
        const read = (f: string) => execFileSync('unzip', ['-p', `${dir}/p.pkpass`, f])
        return { pass: JSON.parse(read('pass.json').toString()), manifest: JSON.parse(read('manifest.json').toString()) as Record<string, string> }
      }

      const a = await passJson(await mk('#cc0000'))
      const b = await passJson(await mk('#0000cc'))
      const none = await passJson(undefined) // el sello de respaldo (quitar el logo)
      expect(b.pass).toEqual(a.pass)
      expect(none.pass).toEqual(a.pass)
      // ...y lo que cambia son solo las imágenes
      const changed = Object.keys(a.manifest).filter((f) => a.manifest[f] !== b.manifest[f])
      expect(changed.length).toBeGreaterThan(0)
      expect(changed.every((f) => /^(logo|icon)(@[23]x)?\.png$/.test(f))).toBe(true)
      // los únicos campos que avisan al cambiar su valor (oferta y "Último aviso") no cambian con el logo: son idénticos arriba
      const fields = [...(a.pass.storeCard.primaryFields ?? []), ...(a.pass.storeCard.secondaryFields ?? []), ...(a.pass.storeCard.auxiliaryFields ?? []), ...(a.pass.storeCard.backFields ?? [])]
      expect(fields.filter((f: any) => f.changeMessage).map((f: any) => f.key).sort()).toEqual(['notice', 'offer'])
      setAssetStoreForTests(null); setLogoReaderForTests(null)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      for (const k of ['APPLE_PASS_TYPE_ID', 'APPLE_TEAM_ID', 'APPLE_PASS_CERT', 'APPLE_PASS_KEY', 'APPLE_WWDR_CERT']) delete process.env[k]
    }
  }, 60_000)
})

describe('la clase y el objeto de Google no notifican al cambiar el logo', () => {
  it('la clase no define notifyPreference ni mensajes; el objeto sin oferta no lleva mensajes', async () => {
    const { buildClassPayload, buildObjectPayload } = await import('../lib/loyalty/google-pass.js')
    const branding = { logoUrl: undefined, bgColor: '#1f2937' }
    const cls = buildClassPayload({ programName: 'P', businessName: 'N', branding }, 'issuer', 'prog', { logoUri: 'https://x/logo.png' }) as any
    expect(cls.notifyPreference).toBeUndefined()
    expect(cls.messages).toBeUndefined()
    const obj = buildObjectPayload({
      cardId: 'c', memberCode: 'ABCD1234', serialNumber: 's', authToken: 't', programName: 'P', businessName: 'N', customerName: 'C',
      points: 1, rewardThreshold: 5, branding,
    } as any, 'issuer', 'prog', { heroUri: null }) as any
    expect(obj.messages).toBeUndefined()
    expect(obj.notifyPreference).toBeUndefined()
  })
})
