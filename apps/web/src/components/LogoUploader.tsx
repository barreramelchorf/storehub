'use client'
import { useRef, useState } from 'react'
import { api } from '@/lib/api'
import { assetUrl } from '@/lib/assets'
import { useConfirmDialog } from '@/components/ConfirmDialog'

const MAX_BYTES = 10 * 1024 * 1024

interface LogoUploaderProps {
  /** Current logo URL (what is saved, or what the admin picked and has not saved yet). */
  value: string | undefined
  /** Called with the new URL after a successful upload, or undefined when the admin removes the logo. */
  onChange: (url: string | undefined) => void
  token: string
  /** Upload endpoint: store logo (settings.manage) or program logo (loyalty.manage). */
  endpoint: string
  /** Shown under the buttons. */
  help?: string
  /** Question asked before removing the logo (tells what happens to the cards). */
  removeMessage: string
  /** True while the page has a change the admin has not saved yet. */
  unsaved?: boolean
}

/**
 * Logo picker: preview on a checkerboard (so transparent logos are visible), "Subir / Cambiar" and
 * "Quitar". Uploading only stores the image; the page's own save button attaches it to the store or
 * program. Buttons are at least 44 px tall (phones).
 */
export function LogoUploader({ value, onChange, token, endpoint, help, removeMessage, unsaved }: LogoUploaderProps) {
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const { ask, dialog } = useConfirmDialog()

  const handleFile = async () => {
    const file = fileRef.current?.files?.[0]
    if (!file) return
    setError(''); setNotice('')
    setUploading(true)
    try {
      if (file.size > MAX_BYTES) throw new Error('La imagen pesa más de 10 MB. Elige una más ligera.')
      // Same trick as the product photo: reading the bytes forces Safari to download an iCloud photo.
      const buffer = await file.arrayBuffer()
      if (!buffer.byteLength) throw new Error('La imagen llegó vacía (0 bytes). Si viene de iCloud, descárgala primero e intenta de nuevo.')
      const formData = new FormData()
      formData.append('file', new File([buffer], file.name || 'logo', { type: file.type || 'application/octet-stream' }))
      const data = await api<{ url: string; width: number; height: number }>(endpoint, { method: 'POST', token, body: formData })
      onChange(data.url)
      const small = Math.max(data.width, data.height) < 800
      setNotice(small ? 'Logo subido. Se verá bien, pero con una imagen más grande se vería más nítido.' : 'Logo subido.')
    } catch (e: any) {
      setError(e?.message ?? 'No se pudo subir el logo.')
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const remove = async () => {
    if (!(await ask({ title: 'Quitar logo', message: removeMessage, confirmLabel: 'Quitar', danger: true }))) return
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
      {unsaved && <p className="text-xs text-amber-600 mt-1" data-testid="logo-unsaved">El cambio de logo se aplica al guardar.</p>}
      {notice && !error && <p className="text-xs text-green-600 mt-1" role="status">{notice}</p>}
      {error && <p className="text-xs text-red-600 mt-1" role="alert">{error}</p>}
      {dialog}
    </div>
  )
}
