'use client'
import { useRef, useState } from 'react'
import { api } from '@/lib/api'
import { assetUrl } from '@/lib/assets'
import { useConfirmDialog } from '@/components/ConfirmDialog'
import { LogoCropper, type CropResult } from '@/components/LogoCropper'
import { assertCropApplied } from '@/lib/logo-crop'

const MAX_BYTES = 10 * 1024 * 1024

interface LogoUploaderProps {
  /** Current logo URL (what is saved, or what the admin picked and has not saved yet). */
  value: string | undefined
  /** Called with the new URL after a successful upload, or undefined when the admin removes the logo. */
  onChange: (url: string | undefined) => void
  token: string
  /** Upload endpoint: store logo (settings.manage) or program logo (loyalty.manage). */
  endpoint: string
  /** Endpoint of "Quitar márgenes" (same permission as the upload). */
  trimEndpoint: string
  /** Color of the card, behind the previews of the cropper. */
  previewColor: string
  /** Shown under the buttons. */
  help?: string
  /** When set, "Quitar logo" asks this question first; when not, it just marks the change (the page asks when saving). */
  removeMessage?: string
  /** True while the page has a change the admin has not saved yet. */
  unsaved?: boolean
}

/**
 * Logo picker: preview on a checkerboard (so transparent logos are visible), "Subir / Cambiar" and
 * "Quitar". Choosing a file opens the cropper; only "Usar este recorte" uploads (the ORIGINAL file plus
 * the chosen rectangle). Cancelling uploads nothing and keeps the current logo. Uploading only stores the
 * image; the page's own save button attaches it to the store or program. Buttons are at least 44 px tall.
 */
export function LogoUploader({ value, onChange, token, endpoint, trimEndpoint, previewColor, help, removeMessage, unsaved }: LogoUploaderProps) {
  const [uploading, setUploading] = useState(false)
  const [pending, setPending] = useState<File | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const { ask, dialog } = useConfirmDialog()

  // A file was chosen: check it is usable, then open the cropper (nothing is uploaded yet).
  const handleFile = async () => {
    const file = fileRef.current?.files?.[0]
    if (!file) return
    setError(''); setNotice('')
    try {
      if (file.size > MAX_BYTES) throw new Error('La imagen pesa demasiado. Elige una más ligera (menos de 10 MB).')
      // Same trick as the product photo: reading the bytes forces Safari to download an iCloud photo.
      const buffer = await file.arrayBuffer()
      if (!buffer.byteLength) throw new Error('La imagen llegó vacía. Si está en iCloud, descárgala primero en tu celular e intenta de nuevo.')
      setPending(new File([buffer], file.name || 'logo', { type: file.type || 'application/octet-stream' }))
    } catch (e: any) {
      setError(e?.message ?? 'No pudimos abrir esa imagen. Prueba con otra.')
    } finally {
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const upload = async (file: File, result: CropResult) => {
    setPending(null); setUploading(true)
    try {
      const formData = new FormData()
      if (result.crop) {
        formData.append('crop', JSON.stringify(result.crop))
        formData.append('sourceWidth', String(result.sourceWidth))
        formData.append('sourceHeight', String(result.sourceHeight))
      }
      formData.append('file', file)
      const data = await api<{ url: string; width: number; height: number; cropped?: boolean }>(endpoint, { method: 'POST', token, body: formData })
      assertCropApplied(!!result.crop, data) // an older server (mid-deploy) would have stored the whole image
      onChange(data.url)
      const small = Math.max(data.width, data.height) < 800
      setNotice(small ? 'Logo listo. Con una imagen más grande se vería más nítido.' : 'Logo listo.')
    } catch (e: any) {
      setError(e?.message ?? 'No se pudo subir el logo.')
    } finally {
      setUploading(false)
    }
  }

  const remove = async () => {
    if (removeMessage && !(await ask({ title: 'Quitar logo', message: removeMessage, confirmLabel: 'Quitar logo', danger: true }))) return
    setError(''); setNotice('')
    onChange(undefined)
  }

  return (
    <div>
      <div className="flex items-center gap-4">
        <div
          className="h-20 w-20 shrink-0 rounded-lg border border-gray-200 flex items-center justify-center overflow-hidden"
          style={{ backgroundImage: 'repeating-conic-gradient(#f3f4f6 0% 25%, #ffffff 0% 50%)', backgroundSize: '12px 12px' }}
        >
          {value
            ? <img src={assetUrl(value)} alt="Logo actual" className="max-h-full max-w-full object-contain" data-testid="logo-preview" />
            : <span className="text-xs text-gray-400 text-center px-1">Sin logo</span>}
        </div>
        <div className="flex flex-wrap gap-2">
          <input type="file" accept="image/png,image/jpeg,image/webp" ref={fileRef} onChange={handleFile} className="hidden" data-testid="logo-file" />
          <button type="button" onClick={() => fileRef.current?.click()} disabled={uploading}
            className="btn-secondary min-h-[44px] px-4 text-sm">
            {uploading ? 'Subiendo...' : value ? 'Cambiar logo' : 'Subir logo'}
          </button>
          {value && (
            <button type="button" onClick={remove} disabled={uploading} className="btn-secondary min-h-[44px] px-4 text-sm text-red-600">
              Quitar logo
            </button>
          )}
        </div>
      </div>
      {help && <p className="text-xs text-[var(--color-text)] mt-2">{help}</p>}
      {unsaved && <p className="text-xs text-amber-600 mt-1" data-testid="logo-unsaved">Falta guardar para aplicar el cambio.</p>}
      {notice && !error && <p className="text-xs text-green-600 mt-1" role="status">{notice}</p>}
      {error && <p className="text-xs text-red-600 mt-1" role="alert">{error}</p>}
      {pending && (
        <LogoCropper file={pending} token={token} trimEndpoint={trimEndpoint} previewColor={previewColor}
          onCancel={() => setPending(null)} onConfirm={(r) => upload(pending, r)} />
      )}
      {dialog}
    </div>
  )
}
