import { describe, it, expect } from 'vitest'
import QRCode from 'qrcode'
import {
  buildVideoConstraints, scaledSize, cameraErrorMessage, decodeRgba, MAX_JS_DECODE_WIDTH,
  isLikelyMobile, centerRegion, outputSize, decodePasses, MAX_NATIVE_DECODE_WIDTH, ZXING_VERSION, ZXING_WASM_URL,
} from '../qr-engine'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const CARD_ID = '3f2b8c1e-9a47-4d6b-8e15-72c0a9d4b6f1' // the pass QR encodes the card UUID

/** Black-on-white QR as an RGBA frame, `px` pixels per module, 4-module quiet zone. */
function renderQr(text: string, px: number, padding = 0) {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: 'M' })
  const n = modules.size
  const side = (n + 8) * px
  const w = side + 2 * padding
  const data = new Uint8ClampedArray(w * w * 4).fill(255)
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const mx = Math.floor(x / px) - 4
      const my = Math.floor(y / px) - 4
      const dark = mx >= 0 && my >= 0 && mx < n && my < n && modules.data[my * n + mx]
      if (!dark) continue
      const i = ((y + padding) * w + x + padding) * 4
      data[i] = data[i + 1] = data[i + 2] = 0
    }
  }
  return { data, w }
}

describe('decodeRgba (jsQR fallback)', () => {
  it('lee el UUID de la tarjeta con módulos de 5 px (QR pequeño en cuadro 1080p)', async () => {
    const { data, w } = renderQr(CARD_ID, 5)
    expect(await decodeRgba(data, w, w)).toBe(CARD_ID)
  })

  it('lee con 3 px por módulo', async () => {
    const { data, w } = renderQr(CARD_ID, 3)
    expect(await decodeRgba(data, w, w)).toBe(CARD_ID)
  })

  it('no inventa nada en un cuadro sin QR', async () => {
    const data = new Uint8ClampedArray(200 * 200 * 4).fill(128)
    expect(await decodeRgba(data, 200, 200)).toBeNull()
  })

  it('lee un QR chico dentro de un cuadro grande (como en una webcam)', async () => {
    // QR de 4 px/módulo con 800 px de margen blanco alrededor: cuadro de ~1.5 MP
    const { data, w } = renderQr(CARD_ID, 4, 800)
    expect(w).toBeGreaterThan(1400)
    expect(await decodeRgba(data, w, w)).toBe(CARD_ID)
  })
})

describe('scaledSize', () => {
  it('no toca los cuadros que ya caben', () => {
    expect(scaledSize(1280, 720)).toEqual({ w: 1280, h: 720 })
    expect(scaledSize(MAX_JS_DECODE_WIDTH, 900)).toEqual({ w: MAX_JS_DECODE_WIDTH, h: 900 })
  })
  it('reduce manteniendo la proporción (2560x1440 -> 1600x900)', () => {
    expect(scaledSize(2560, 1440)).toEqual({ w: 1600, h: 900 })
  })
})

describe('buildVideoConstraints', () => {
  it('pide 1080p ideal y la cámara trasera en celulares', () => {
    const v = buildVideoConstraints().video as MediaTrackConstraints
    expect(v.width).toEqual({ ideal: 1920 })
    expect(v.height).toEqual({ ideal: 1080 })
    expect(v.facingMode).toEqual({ ideal: 'environment' })
    expect(v.deviceId).toBeUndefined()
  })
  it('en computadora pide la resolución máxima (4K ideal: una webcam 2K entrega 2560x1440)', () => {
    const v = buildVideoConstraints(null, { mobile: false }).video as MediaTrackConstraints
    expect(v.width).toEqual({ ideal: 3840 })
    expect(v.height).toEqual({ ideal: 2160 })
  })
  it('en celular se queda en 1080p (la cámara trasera ya lee bien y 4K gasta batería)', () => {
    const v = buildVideoConstraints(null, { mobile: true }).video as MediaTrackConstraints
    expect(v.width).toEqual({ ideal: 1920 })
  })
  it('con una cámara elegida usa su id y no el facingMode', () => {
    const v = buildVideoConstraints('cam-123').video as MediaTrackConstraints
    expect(v.deviceId).toEqual({ exact: 'cam-123' })
    expect(v.facingMode).toBeUndefined()
  })
})

describe('cameraErrorMessage', () => {
  it('traduce los errores de getUserMedia', () => {
    expect(cameraErrorMessage({ name: 'NotAllowedError' })).toMatch(/Permiso de cámara denegado/)
    expect(cameraErrorMessage({ name: 'NotFoundError' })).toMatch(/No se encontró la cámara/)
    expect(cameraErrorMessage({ name: 'NotReadableError' })).toMatch(/en uso/)
    expect(cameraErrorMessage(new Error('x'))).toBe('No se pudo iniciar la cámara.')
    expect(cameraErrorMessage(null)).toBe('No se pudo iniciar la cámara.')
  })
})

describe('isLikelyMobile', () => {
  it('reconoce celulares y iPad (que se presenta como Mac con pantalla táctil)', () => {
    expect(isLikelyMobile('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')).toBe(true)
    expect(isLikelyMobile('Mozilla/5.0 (Linux; Android 14; Pixel 8)')).toBe(true)
    expect(isLikelyMobile('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5)).toBe(true)
  })
  it('una Mac o PC con webcam no es celular', () => {
    expect(isLikelyMobile('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0)).toBe(false)
    expect(isLikelyMobile('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 0)).toBe(false)
  })
})

describe('región central y tamaño de salida', () => {
  it('toma la mitad central del cuadro', () => {
    expect(centerRegion(2560, 1440)).toEqual({ sx: 640, sy: 360, sw: 1280, sh: 720 })
    expect(centerRegion(1920, 1080)).toEqual({ sx: 480, sy: 270, sw: 960, sh: 540 })
  })
  it('amplía respetando el tope de cada lector y la proporción', () => {
    expect(outputSize(1280, 720, 2, MAX_NATIVE_DECODE_WIDTH)).toEqual({ w: 2560, h: 1440 })
    expect(outputSize(1280, 720, 2, MAX_JS_DECODE_WIDTH)).toEqual({ w: 1600, h: 900 })
    expect(outputSize(960, 540, 1, MAX_JS_DECODE_WIDTH)).toEqual({ w: 960, h: 540 })
  })
})

describe('decodePasses', () => {
  it('con lector nativo: cuadro completo y centro ampliado', () => {
    expect(decodePasses('native')).toEqual([
      { decoder: 'native', region: 'full', scale: 1 },
      { decoder: 'native', region: 'center', scale: 2 },
    ])
  })
  it('sin lector nativo (Chrome en Windows): ZXing o jsQR, completo y centro', () => {
    for (const engine of ['zxing', 'jsqr'] as const) {
      const p = decodePasses(engine)
      expect(p.every((x) => x.decoder === engine)).toBe(true)
      expect(p.map((x) => `${x.region}x${x.scale}`)).toEqual(['fullx1', 'centerx1', 'centerx2'])
    }
  })
  it('un QR chico que solo ocupa el centro se lee recortando el centro a resolución completa', async () => {
    // QR de 3 px/módulo dentro de un cuadro 2560x1440 gris: reducir el cuadro completo a 1600 px lo deja en ~1.9 px/módulo.
    const { modules } = QRCode.create('K7Q2M9XD', { errorCorrectionLevel: 'M' })
    const n = modules.size, px = 3, side = (n + 8) * px, W = 2560, H = 1440
    const frame = new Uint8ClampedArray(W * H * 4).fill(150)
    const ox = Math.round(W / 2 - side / 2), oy = Math.round(H / 2 - side / 2)
    for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
      const mx = Math.floor(x / px) - 4, my = Math.floor(y / px) - 4
      const dark = mx >= 0 && my >= 0 && mx < n && my < n && modules.data[my * n + mx]
      const i = ((oy + y) * W + ox + x) * 4; const v = dark ? 0 : 255; frame[i] = frame[i + 1] = frame[i + 2] = v
    }
    const r = centerRegion(W, H)
    const crop = new Uint8ClampedArray(r.sw * r.sh * 4)
    for (let y = 0; y < r.sh; y++) crop.set(frame.subarray(((r.sy + y) * W + r.sx) * 4, ((r.sy + y) * W + r.sx + r.sw) * 4), y * r.sw * 4)
    expect(await decodeRgba(crop, r.sw, r.sh)).toBe('K7Q2M9XD')
  })
})

describe('ZXing (lector para navegadores sin lector nativo, p. ej. Chrome en Windows)', () => {
  const wasmPath = createRequire(import.meta.url).resolve('zxing-wasm/reader/zxing_reader.wasm')

  it('la versión fija del código coincide con la instalada (si no, el navegador usaría un .wasm viejo en caché)', async () => {
    const z = await import('zxing-wasm/reader')
    expect(z.ZXING_WASM_VERSION).toBe(ZXING_VERSION)
    expect(ZXING_WASM_URL).toBe(`/vendor/zxing/zxing_reader.wasm?v=${ZXING_VERSION}`)
  })

  it('lee el QR de una tarjeta (código de 8 caracteres) desde una imagen', async () => {
    const z = await import('zxing-wasm/reader')
    await z.prepareZXingModule({ overrides: { wasmBinary: readFileSync(wasmPath).buffer }, fireImmediately: true })
    const png = await QRCode.toBuffer('K7Q2M9XD', { errorCorrectionLevel: 'M', scale: 3, margin: 4 })
    const results = await z.readBarcodes(new Uint8Array(png), { formats: ['QRCode'], tryHarder: true, maxNumberOfSymbols: 1 })
    expect(results.find((r) => r.isValid)?.text).toBe('K7Q2M9XD')
  })
})
