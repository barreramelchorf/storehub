'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Cropper from 'react-easy-crop'
import { api } from '@/lib/api'
import { ApplePassLogo, GooglePassLogo } from '@/app/t/[slug]/admin/loyalty/PassPreview'
import { toOriginalCrop, isWholeImage as wholeImage, isTooSmall, type Area } from '@/lib/logo-crop'

/** The picture the cropper shows (never the original: a 40 MP photo would crash a phone's browser). */
const COPY_MAX_PX = 1600
const PREVIEW_MAX_PX = 240
const WIDE_ASPECT = 160 / 50 // the Apple logo strip

export interface CropResult {
  /** Rectangle in pixels of the ORIGINAL image after EXIF rotation; undefined = the whole image (no crop). */
  crop?: { x: number; y: number; width: number; height: number }
  /** Size of the original image as this browser sees it (after EXIF rotation). */
  sourceWidth: number
  sourceHeight: number
}

interface Props {
  file: File
  token: string
  /** Endpoint that finds the logo inside the image ("Quitar márgenes"). */
  trimEndpoint: string
  /** Card color, behind the previews. */
  previewColor: string
  onCancel: () => void
  onConfirm: (result: CropResult) => void
}

interface Copy { url: string; blob: Blob; img: HTMLImageElement; width: number; height: number; naturalWidth: number; naturalHeight: number }
type AspectMode = 'image' | 'square' | 'wide' | 'trim'

/** Load the file and draw a reduced copy. Sizes of the original come from the browser (EXIF already applied). */
async function makeCopy(file: File): Promise<Copy> {
  const objectUrl = URL.createObjectURL(file)
  try {
    const original = new Image()
    original.src = objectUrl
    await original.decode()
    const naturalWidth = original.naturalWidth
    const naturalHeight = original.naturalHeight
    if (!naturalWidth || !naturalHeight) throw new Error('empty')
    const scale = Math.min(1, COPY_MAX_PX / Math.max(naturalWidth, naturalHeight))
    const width = Math.max(1, Math.round(naturalWidth * scale))
    const height = Math.max(1, Math.round(naturalHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width; canvas.height = height
    canvas.getContext('2d')!.drawImage(original, 0, 0, width, height)
    const blob: Blob = await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('blob'))), 'image/png'))
    const url = URL.createObjectURL(blob)
    const img = new Image()
    img.src = url
    await img.decode()
    return { url, blob, img, width, height, naturalWidth, naturalHeight }
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

/**
 * Crop window for a logo: drag to move, wheel or two fingers to zoom, a fixed frame (square, wide or
 * the shape of the image) over the picture, live previews of how it looks on Apple and Android cards,
 * and "Quitar márgenes". The ORIGINAL file is not touched: this only chooses a rectangle, which the
 * server applies (apps/api .../logo-image.ts normalizeLogo).
 */
export function LogoCropper({ file, token, trimEndpoint, previewColor, onCancel, onConfirm }: Props) {
  const [copy, setCopy] = useState<Copy | null>(null)
  const [loadError, setLoadError] = useState('')
  const [crop, setCrop] = useState({ x: 0, y: 0 })
  const [zoom, setZoom] = useState(1)
  const [mode, setMode] = useState<AspectMode>('image')
  const [trimBox, setTrimBox] = useState<Area | null>(null)
  const [trimKey, setTrimKey] = useState(0)
  const [area, setArea] = useState<Area | null>(null)
  const [previewSrc, setPreviewSrc] = useState('')
  const [trimming, setTrimming] = useState(false)
  const [error, setError] = useState('')
  const copyRef = useRef<Copy | null>(null)

  // Build the reduced copy once; free it when the window closes.
  useEffect(() => {
    let alive = true
    makeCopy(file).then((c) => {
      if (!alive) { URL.revokeObjectURL(c.url); return }
      copyRef.current = c
      setCopy(c)
    }).catch(() => alive && setLoadError('No pudimos abrir esta imagen. Prueba con otra más chica.'))
    return () => { alive = false; if (copyRef.current) URL.revokeObjectURL(copyRef.current.url) }
  }, [file])

  // The page behind must not scroll while two fingers pinch; Esc closes.
  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCancel() }
    window.addEventListener('keydown', onKey)
    return () => { document.body.style.overflow = prev; window.removeEventListener('keydown', onKey) }
  }, [onCancel])

  const aspect = useMemo(() => {
    if (!copy) return 1
    if (mode === 'square') return 1
    if (mode === 'wide') return WIDE_ASPECT
    if (mode === 'trim' && trimBox) return trimBox.width / trimBox.height
    return copy.width / copy.height
  }, [copy, mode, trimBox])

  // Chosen zone in pixels of the original (the cropper reports pixels of the reduced copy).
  const real = useMemo(
    () => (copy && area ? toOriginalCrop(area, copy, { width: copy.naturalWidth, height: copy.naturalHeight }) : null),
    [copy, area],
  )
  const tooSmall = !!real && isTooSmall(real)
  const isWholeImage = !!copy && !!real && wholeImage(real, { width: copy.naturalWidth, height: copy.naturalHeight })

  // Live preview: draw the chosen zone small, from the reduced copy (cheap), at most once per frame.
  const frame = useRef(0)
  const onAreaChange = useCallback((_pct: Area, px: Area) => {
    setArea(px)
    const c = copyRef.current
    if (!c) return
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => {
      const k = Math.min(1, PREVIEW_MAX_PX / Math.max(px.width, px.height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(px.width * k)); canvas.height = Math.max(1, Math.round(px.height * k))
      canvas.getContext('2d')?.drawImage(c.img, px.x, px.y, px.width, px.height, 0, 0, canvas.width, canvas.height)
      setPreviewSrc(canvas.toDataURL('image/png'))
    })
  }, [])
  useEffect(() => () => cancelAnimationFrame(frame.current), [])

  const pickMode = (m: AspectMode) => {
    setMode(m); setTrimBox(null); setTrimKey((k) => k + 1); setZoom(1); setCrop({ x: 0, y: 0 }); setError('')
  }

  const removeMargins = async () => {
    if (!copy || trimming) return
    setError(''); setTrimming(true)
    try {
      const form = new FormData()
      form.append('file', new File([copy.blob], 'copia.png', { type: 'image/png' }))
      const box = await api<Area>(trimEndpoint, { method: 'POST', token, body: form })
      setTrimBox(box); setMode('trim'); setTrimKey((k) => k + 1); setZoom(1); setCrop({ x: 0, y: 0 })
    } catch (e: any) {
      setError(e?.message ?? 'No se pudo revisar la imagen. Intenta de nuevo.')
    } finally {
      setTrimming(false)
    }
  }

  const confirm = () => {
    if (!copy || !real || tooSmall) return
    onConfirm({
      sourceWidth: copy.naturalWidth, sourceHeight: copy.naturalHeight,
      ...(isWholeImage ? {} : { crop: real }),
    })
  }

  const chip = (m: AspectMode, label: string) => (
    <button key={m} type="button" role="radio" aria-checked={mode === m} onClick={() => pickMode(m)}
      className={`min-h-[40px] px-3 rounded-lg border text-sm ${mode === m ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-700 border-gray-300'}`}>
      {label}
    </button>
  )
  const stepZoom = (d: number) => setZoom((z) => Math.min(5, Math.max(1, Math.round((z + d) * 100) / 100)))
  const btn = 'min-h-[40px] min-w-[40px] px-3 rounded-lg border border-gray-300 bg-white text-gray-800 text-lg leading-none disabled:opacity-50'

  return (
    <div className="fixed inset-0 z-[70] bg-black/50 flex items-end sm:items-center justify-center" role="dialog" aria-modal="true" aria-label="Ajusta tu logo" data-testid="logo-cropper">
      <div className="bg-white w-full sm:max-w-lg max-h-[100dvh] overflow-y-auto sm:rounded-xl p-4 space-y-3">
        <div>
          <h2 className="text-lg font-bold text-gray-900">Ajusta tu logo</h2>
          <p className="text-sm text-gray-500">Mueve la imagen con el dedo o el mouse y acércala con los botones + y −.</p>
        </div>

        {loadError ? (
          <div className="space-y-3">
            <p className="text-sm text-red-600" role="alert">{loadError}</p>
            <button type="button" onClick={onCancel} className={btn + ' text-sm'}>Cancelar</button>
          </div>
        ) : !copy ? (
          <p className="text-sm text-gray-500" role="status">Abriendo la imagen…</p>
        ) : (
          <>
            <div className="relative h-[40vh] min-h-[220px] bg-gray-900 rounded-lg overflow-hidden" data-testid="cropper-area">
              <Cropper
                key={trimKey}
                image={copy.url}
                crop={crop}
                zoom={zoom}
                aspect={aspect}
                minZoom={1}
                maxZoom={5}
                showGrid={false}
                objectFit="contain"
                initialCroppedAreaPixels={mode === 'trim' && trimBox ? trimBox : undefined}
                onCropChange={setCrop}
                onZoomChange={setZoom}
                onCropAreaChange={onAreaChange}
                onCropComplete={onAreaChange}
              />
            </div>

            <div className="flex items-center gap-2">
              <button type="button" className={btn} onClick={() => stepZoom(-0.25)} aria-label="Alejar" disabled={zoom <= 1}>−</button>
              <input type="range" min={1} max={5} step={0.01} value={zoom} onChange={(e) => setZoom(Number(e.target.value))}
                aria-label="Acercar o alejar" className="flex-1 h-10" data-testid="cropper-zoom" />
              <button type="button" className={btn} onClick={() => stepZoom(0.25)} aria-label="Acercar" disabled={zoom >= 5}>+</button>
            </div>

            <div role="radiogroup" aria-label="Forma del recorte" className="flex flex-wrap gap-2">
              {chip('image', 'Como la imagen')}
              {chip('square', 'Cuadrado')}
              {chip('wide', 'Ancho')}
              {mode === 'trim' && chip('trim', 'Ajustado al logo')}
              <button type="button" onClick={removeMargins} disabled={trimming}
                className="min-h-[40px] px-3 rounded-lg border border-gray-300 bg-white text-sm text-gray-800 disabled:opacity-50">
                {trimming ? 'Revisando…' : 'Quitar márgenes'}
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3" data-testid="cropper-previews">
              <div>
                <p className="text-xs text-gray-500 mb-1">Así se verá en Apple</p>
                <div className="rounded-lg h-[72px] flex items-center px-3" style={{ backgroundColor: previewColor }}>
                  {previewSrc && <ApplePassLogo src={previewSrc} size={50} testId="cropper-preview-apple" />}
                </div>
              </div>
              <div>
                <p className="text-xs text-gray-500 mb-1">Así se verá en Android</p>
                <div className="rounded-lg h-[72px] flex items-center justify-center" style={{ backgroundColor: previewColor }}>
                  {previewSrc && <GooglePassLogo src={previewSrc} size={60} bg={previewColor} testId="cropper-preview-google" />}
                </div>
              </div>
            </div>

            {tooSmall && <p className="text-sm text-amber-700" role="alert" data-testid="cropper-too-small">Esta zona es muy chica y el logo se vería borroso. Acércate menos o usa una imagen más grande.</p>}
            {error && <p className="text-sm text-red-600" role="alert">{error}</p>}

            <div className="flex gap-2 pt-1">
              <button type="button" onClick={onCancel} className="flex-1 min-h-[44px] rounded-lg border border-gray-300 text-sm text-gray-800">Cancelar</button>
              <button type="button" onClick={confirm} disabled={!real || tooSmall}
                className="flex-1 min-h-[44px] rounded-lg bg-gray-900 text-white text-sm font-medium disabled:opacity-50">Usar este recorte</button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
