/**
 * Camera QR engine for the loyalty scanner (browser only, no React).
 *
 * Why not html5-qrcode: it draws the scan region into a canvas the size of the on-screen
 * viewfinder (~240px) and decodes THAT, so a phone-screen QR that is small in the camera
 * frame (webcam on a desk) is downscaled below what any decoder can read, even from a 1080p
 * stream. Here the decoder always sees full-resolution pixels.
 *
 *  - asks for the camera's highest resolution on desktops (4K ideal → a 2K webcam gives 2560x1440)
 *    and 1080p on phones (their back camera already reads well, and 4K costs battery),
 *  - continuous autofocus when the camera exposes it,
 *  - decoders, best first: native `BarcodeDetector` (Chrome/Edge on macOS, Android and ChromeOS only), then
 *    ZXing compiled to WebAssembly (any browser: Chrome/Edge on Windows, Safari, Firefox), then jsQR if ZXing
 *    cannot load. The ZXing .wasm is served from our own origin (/vendor/zxing, see scripts/copy-zxing-wasm.mjs),
 *    never from a CDN,
 *  - several decode passes in rotation (full frame, the center region enlarged, the other
 *    decoder): a QR held at arm's length in front of a counter webcam is only ~100-150 px
 *    wide and slightly blurred; enlarging the center gives the decoders bigger modules.
 *    See `decodePasses`. One pass per loop tick keeps each tick short.
 *  - an explicit camera choice (desktops often have several cameras).
 */

export type QrDecoderName = 'native' | 'zxing' | 'jsqr'

export interface QrEngineInfo {
  label: string
  width: number
  height: number
  engine: QrDecoderName
  continuousFocus: boolean
  deviceId: string | null
}

export interface QrEngineOptions {
  video: HTMLVideoElement
  onCode: (text: string) => void
  onInfo?: (info: QrEngineInfo) => void
  /** Specific camera (from `listCameras`). Falls back to the default if it is gone. */
  deviceId?: string | null
  /** 'auto' = native BarcodeDetector when available, else ZXing, else jsQR. */
  decoder?: QrDecoderMode
  /** Ignore the same text again for this long (ms). */
  dedupeMs?: number
}

export interface QrEngine {
  stop(): void
}

export type QrDecoderMode = 'auto' | 'zxing' | 'jsqr'

/** zxing-wasm version whose reader .wasm is copied to public/ (query string = cache busting on upgrades). */
export const ZXING_VERSION = '3.1.8'
export const ZXING_WASM_URL = `/vendor/zxing/zxing_reader.wasm?v=${ZXING_VERSION}`
/** ZXing decodes at most this wide (WebAssembly, several times faster than jsQR). */
export const MAX_ZXING_DECODE_WIDTH = 1920

/** The jsQR fallback decodes at most this wide (it is CPU-bound). */
export const MAX_JS_DECODE_WIDTH = 1600
/** Largest canvas handed to the native detector (it runs in the OS, much faster than jsQR). */
export const MAX_NATIVE_DECODE_WIDTH = 2560
/** Share of the frame width/height taken by the "center" pass (customers hold the QR in front of the camera). */
export const CENTER_FRACTION = 0.5
const MOBILE_IDEAL = { width: 1920, height: 1080 }
const DESKTOP_IDEAL = { width: 3840, height: 2160 }
const LOOP_MS = 120

/** Phones and tablets (their camera is close to the QR and 4K would only cost battery/CPU). */
export function isLikelyMobile(userAgent: string, maxTouchPoints = 0): boolean {
  if (/Android|iPhone|iPad|iPod/i.test(userAgent)) return true
  return /Macintosh/i.test(userAgent) && maxTouchPoints > 1 // iPadOS reports a Mac with touch
}

export function buildVideoConstraints(deviceId?: string | null, opts: { mobile?: boolean } = {}): MediaStreamConstraints {
  const ideal = opts.mobile === false ? DESKTOP_IDEAL : MOBILE_IDEAL
  const video: MediaTrackConstraints = {
    // "ideal": the browser picks the closest mode the camera has (a 2K webcam → 2560x1440).
    width: { ideal: ideal.width },
    height: { ideal: ideal.height },
    frameRate: { ideal: 30 },
  }
  if (deviceId) video.deviceId = { exact: deviceId }
  else video.facingMode = { ideal: 'environment' } // phones: back camera; desktops: the default one
  return { video, audio: false }
}

/** Scale (w,h) down to at most `maxWidth` wide, keeping the aspect ratio. */
export function scaledSize(w: number, h: number, maxWidth = MAX_JS_DECODE_WIDTH): { w: number; h: number } {
  if (w <= maxWidth) return { w, h }
  const k = maxWidth / w
  return { w: maxWidth, h: Math.max(1, Math.round(h * k)) }
}

export interface Region { sx: number; sy: number; sw: number; sh: number }

/** Centered region covering `fraction` of the width and height. */
export function centerRegion(w: number, h: number, fraction = CENTER_FRACTION): Region {
  const sw = Math.max(1, Math.round(w * fraction))
  const sh = Math.max(1, Math.round(h * fraction))
  return { sx: Math.round((w - sw) / 2), sy: Math.round((h - sh) / 2), sw, sh }
}

/** Output size for drawing a region enlarged `scale` times, capped at `maxWidth` (keeps the aspect ratio). */
export function outputSize(sw: number, sh: number, scale: number, maxWidth: number): { w: number; h: number } {
  const w = Math.min(Math.round(sw * scale), maxWidth)
  return { w: Math.max(1, w), h: Math.max(1, Math.round(sh * (w / sw))) }
}

export interface QrPass {
  decoder: QrDecoderName
  region: 'full' | 'center'
  /** Enlargement applied before decoding (capped by the decoder's max width). */
  scale: number
}

/**
 * Decode passes, run one per loop tick in rotation. With the native detector: the full frame (fast, any
 * position) and the center enlarged 2x (small QR held in front of the camera). ZXing and jsQR: the whole
 * frame (reduced to their max width) and the center at full resolution and enlarged.
 * Chosen with a browser benchmark of synthetic webcam frames (2026-12-05, 168 frames: QR 60-200 px, blur
 * 0-3 px, tilt, low contrast, noise): native 60% → 71% read, jsQR 35% → 63%, vs the previous 1080p single
 * pass. A jsQR pass on top of the native ones added no read and cost ~50 ms. What still fails is heavy blur
 * (2-3 px): light and a steady hand, not software.
 */
export function decodePasses(engine: QrDecoderName): QrPass[] {
  if (engine === 'native') {
    return [
      { decoder: 'native', region: 'full', scale: 1 },
      { decoder: 'native', region: 'center', scale: 2 },
    ]
  }
  return [
    { decoder: engine, region: 'full', scale: 1 },
    { decoder: engine, region: 'center', scale: 1 },
    { decoder: engine, region: 'center', scale: 2 },
  ]
}

/** Spanish message for a getUserMedia failure. */
export function cameraErrorMessage(err: unknown): string {
  const name = (err as { name?: string } | null)?.name
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Permiso de cámara denegado. Habilítalo en el navegador.'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No se encontró la cámara seleccionada.'
  if (name === 'NotReadableError' || name === 'AbortError') return 'La cámara está en uso por otra aplicación o pestaña.'
  return 'No se pudo iniciar la cámara.'
}

/** Decode an RGBA frame with jsQR (pure; used by the fallback and the tests). */
export async function decodeRgba(data: Uint8ClampedArray, width: number, height: number): Promise<string | null> {
  const { default: jsQR } = await import('jsqr')
  const found = jsQR(data, width, height, { inversionAttempts: 'dontInvert' })
  return found?.data || null
}

/** Anything that can be drawn: the video element in the app, a canvas in the browser benchmark. */
export interface FrameSource {
  el: CanvasImageSource
  width: number
  height: number
}

/** Runs decode passes on frames. Exported for the browser benchmark (same code as the scanner). */
export interface PassRunner {
  /** Best decoder available with the requested mode. */
  readonly engine: QrDecoderName
  run(pass: QrPass, src: FrameSource): Promise<string | null>
}

type ZxingRead = (img: ImageData) => Promise<string | null>

/** Loads the ZXing reader (WebAssembly from our own origin). Throws if it cannot be loaded. */
async function loadZxing(): Promise<ZxingRead> {
  const z = await import('zxing-wasm/reader')
  await z.prepareZXingModule({
    overrides: { locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? ZXING_WASM_URL : prefix + path) },
    fireImmediately: true,
  })
  return async (img) => {
    const results = await z.readBarcodes(img, { formats: ['QRCode'], tryHarder: true, maxNumberOfSymbols: 1 })
    const hit = results.find((r) => r.isValid && r.text)
    return hit ? hit.text : null
  }
}

/**
 * mode 'auto': native → ZXing → jsQR, the first that works. 'zxing': ZXing → jsQR (skips the native detector,
 * to test what Windows gets). 'jsqr': jsQR only.
 */
export async function createPassRunner(mode: QrDecoderMode = 'auto'): Promise<PassRunner> {
  let detector: { detect(src: unknown): Promise<{ rawValue?: string }[]> } | null = null
  const BD = (globalThis as any).BarcodeDetector
  if (mode === 'auto' && BD) {
    try {
      const formats: string[] | undefined = await BD.getSupportedFormats?.()
      if (!formats || formats.includes('qr_code')) detector = new BD({ formats: ['qr_code'] })
    } catch { detector = null }
  }
  let zxing: ZxingRead | null = null
  if (!detector && mode !== 'jsqr') {
    try { zxing = await loadZxing() } catch { zxing = null } // e.g. the .wasm could not be downloaded: use jsQR
  }
  const engine: QrDecoderName = detector ? 'native' : zxing ? 'zxing' : 'jsqr'

  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('canvas 2d no disponible')

  const draw = (src: FrameSource, r: Region, out: { w: number; h: number }) => {
    if (canvas.width !== out.w || canvas.height !== out.h) { canvas.width = out.w; canvas.height = out.h }
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(src.el, r.sx, r.sy, r.sw, r.sh, 0, 0, out.w, out.h)
  }

  return {
    engine,
    async run(pass, src) {
      if (!src.width || !src.height) return null
      const r: Region = pass.region === 'full' ? { sx: 0, sy: 0, sw: src.width, sh: src.height } : centerRegion(src.width, src.height)
      if (pass.decoder === 'native') {
        if (!detector) return null
        if (pass.region === 'full' && pass.scale === 1) {
          const codes = await detector.detect(src.el) // full-resolution frame, no copy
          return codes?.[0]?.rawValue || null
        }
        draw(src, r, outputSize(r.sw, r.sh, pass.scale, MAX_NATIVE_DECODE_WIDTH))
        const codes = await detector.detect(canvas)
        return codes?.[0]?.rawValue || null
      }
      if (pass.decoder === 'zxing') {
        if (!zxing) return null
        const out = outputSize(r.sw, r.sh, pass.scale, MAX_ZXING_DECODE_WIDTH)
        draw(src, r, out)
        return zxing(ctx.getImageData(0, 0, out.w, out.h))
      }
      const out = outputSize(r.sw, r.sh, pass.scale, MAX_JS_DECODE_WIDTH)
      draw(src, r, out)
      const img = ctx.getImageData(0, 0, out.w, out.h)
      return decodeRgba(img.data, out.w, out.h)
    },
  }
}

async function openCamera(deviceId: string | null | undefined, mobile: boolean): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia(buildVideoConstraints(deviceId, { mobile }))
  } catch (err) {
    // The saved camera is gone (unplugged): retry with the default one.
    const name = (err as { name?: string })?.name
    if (deviceId && (name === 'OverconstrainedError' || name === 'NotFoundError')) {
      return navigator.mediaDevices.getUserMedia(buildVideoConstraints(null, { mobile }))
    }
    throw err
  }
}

/** Cameras available. Labels are only filled in after the user granted permission. */
export async function listCameras(): Promise<{ id: string; label: string }[]> {
  const devices = await navigator.mediaDevices.enumerateDevices()
  return devices
    .filter((d) => d.kind === 'videoinput')
    .map((d, i) => ({ id: d.deviceId, label: d.label || `Cámara ${i + 1}` }))
}

export async function startQrEngine(opts: QrEngineOptions): Promise<QrEngine> {
  const { video, onCode, onInfo, deviceId = null, decoder: mode = 'auto', dedupeMs = 2500 } = opts

  const mobile = isLikelyMobile(navigator.userAgent, navigator.maxTouchPoints)
  const stream = await openCamera(deviceId, mobile)
  const track = stream.getVideoTracks()[0]

  // Continuous autofocus where the camera supports it (best effort).
  let continuousFocus = false
  try {
    const caps = (track.getCapabilities?.() ?? {}) as { focusMode?: string[] }
    if (caps.focusMode?.includes('continuous')) {
      await track.applyConstraints({ advanced: [{ focusMode: 'continuous' } as any] })
      continuousFocus = true
    }
  } catch { /* not supported: ignore */ }

  video.srcObject = stream
  video.muted = true
  video.setAttribute('playsinline', 'true')
  try { await video.play() } catch { /* autoplay is allowed after the user gesture; ignore */ }

  let runner = await createPassRunner(mode)
  let passes = decodePasses(runner.engine)
  let tick = 0
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastText = ''
  let lastAt = 0

  const publish = () => {
    const s = track.getSettings?.() ?? {}
    onInfo?.({
      label: track.label,
      width: video.videoWidth || s.width || 0,
      height: video.videoHeight || s.height || 0,
      engine: runner.engine,
      continuousFocus,
      deviceId: s.deviceId ?? null,
    })
  }

  const loop = async () => {
    if (stopped) return
    const started = performance.now()
    const pass = passes[tick++ % passes.length]
    try {
      if (video.readyState >= 2 && video.videoWidth > 0) {
        const text = await runner.run(pass, { el: video, width: video.videoWidth, height: video.videoHeight })
        if (text && !stopped) {
          const now = Date.now()
          if (text !== lastText || now - lastAt > dedupeMs) {
            lastText = text
            lastAt = now
            onCode(text)
          }
        }
      }
    } catch {
      // A decoder that throws (the native detector on platforms that expose it without a backend, or ZXing
      // failing at runtime) is replaced by the next one for the rest of the session: native → ZXing → jsQR.
      if (pass.decoder !== 'jsqr') {
        try {
          runner = await createPassRunner(pass.decoder === 'native' ? 'zxing' : 'jsqr')
          passes = decodePasses(runner.engine)
          publish()
        } catch { /* keep trying */ }
      }
    }
    if (stopped) return
    timer = setTimeout(loop, Math.max(30, LOOP_MS - (performance.now() - started)))
  }

  video.addEventListener('loadedmetadata', publish, { once: true })
  publish()
  loop()

  return {
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      stream.getTracks().forEach((t) => t.stop())
      video.srcObject = null
    },
  }
}
