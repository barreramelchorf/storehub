import { describe, it, expect, beforeEach, vi } from 'vitest'
import sharp from 'sharp'

vi.mock('@storehub/db', () => ({ db: { query: {} } }))

const { normalizeLogo, findLogoBox, parseCrop, LogoError, parseManagedLogoUrl, logoIconUrl, logoFileUrl } = await import('../lib/branding/logo-image.js')
const { saveLogo, pruneUnusedLogos, managedLogoProblem, setLogoReaderForTests, readLogoMaster, isMissingObject } = await import('../lib/branding/logo-store.js')
const { setAssetStoreForTests } = await import('../lib/loyalty/wallet-assets.js')
const { appleLogoFiles, googleLogoPng, appleLogoFilesFor, googleManagedLogoUrl } = await import('../lib/loyalty/logo-images.js')

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

async function png(w: number, h: number, color = '#ff0000', alpha = 1) {
  return sharp({ create: { width: w, height: h, channels: 4, background: { r: 255, g: 0, b: 0, alpha } } }).png().toBuffer()
}
async function jpeg(w: number, h: number) {
  return sharp({ create: { width: w, height: h, channels: 3, background: { r: 250, g: 250, b: 250 } } }).jpeg().toBuffer()
}

function fakeStore() {
  const files = new Map<string, { body: Buffer; at: Date }>()
  return {
    files,
    store: {
      exists: async (k: string) => files.has(k),
      put: async (k: string, b: Buffer) => { files.set(k, { body: b, at: new Date() }) },
      list: async (prefix: string) => [...files].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({ key, lastModified: v.at })),
      remove: async (k: string) => { files.delete(k) },
    },
  }
}

describe('logo: validación de la imagen subida', () => {
  it('acepta PNG, JPEG y WebP y entrega siempre un PNG de máximo 1024 px', async () => {
    for (const buf of [await png(1200, 1200), await jpeg(2000, 800), await sharp(await png(900, 900)).webp().toBuffer()]) {
      const out = await normalizeLogo(buf)
      const meta = await sharp(out.master).metadata()
      expect(meta.format).toBe('png')
      expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(1024)
      expect(out.hash).toMatch(/^[0-9a-f]{32}$/)
    }
  })
  it('rechaza SVG (aunque se llame .png), GIF, texto y archivos vacíos, con mensaje en español', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900"><script>alert(1)</script></svg>')
    const gif = await sharp(await png(900, 900)).gif().toBuffer()
    for (const bad of [svg, gif, Buffer.from('hola'), Buffer.alloc(0)]) {
      await expect(normalizeLogo(bad)).rejects.toBeInstanceOf(LogoError)
    }
    await expect(normalizeLogo(svg)).rejects.toThrow(/imagen que podamos usar/)
    await expect(normalizeLogo(Buffer.alloc(0))).rejects.toThrow(/llegó vacía/)
  })
  it('rechaza más de 10 MB y las imágenes con demasiados píxeles', async () => {
    await expect(normalizeLogo(Buffer.alloc(10 * 1024 * 1024 + 1))).rejects.toThrow(/10 MB/)
    // 7000x7000 = 49 MP > 40 MP; el PNG de un solo color pesa poco, así que llega al límite de píxeles
    const huge = await sharp({ create: { width: 7000, height: 7000, channels: 3, background: '#fff' } }).png({ compressionLevel: 9 }).toBuffer()
    await expect(normalizeLogo(huge)).rejects.toThrow(/demasiado grande/)
  })
  it('exige 660 px por el lado largo: un logo ancho de 800x200 pasa, uno de 500x500 no', async () => {
    await expect(normalizeLogo(await png(800, 200))).resolves.toBeTruthy()
    await expect(normalizeLogo(await png(500, 500))).rejects.toThrow(/muy chica/)
  })
  it('una foto grande de celular se reduce en el servidor a 1024 px, sin agrandar las chicas', async () => {
    const big = await normalizeLogo(await jpeg(4032, 3024))
    expect([big.width, big.height]).toEqual([1024, 768])
    const small = await normalizeLogo(await png(700, 700))
    expect([small.width, small.height]).toEqual([700, 700])
  })
  it('respeta la orientación EXIF al medir y al guardar', async () => {
    const rotated = await sharp(await jpeg(1000, 700)).withMetadata({ orientation: 6 }).jpeg().toBuffer()
    const out = await normalizeLogo(rotated)
    expect([out.width, out.height]).toEqual([700, 1000])
  })
  it('quita metadatos y el mismo contenido da el mismo nombre', async () => {
    const withExif = await sharp(await png(800, 800)).withMetadata({ exif: { IFD0: { Copyright: 'secreto' } } }).png().toBuffer()
    const a = await normalizeLogo(withExif)
    const b = await normalizeLogo(await png(800, 800))
    expect(a.hash).toBe(b.hash)
    expect((await sharp(a.master).metadata()).exif).toBeUndefined()
    expect(a.master.toString('latin1')).not.toContain('secreto')
  })
  it('favicon 32x32 y apple-touch-icon 180x180 sin transparencia', async () => {
    const out = await normalizeLogo(await png(900, 600, '#ff0000', 0.5))
    expect(await sharp(out.icon32).metadata()).toMatchObject({ width: 32, height: 32 })
    const touch = await sharp(out.icon180).metadata()
    expect([touch.width, touch.height, touch.hasAlpha]).toEqual([180, 180, false])
  })
})

describe('logo: URLs', () => {
  const hash = 'a'.repeat(32)
  const rel = logoFileUrl(TENANT, hash, 'master')
  it('reconoce la URL relativa y la absoluta del maestro; el resto no es nuestro', () => {
    expect(parseManagedLogoUrl(rel)).toMatchObject({ tenantId: TENANT, hash })
    expect(parseManagedLogoUrl(`https://storehub.example${rel}`)).toMatchObject({ tenantId: TENANT, hash })
    expect(parseManagedLogoUrl('/api/public/storage/tenants/x/products/a.webp')).toBeNull()
    expect(parseManagedLogoUrl(`/api/public/storage/tenants/${TENANT}/logo/${hash}/../../x/master.png`)).toBeNull()
    expect(parseManagedLogoUrl('https://otro.example/logo.png')).toBeNull()
    expect(parseManagedLogoUrl('')).toBeNull()
  })
  it('iconos: los de la carpeta si es nuestro; la URL original si es un logo viejo', () => {
    expect(logoIconUrl(rel, 32)).toBe(`/api/public/storage/tenants/${TENANT}/logo/${hash}/icon-32.png`)
    expect(logoIconUrl(rel, 180)).toContain('/icon-180.png')
    expect(logoIconUrl('https://h/old.png', 32)).toBe('https://h/old.png')
    expect(logoIconUrl(undefined, 32)).toBeNull()
  })
})

describe('logo: almacenamiento y limpieza', () => {
  let fake: ReturnType<typeof fakeStore>
  beforeEach(() => { fake = fakeStore(); setAssetStoreForTests(fake.store) })

  it('guarda maestro e iconos en la carpeta del tenant; repetir no cambia nada', async () => {
    const logo = await normalizeLogo(await png(900, 900))
    const key = await saveLogo(TENANT, logo)
    expect(key).toBe(`tenants/${TENANT}/logo/${logo.hash}/master.png`)
    expect([...fake.files.keys()].sort()).toEqual([`${key.replace('master', 'icon-180')}`, `${key.replace('master', 'icon-32')}`, key].sort())
    const before = fake.files.get(key)!.at
    await saveLogo(TENANT, logo)
    expect(fake.files.get(key)!.at).toBe(before)
  })

  it('managedLogoProblem: archivo de otra tienda o ya borrado se rechaza; lo que no es nuestro lo decide otra regla', async () => {
    const logo = await normalizeLogo(await png(900, 900))
    await saveLogo(TENANT, logo)
    const mine = logoFileUrl(TENANT, logo.hash, 'master')
    expect(await managedLogoProblem(mine, TENANT)).toBeNull()
    expect(await managedLogoProblem(mine, OTHER)).toMatch(/no pertenece/)
    expect(await managedLogoProblem(logoFileUrl(TENANT, 'b'.repeat(32), 'master'), TENANT)).toMatch(/ya no está disponible/)
    expect(await managedLogoProblem('https://externo.example/x.png', TENANT)).toBeNull()
    expect(await managedLogoProblem(undefined, TENANT)).toBeNull()
    // Foto o PDF de otra tienda no sirve como logo; un archivo propio o una ruta sin tienda lo decide otra regla.
    expect(await managedLogoProblem(`/api/public/storage/tenants/${OTHER}/products/x.webp`, TENANT)).toMatch(/no pertenece/)
    expect(await managedLogoProblem(`/api/public/storage/tenants/${TENANT}/products/x.webp`, TENANT)).toBeNull()
    expect(await managedLogoProblem('/api/public/storage/logo.png', TENANT)).toBeNull()
  })

  it('limpieza: borra solo lo viejo y sin uso, dentro del tenant, y nunca lo que no es carpeta de logo', async () => {
    const DAY = 24 * 3600 * 1000
    const now = Date.now()
    const put = (key: string, ageDays: number) => fake.files.set(key, { body: Buffer.from('x'), at: new Date(now - ageDays * DAY) })
    const h = (c: string) => c.repeat(32)
    for (const f of ['master', 'icon-32', 'icon-180']) {
      put(`tenants/${TENANT}/logo/${h('a')}/${f}.png`, 30) // en uso
      put(`tenants/${TENANT}/logo/${h('b')}/${f}.png`, 30) // sin uso y viejo → se borra
      put(`tenants/${TENANT}/logo/${h('c')}/${f}.png`, 2)  // sin uso pero reciente → se queda
    }
    put(`tenants/${TENANT}/products/foto.webp`, 90)        // no es logo → intacto
    put(`tenants/${OTHER}/logo/${h('d')}/master.png`, 90)   // otro tenant → intacto
    put(`loyalty-assets/${h('e')}.png`, 90)                 // imágenes de Google → intacto
    const removed = await pruneUnusedLogos(TENANT, { now, referenced: new Set([h('a')]) })
    expect(removed).toBe(1)
    const left = [...fake.files.keys()]
    expect(left.some((k) => k.includes(`/${h('b')}/`))).toBe(false)
    expect(left.filter((k) => k.includes(`/${h('a')}/`))).toHaveLength(3)
    expect(left.filter((k) => k.includes(`/${h('c')}/`))).toHaveLength(3)
    expect(left).toContain(`tenants/${TENANT}/products/foto.webp`)
    expect(left).toContain(`tenants/${OTHER}/logo/${h('d')}/master.png`)
    expect(left).toContain(`loyalty-assets/${h('e')}.png`)
  })

  it('un error de almacenamiento al leer el maestro se propaga; "no existe" se distingue', async () => {
    setLogoReaderForTests(async () => { throw Object.assign(new Error('boom'), { code: 'NoSuchKey' }) })
    await expect(readLogoMaster('k1')).rejects.toSatisfy((e) => isMissingObject(e))
    setLogoReaderForTests(async () => { throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }) })
    await expect(readLogoMaster('k2')).rejects.toSatisfy((e) => !isMissingObject(e))
    setLogoReaderForTests(null)
  })
})

describe('logo en las tarjetas', () => {
  it('Apple: logo.png cabe en 160x50 pt (@1x/@2x/@3x) sin deformarse; icon.png cuadrado de 38 pt', async () => {
    const wide = { id: 'wide', buf: await png(1000, 250) } // 4:1
    const f = await appleLogoFiles(wide, '#112233')
    expect(Object.keys(f.logos).sort()).toEqual(['logo.png', 'logo@2x.png', 'logo@3x.png'])
    expect(Object.keys(f.icons).sort()).toEqual(['icon.png', 'icon@2x.png', 'icon@3x.png'])
    const dims = async (b: Buffer) => { const m = await sharp(b).metadata(); return [m.width, m.height] }
    expect(await dims(f.logos['logo.png'])).toEqual([160, 40])
    expect(await dims(f.logos['logo@2x.png'])).toEqual([320, 80])
    expect(await dims(f.logos['logo@3x.png'])).toEqual([480, 120])
    expect(await dims(f.icons['icon.png'])).toEqual([38, 38])
    expect(await dims(f.icons['icon@3x.png'])).toEqual([114, 114])
    const square = await appleLogoFiles({ id: 'sq', buf: await png(900, 900) }, '#112233')
    expect(await dims(square.logos['logo.png'])).toEqual([50, 50])
  })
  it('Apple: el icono nunca es transparente (iOS lo pinta negro) y el logo conserva su transparencia', async () => {
    const f = await appleLogoFiles({ id: 't', buf: await png(900, 900, '#ff0000', 0.4) }, '#00ff00')
    const icon = await sharp(f.icons['icon@3x.png']).stats()
    expect(icon.isOpaque).toBe(true)
    const corner = await sharp(f.icons['icon@3x.png']).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer()
    expect([...corner].slice(0, 3)).toEqual([0, 255, 0]) // color de la tarjeta
    expect((await sharp(f.logos['logo@3x.png']).stats()).isOpaque).toBe(false)
  })
  it('Apple/Google: un logo opaco (JPEG blanco) usa el color de su esquina, no un cuadro ajeno', async () => {
    const buf = await sharp(await jpeg(900, 900)).png().toBuffer()
    const f = await appleLogoFiles({ id: 'j', buf }, '#ff0000')
    const corner = await sharp(f.icons['icon@3x.png']).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer()
    expect(corner[0]).toBeGreaterThan(240)
    expect(corner[1]).toBeGreaterThan(240)
  })
  it('Google: 660x660, logo dentro del 70 % central y fondo lleno', async () => {
    const out = await googleLogoPng({ id: 'g', buf: await png(900, 900, '#ff0000', 1) }, '#0000ff')
    const meta = await sharp(out).metadata()
    expect([meta.width, meta.height, meta.format]).toEqual([660, 660, 'png'])
    // Un logo opaco rojo y cuadrado ocupa 462 px centrados; el margen (15 %) es del color de su esquina (rojo): todo opaco.
    expect((await sharp(out).stats()).isOpaque).toBe(true)
    // Con logo transparente, el margen es el color de la tarjeta y el centro el del logo.
    const t = await googleLogoPng({ id: 'g2', buf: await sharp({ create: { width: 900, height: 900, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: await png(300, 300), gravity: 'center' }]).png().toBuffer() }, '#0000ff')
    const px = async (x: number, y: number) => [...await sharp(t).extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer()].slice(0, 3)
    expect(await px(5, 5)).toEqual([0, 0, 255])
    expect(await px(330, 330)).toEqual([255, 0, 0])
  })
  it('un logo ancho no se recorta en Google: queda entero dentro del círculo', async () => {
    const wide = await sharp({ create: { width: 1200, height: 300, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } })
      .composite([{ input: await sharp({ create: { width: 40, height: 40, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } } }).png().toBuffer(), left: 0, top: 130 }]).png().toBuffer()
    const out = await googleLogoPng({ id: 'w', buf: wide }, '#ffffff')
    // el borde izquierdo del logo (x = 99 = (660-462)/2) conserva el cuadro negro de su lado izquierdo
    const left = await sharp(out).extract({ left: 100, top: 330, width: 1, height: 1 }).raw().toBuffer()
    expect(left[0]).toBe(0)
  })
  it('sin logo no hay archivos de logo (se dibuja el sello como antes); con logo propio que falta, no se inventa uno', async () => {
    expect(await appleLogoFilesFor(undefined, '#112233')).toBeNull()
    expect(await appleLogoFilesFor('', '#112233')).toBeNull()
    expect(await googleManagedLogoUrl('https://externo.example/x.png', '#112233')).toBeNull()
    setLogoReaderForTests(async () => { throw Object.assign(new Error('x'), { code: 'NoSuchKey' }) })
    const missing = logoFileUrl(TENANT, 'f'.repeat(32), 'master')
    const log = { error: vi.fn() }
    expect(await appleLogoFilesFor(missing, '#112233', log)).toBeNull()
    expect(log.error).toHaveBeenCalled()
    setLogoReaderForTests(async () => { throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }) })
    await expect(appleLogoFilesFor(logoFileUrl(TENANT, 'e'.repeat(32), 'master'), '#112233')).rejects.toThrow('down')
    setLogoReaderForTests(null)
  })
})

describe('logo en la clase de Google', () => {
  it('logo subido: programLogo es un PNG de 660x660 por contenido en loyalty-assets; sin logo o sin archivo, el sello; logo viejo, como antes', async () => {
    const { resolveClassImages } = await import('../lib/loyalty/google-pass.js')
    const fake = fakeStore()
    setAssetStoreForTests(fake.store)
    const logo = await normalizeLogo(await png(900, 900, '#ff0000', 0.5)) // transparente: el fondo es el color de la tarjeta
    await saveLogo(TENANT, logo)
    setLogoReaderForTests(async (key) => fake.files.get(key)!.body)
    const branding = { logoUrl: logoFileUrl(TENANT, logo.hash, 'master'), bgColor: '#102030' }
    const a = await resolveClassImages({ programName: 'P', businessName: 'N', branding })
    expect(a.logoUri).toMatch(/\/api\/public\/storage\/loyalty-assets\/[0-9a-f]{32}\.png$/)
    const key = a.logoUri.split('/api/public/storage/')[1]
    expect(await sharp(fake.files.get(key)!.body).metadata()).toMatchObject({ width: 660, height: 660 })
    // mismo logo y color = misma URL (Google no vuelve a descargar); otro color = otra URL
    expect((await resolveClassImages({ programName: 'P', businessName: 'N', branding })).logoUri).toBe(a.logoUri)
    expect((await resolveClassImages({ programName: 'P', businessName: 'N', branding: { ...branding, bgColor: '#ffffff' } })).logoUri).not.toBe(a.logoUri)
    // el archivo desapareció: sello de respaldo, no una URL rota
    setLogoReaderForTests(async () => { throw Object.assign(new Error('x'), { code: 'NoSuchKey' }) })
    const missing = await resolveClassImages({ programName: 'P', businessName: 'N', branding: { logoUrl: logoFileUrl(TENANT, 'c'.repeat(32), 'master') } })
    expect(missing.logoUri).toMatch(/loyalty-assets\//)
    expect(missing.logoUri).not.toBe(a.logoUri)
    // logo puesto por API: sin cambios
    const legacy = await resolveClassImages({ programName: 'P', businessName: 'N', branding: { logoUrl: 'https://cdn.example/viejo.png' } })
    expect(legacy.logoUri).toBe('https://cdn.example/viejo.png')
    setLogoReaderForTests(null)
    setAssetStoreForTests(null)
  })
})


// ─── Recorte ──────────────────────────────────────────────────────────────────────────────────────

const px = async (buf: Buffer, x: number, y: number) =>
  [...await sharp(buf).extract({ left: x, top: y, width: 1, height: 1 }).removeAlpha().raw().toBuffer()]
const isRed = (c: number[]) => c[0] > 200 && c[1] < 60 && c[2] < 60
const isWhite = (c: number[]) => c.every((v) => v > 200)

describe('recorte del logo', () => {
  // Guardado como 1000x700 con un cuadro rojo de 300x300 en la esquina superior izquierda de los píxeles guardados.
  async function exifPhoto(orientation: number) {
    const block = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#ff0000' } }).png().toBuffer()
    return sharp({ create: { width: 1000, height: 700, channels: 3, background: '#ffffff' } })
      .composite([{ input: block, left: 0, top: 0 }]).jpeg({ quality: 95 }).withMetadata({ orientation }).toBuffer()
  }
  // Tabla EXIF: dónde queda la esquina superior izquierda de lo guardado, al verla ya girada (700x1000).
  const where: Record<number, 'TL' | 'TR' | 'BR' | 'BL'> = { 5: 'TL', 6: 'TR', 7: 'BR', 8: 'BL' }

  for (const orientation of [5, 6, 7, 8]) {
    it(`foto con orientación EXIF ${orientation}: el recorte cae donde el usuario lo vio (coordenadas de la imagen girada)`, async () => {
      const photo = await exifPhoto(orientation)
      const corner = where[orientation]
      const top = corner === 'TL' || corner === 'TR'
      const crop = { x: 0, y: top ? 0 : 300, width: 700, height: 700 }
      const out = await normalizeLogo(photo, { crop: JSON.stringify(crop), sourceWidth: '700', sourceHeight: '1000' })
      expect([out.width, out.height]).toEqual([700, 700])
      const at = { TL: [10, 10], TR: [690, 10], BL: [10, 690], BR: [690, 690] } as const
      for (const [name, [x, y]] of Object.entries(at)) {
        const c = await px(out.master, x, y)
        expect(name === corner ? isRed(c) : isWhite(c), `${name} en orientación ${orientation}: ${c}`).toBe(true)
      }
    })
  }

  it('sin recorte funciona como antes; con recorte de toda la imagen da lo mismo', async () => {
    const img = await png(900, 800, '#00ff00', 1)
    const a = await normalizeLogo(img)
    const b = await normalizeLogo(img, { crop: { x: 0, y: 0, width: 900, height: 800 }, sourceWidth: 900, sourceHeight: 800 })
    expect(a.hash).toBe(b.hash)
  })

  it('recortar una zona la deja con el tamaño pedido (y las grandes se reducen a 1024)', async () => {
    const out = await normalizeLogo(await png(3000, 2000), { crop: { x: 100, y: 100, width: 1600, height: 800 }, sourceWidth: 3000, sourceHeight: 2000 })
    expect([out.width, out.height]).toEqual([1024, 512])
  })

  it('zona de menos de 660 px por el lado largo: se rechaza aunque la imagen sea grande', async () => {
    const big = await png(2000, 2000)
    await expect(normalizeLogo(big, { crop: { x: 0, y: 0, width: 600, height: 600 }, sourceWidth: 2000, sourceHeight: 2000 })).rejects.toThrow(/zona elegida es muy chica/)
    // 700x200 sí pasa: el lado largo es lo que cuenta
    await expect(normalizeLogo(big, { crop: { x: 0, y: 0, width: 700, height: 200 }, sourceWidth: 2000, sourceHeight: 2000 })).resolves.toBeTruthy()
  })

  const bad: Array<[string, unknown]> = [
    ['x negativa', { x: -1, y: 0, width: 700, height: 700 }],
    ['y negativa', { x: 0, y: -5, width: 700, height: 700 }],
    ['ancho 0', { x: 0, y: 0, width: 0, height: 700 }],
    ['alto 0 (área 0)', { x: 0, y: 0, width: 700, height: 0 }],
    ['ancho negativo', { x: 0, y: 0, width: -700, height: 700 }],
    ['fuera de la imagen a la derecha', { x: 301, y: 0, width: 700, height: 700 }],
    ['fuera de la imagen abajo', { x: 0, y: 301, width: 700, height: 700 }],
    ['texto en vez de número', { x: '0', y: 0, width: 700, height: 700 }],
    ['NaN', { x: 0, y: 0, width: Number.NaN, height: 700 }],
    ['Infinity', { x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 700 }],
    ['no entero', { x: 0.5, y: 0, width: 700, height: 700 }],
    ['null', { x: 0, y: 0, width: null, height: 700 }],
    ['falta un campo', { x: 0, y: 0, width: 700 }],
    ['campo de más', { x: 0, y: 0, width: 700, height: 700, extra: 1 }],
    ['número enorme', { x: 0, y: 0, width: 1e21, height: 700 }],
    ['arreglo', [0, 0, 700, 700]],
    ['JSON roto', '{"x":0,'],
    ['no es JSON', 'hola'],
    ['null entero', null],
  ]
  for (const [label, crop] of bad) {
    it(`coordenadas inválidas (${label}): error en español y no se guarda nada`, async () => {
      const img = await png(1000, 1000)
      const value = typeof crop === 'string' || crop === null ? crop : JSON.stringify(crop)
      await expect(normalizeLogo(img, { crop: value, sourceWidth: 1000, sourceHeight: 1000 })).rejects.toThrow(/recorte no es válido/)
    })
  }

  it('el tamaño que vio el navegador debe coincidir con el del servidor (si no, 400 y no recorta en otro lado)', async () => {
    const photo = await exifPhoto(6) // el servidor lo ve de 700x1000
    const crop = { x: 0, y: 0, width: 700, height: 700 }
    await expect(normalizeLogo(photo, { crop, sourceWidth: 1000, sourceHeight: 700 })).rejects.toThrow(/No pudimos recortar esta foto/)
    await expect(normalizeLogo(photo, { crop })).rejects.toThrow(/recorte no es válido/) // sin tamaño de origen
    await expect(normalizeLogo(photo, { crop, sourceWidth: 'abc', sourceHeight: '1000' })).rejects.toThrow(/recorte no es válido/)
    await expect(normalizeLogo(photo, { crop, sourceWidth: '700', sourceHeight: '1000' })).resolves.toBeTruthy()
  })

  it('WebP animado: se recorta el primer cuadro', async () => {
    // sharp 0.33 no escribe animaciones: se arma el contenedor a mano con dos cuadros reales (rojo, azul).
    const u24 = (n: number) => Buffer.from([n & 255, (n >> 8) & 255, (n >> 16) & 255])
    const u32 = (n: number) => Buffer.from([n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255])
    const chunk = (id: string, body: Buffer) => Buffer.concat([Buffer.from(id), u32(body.length), body, body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)])
    const still = (c: string) => sharp({ create: { width: 800, height: 800, channels: 3, background: c } }).webp({ lossless: true }).toBuffer()
    const frameData = (webp: Buffer) => webp.subarray(12) // lo que sigue a "RIFF....WEBP": un solo bloque VP8L
    const anmf = (webp: Buffer) => chunk('ANMF', Buffer.concat([u24(0), u24(0), u24(799), u24(799), u24(100), Buffer.from([0]), frameData(webp)]))
    const vp8x = chunk('VP8X', Buffer.concat([Buffer.from([0x02, 0, 0, 0]), u24(799), u24(799)]))
    const anim = chunk('ANIM', Buffer.concat([Buffer.alloc(4), Buffer.from([0, 0])]))
    const body = Buffer.concat([Buffer.from('WEBP'), vp8x, anim, anmf(await still('#ff0000')), anmf(await still('#0000ff'))])
    const animated = Buffer.concat([Buffer.from('RIFF'), u32(body.length), body])
    expect((await sharp(animated, { pages: -1 }).metadata()).pages).toBe(2)
    const out = await normalizeLogo(animated, { crop: { x: 0, y: 0, width: 700, height: 700 }, sourceWidth: 800, sourceHeight: 800 })
    expect(isRed(await px(out.master, 350, 350))).toBe(true)
  })

  it('el recorte conserva la transparencia', async () => {
    const out = await normalizeLogo(await png(1000, 1000, '#ff0000', 0.5), { crop: { x: 0, y: 0, width: 800, height: 800 }, sourceWidth: 1000, sourceHeight: 1000 })
    expect((await sharp(out.master).stats()).isOpaque).toBe(false)
  })

  it('parseCrop acepta el JSON tal como lo manda la pantalla', () => {
    expect(parseCrop('{"x":1,"y":2,"width":3,"height":4}')).toEqual({ x: 1, y: 2, width: 3, height: 4 })
  })
})

describe('quitar márgenes', () => {
  const logoOnMargin = async (bg: string, jpegNoise = false) => {
    const inner = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#aa2222' } }).png().toBuffer()
    const base = sharp({ create: { width: 800, height: 600, channels: 3, background: bg } }).composite([{ input: inner, left: 200, top: 150 }])
    return jpegNoise ? base.jpeg({ quality: 40 }).toBuffer() : base.png().toBuffer()
  }
  it('deja el logo sin el borde blanco', async () => {
    const box = await findLogoBox(await logoOnMargin('#ffffff'))
    expect(box).toEqual({ x: 200, y: 150, width: 300, height: 200 })
  })
  it('tolera el ruido de un JPEG con el borde casi blanco', async () => {
    const box = await findLogoBox(await logoOnMargin('#fdfdfd', true))
    expect(Math.abs(box.x - 200)).toBeLessThanOrEqual(3)
    expect(Math.abs(box.width - 300)).toBeLessThanOrEqual(6)
    expect(Math.abs(box.height - 200)).toBeLessThanOrEqual(6)
  })
  it('borde transparente', async () => {
    const inner = await sharp({ create: { width: 300, height: 200, channels: 4, background: { r: 170, g: 30, b: 30, alpha: 1 } } }).png().toBuffer()
    const img = await sharp({ create: { width: 800, height: 600, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([{ input: inner, left: 200, top: 150 }]).png().toBuffer()
    expect(await findLogoBox(img)).toEqual({ x: 200, y: 150, width: 300, height: 200 })
  })
  it('imagen toda blanca o de un solo color: no hay logo que encontrar', async () => {
    await expect(findLogoBox(await png(800, 600, '#fff', 1).then((b) => sharp(b).flatten({ background: '#ffffff' }).modulate({ brightness: 100 }).png().toBuffer()))).rejects.toBeInstanceOf(LogoError)
    await expect(findLogoBox(await sharp({ create: { width: 800, height: 600, channels: 3, background: '#ffffff' } }).png().toBuffer())).rejects.toThrow(/No encontramos el logo/)
  })
  it('imagen sin márgenes: lo dice', async () => {
    const full = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#aa2222' } })
      .composite([{ input: await sharp({ create: { width: 200, height: 200, channels: 3, background: '#2222aa' } }).png().toBuffer(), left: 0, top: 0 },
        { input: await sharp({ create: { width: 200, height: 200, channels: 3, background: '#22aa22' } }).png().toBuffer(), left: 600, top: 400 }]).png().toBuffer()
    await expect(findLogoBox(full)).rejects.toThrow(/ya no tiene márgenes/)
  })
  it('rechaza lo que no es imagen', async () => {
    await expect(findLogoBox(Buffer.from('hola'))).rejects.toBeInstanceOf(LogoError)
  })
})
