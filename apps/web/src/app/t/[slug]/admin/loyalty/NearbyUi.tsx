'use client'
/**
 * "Cerca del local" in Lealtad › Programa (.kiro/specs/loyalty-geo-notices.md).
 *  - The store's point: "Estoy en mi local" (browser geolocation) or typed latitude/longitude, always confirmed by the owner
 *    before it is saved (PUT /api/admin/loyalty/location, its own button: it is store-wide, not part of one program).
 *  - Per program: the on/off switch and the text, saved with the program form's "Guardar".
 * Reuses: useConfirmDialog (confirmation), inputClass/buttons of MoneyCardUi, renderNotification through nearbyText (preview).
 * Not reused: no map library (no new dependency); the map is an external link.
 */
import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { useConfirmDialog } from '@/components/ConfirmDialog'
import { inputClass, primaryBtn, secondaryBtn } from './MoneyCardUi'
import {
  NEARBY_MESSAGE_MAX, NEARBY_VARIABLES, NEARBY_PRIVACY_NOTE, nearbyLocationProblem, nearbyText, defaultNearbyText, nearbyMessageProblem, cardTypeOf,
  type CardType, type NotificationContext, type NearbyLocation,
} from '@storehub/schemas'

export interface NearbyValue { enabled: boolean; message: string }

/** "19,4326" and "19.4326" both work; an empty box is "nothing typed" (Number('') would be 0). */
export function parseCoordinate(raw: string): number | null {
  const t = raw.trim().replace(',', '.')
  if (!t) return null
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

const mapUrl = (lat: number, lng: number) => `https://www.google.com/maps?q=${lat},${lng}`

function geolocationErrorText(err: GeolocationPositionError | { code: number }): string {
  if (err.code === 1) return 'El navegador no tiene permiso para ver tu ubicación. Actívalo en los ajustes del navegador o escribe las coordenadas.'
  if (err.code === 3) return 'Tardó demasiado en encontrar tu ubicación. Acércate a una ventana o escribe las coordenadas.'
  return 'No se pudo obtener tu ubicación. Escribe las coordenadas a mano.'
}

function dateText(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' })
}

function LocationBlock({ token }: { token: string }) {
  const qc = useQueryClient()
  const { ask, dialog } = useConfirmDialog()
  const { data, isLoading } = useQuery<{ location: NearbyLocation | null; addressChanged: boolean }>({
    queryKey: ['loyalty-location'],
    queryFn: () => api('/api/admin/loyalty/location', { token }),
  })
  const [lat, setLat] = useState('')
  const [lng, setLng] = useState('')
  const [accuracy, setAccuracy] = useState<number | null>(null)
  const [locating, setLocating] = useState(false)
  const [geoError, setGeoError] = useState('')
  const [saved, setSaved] = useState('')

  const latN = parseCoordinate(lat), lngN = parseCoordinate(lng)
  const typed = lat.trim() !== '' || lng.trim() !== ''
  const problem = typed ? nearbyLocationProblem(latN, lngN) : null
  const valid = typed && !problem && latN !== null && lngN !== null

  const useMyLocation = () => {
    setGeoError(''); setSaved('')
    if (typeof navigator === 'undefined' || !navigator.geolocation) { setGeoError('Este navegador no puede darnos tu ubicación. Escribe las coordenadas a mano.'); return }
    setLocating(true)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocating(false)
        setLat(pos.coords.latitude.toFixed(6)); setLng(pos.coords.longitude.toFixed(6)); setAccuracy(Math.round(pos.coords.accuracy))
      },
      (err) => { setLocating(false); setGeoError(geolocationErrorText(err)) },
      { enableHighAccuracy: true, timeout: 20_000, maximumAge: 0 },
    )
  }

  const save = useMutation({
    mutationFn: () => api('/api/admin/loyalty/location', { method: 'PUT', token, body: JSON.stringify({ lat: latN, lng: lngN, confirmed: true }) }),
    onSuccess: (res: { reissuedPrograms: number }) => {
      setSaved(res.reissuedPrograms > 0
        ? 'Ubicación guardada. Las tarjetas ya instaladas se actualizarán solas en unos minutos, sin avisar al cliente.'
        : 'Ubicación guardada.')
      setLat(''); setLng(''); setAccuracy(null)
      qc.invalidateQueries({ queryKey: ['loyalty-location'] })
      qc.invalidateQueries({ queryKey: ['loyalty-programs'] })
    },
  })

  const confirmAndSave = async () => {
    if (!valid) return
    const ok = await ask({
      title: '¿Este punto es tu local?',
      message: `Latitud ${latN}, longitud ${lngN}. Las tarjetas de tus clientes usarán este punto para mostrarse cuando estén cerca. Antes de confirmar, ábrelo en el mapa y revisa que sea tu local.`,
      confirmLabel: 'Sí, es mi local',
    })
    if (ok) save.mutate()
  }

  const current = data?.location
  return (
    <div className="space-y-3" data-testid="nearby-location">
      <p className="text-sm font-medium text-gray-700">Ubicación del local</p>
      {isLoading ? <p className="text-xs text-gray-400">Cargando…</p> : current ? (
        <p className="text-xs text-gray-600" data-testid="nearby-current">
          Punto guardado{current.confirmedAt ? ` el ${dateText(current.confirmedAt)}` : ''}.{' '}
          <a href={mapUrl(current.lat, current.lng)} target="_blank" rel="noopener noreferrer" className="underline">Ver en el mapa</a>
        </p>
      ) : (
        <p className="text-xs text-gray-500" data-testid="nearby-none">Todavía no marcas tu local. Sin este punto no se puede encender el aviso.</p>
      )}
      {data?.addressChanged && (
        <p className="text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2" data-testid="nearby-address-changed">
          Cambiaste la dirección de tu tienda después de marcar el punto. Confirma que el punto sigue en tu local; el aviso no se apaga solo.
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={useMyLocation} disabled={locating} className={secondaryBtn}>
          {locating ? 'Buscando tu ubicación…' : 'Estoy en mi local'}
        </button>
      </div>
      <p className="text-xs text-gray-400">Usa este botón desde el celular o la computadora estando dentro de tu local. También puedes escribir las coordenadas.</p>
      {geoError && <p className="text-xs text-red-600" role="alert">{geoError}</p>}

      <div className="grid grid-cols-2 gap-3">
        <label className="block text-xs text-gray-500">Latitud
          <input inputMode="decimal" value={lat} onChange={(e) => { setLat(e.target.value); setAccuracy(null); setSaved('') }} placeholder="19.432600" aria-label="Latitud" className={`${inputClass} mt-1`} />
        </label>
        <label className="block text-xs text-gray-500">Longitud
          <input inputMode="decimal" value={lng} onChange={(e) => { setLng(e.target.value); setAccuracy(null); setSaved('') }} placeholder="-99.133200" aria-label="Longitud" className={`${inputClass} mt-1`} />
        </label>
      </div>
      {accuracy !== null && accuracy > 100 && (
        <p className="text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2">La precisión de este equipo es de unos {accuracy} m. Si estás en una computadora, mejor hazlo desde tu celular o revisa el punto en el mapa.</p>
      )}
      {problem && <p className="text-xs text-red-600" role="alert" data-testid="nearby-problem">{problem}</p>}
      {valid && (
        <p className="text-xs"><a href={mapUrl(latN!, lngN!)} target="_blank" rel="noopener noreferrer" className="underline text-gray-600">Ver este punto en el mapa</a></p>
      )}
      <div className="flex items-center gap-3">
        <button type="button" onClick={confirmAndSave} disabled={!valid || save.isPending} className={primaryBtn}>
          {save.isPending ? 'Guardando…' : 'Guardar ubicación'}
        </button>
        <span className="text-xs text-gray-400">Se guarda aparte del resto del programa.</span>
      </div>
      {save.isError && <p className="text-xs text-red-600" role="alert">{(save.error as Error).message}</p>}
      {saved && <p className="text-xs text-green-700" role="status" data-testid="nearby-saved">{saved}</p>}
      {dialog}
    </div>
  )
}

/** The whole "Cerca del local" section of the program form (existing programs only: the point is store-wide). */
export function NearbySection({ token, cardType, value, onChange, example }: {
  token: string
  cardType: CardType
  value: NearbyValue
  onChange: (v: NearbyValue) => void
  example: NotificationContext
}) {
  const type = cardTypeOf(cardType)
  const { data } = useQuery<{ location: NearbyLocation | null }>({ queryKey: ['loyalty-location'], queryFn: () => api('/api/admin/loyalty/location', { token }) })
  const hasLocation = !!data?.location
  const variables = NEARBY_VARIABLES[type]
  const messageProblem = value.message.trim() ? nearbyMessageProblem(value.message.trim(), type) : null
  const sample = { cardType: type, points: example.points, rewardThreshold: example.rewardThreshold }
  const preview = nearbyText(value.message, example, { ...sample, hasExpiry: !!example.expiresText })

  if (type === 'gift') {
    return (
      <section className="bg-white rounded-xl border border-gray-100 p-5 space-y-2" data-testid="nearby-section">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Cerca del local</h4>
        <p className="text-xs text-gray-500">Las tarjetas de regalo no usan este aviso: son de un solo uso y su saldo cambia sin avisar al teléfono.</p>
      </section>
    )
  }
  return (
    <section className="bg-white rounded-xl border border-gray-100 p-5 space-y-4" data-testid="nearby-section">
      <div>
        <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Cerca del local</h4>
        <p className="text-xs text-gray-400 mt-1">
          El celular de tu cliente puede sugerirle esta tarjeta en la pantalla de bloqueo cuando está cerca de tu local. La decide el celular: nosotros
          no recibimos su ubicación ni sabemos cuántas veces se mostró.
        </p>
      </div>
      <LocationBlock token={token} />

      <div className="border-t border-gray-100 pt-4 space-y-3">
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" checked={value.enabled && hasLocation} disabled={!hasLocation && !value.enabled}
            onChange={(e) => onChange({ ...value, enabled: e.target.checked })} data-testid="nearby-toggle" />
          <span>
            <span className="text-sm font-medium text-gray-700">Mostrar la tarjeta cuando esté cerca de mi local</span>
            <span className="block text-xs text-gray-400">
              {hasLocation ? 'Se aplica con el botón Guardar del programa. Solo la ven quienes dieron permiso de ubicación a Wallet.' : 'Primero guarda la ubicación de tu local.'}
            </span>
          </span>
        </label>
        {value.enabled && (
          <div className="pl-6 space-y-2">
            <label className="block text-xs text-gray-500">Texto (solo iPhone; en Android lo pone Google)
              <textarea rows={2} maxLength={NEARBY_MESSAGE_MAX} value={value.message} onChange={(e) => onChange({ ...value, message: e.target.value })}
                placeholder={defaultNearbyText(sample)} aria-label="Texto del aviso cerca del local" className={`${inputClass} mt-1 py-2`} data-testid="nearby-message" />
            </label>
            <div className="flex items-start justify-between gap-3 text-xs text-gray-400">
              <span>Ejemplo: <span className="text-gray-600" data-testid="nearby-preview">{preview}</span></span>
              <span className="shrink-0">{value.message.length}/{NEARBY_MESSAGE_MAX}</span>
            </div>
            {messageProblem && <p className="text-xs text-red-600" role="alert" data-testid="nearby-message-problem">{messageProblem}</p>}
            <p className="text-xs text-gray-400">
              {variables.length > 0
                ? <>Puedes usar{' '}{variables.map((v, i) => <span key={v.key} title={v.help}><code className="text-gray-600">{v.key}</code>{i < variables.length - 1 ? ', ' : '.'}</span>)}</>
                : 'Este tipo de tarjeta no usa variables. Déjalo vacío para usar el texto de siempre.'}
              {' '}No pongas el nombre de tu negocio ni instrucciones: el pase ya lo muestra. Vacío = texto automático según la tarjeta.
            </p>
            <p className="text-xs text-gray-400" data-testid="nearby-panel-privacy">
              Tus clientes verán esto al registrarse: «{NEARBY_PRIVACY_NOTE}»
            </p>
          </div>
        )}
      </div>
    </section>
  )
}
