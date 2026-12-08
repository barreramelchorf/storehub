'use client'
/**
 * Balance expiry of a gift / cashback program on cards already issued (.kiro/specs/loyalty-card-types.md, part 5, P2).
 * The owner picks the last day (at least today + 30 days), sees how many cards and customers it reaches, and confirms.
 * A red "bajo mi responsabilidad" path allows an earlier day (from tomorrow) after typing ENTIENDO. Applied dates that
 * are still ahead can be cancelled. The server enforces every rule; this screen explains them.
 */
import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { useConfirmDialog } from '@/components/ConfirmDialog'
import { EXPIRY_NOTICE_MIN_DAYS, EXPIRY_OVERRIDE_WORD, addDaysYmd, businessYmd, formatMoney, formatShortDate, businessDayEnd } from '@storehub/schemas'

const TZ = process.env.NEXT_PUBLIC_TIMEZONE ?? 'America/Mexico_City'

/** Legal warning shown in red wherever an expiry is activated or shortened (owner's text, P2). */
export const EXPIRY_LEGAL_WARNING = 'Si tus clientes ya tienen saldo, vencerlo sin avisarles con al menos 1 mes de anticipación podría infringir leyes de protección al consumidor. El aviso y las fechas son responsabilidad de tu negocio, no de StoreHub.'

const dateText = (ymd: string) => formatShortDate(businessDayEnd(ymd, TZ), TZ)
const cardsText = (n: number) => (n === 1 ? '1 tarjeta' : `${n} tarjetas`)

export function ExpiryApplySection({ token, programId }: { token: string; programId: string }) {
  const qc = useQueryClient()
  const today = businessYmd(new Date(), TZ)
  const minNormal = addDaysYmd(today, EXPIRY_NOTICE_MIN_DAYS)
  const tomorrow = addDaysYmd(today, 1)
  const [date, setDate] = useState(minNormal)
  const [override, setOverride] = useState(false)
  const [word, setWord] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const { ask, dialog } = useConfirmDialog()

  const { data: applied } = useQuery<{ applied: Array<{ date: string; cards: number; underResponsibility: boolean }> }>({
    queryKey: ['loyalty-expiry', programId],
    queryFn: () => api(`/api/admin/loyalty/programs/${programId}/expiry`, { token }),
  })
  const [preview, setPreview] = useState<{ cards: number; balanceCents: number; reachable: number; notReached: number } | null>(null)
  const [previewError, setPreviewError] = useState('')
  useEffect(() => {
    let cancelled = false
    setPreview(null); setPreviewError('')
    const t = setTimeout(async () => {
      try {
        const r = await api(`/api/admin/loyalty/programs/${programId}/expiry?date=${date}&under=${override}`, { token })
        if (!cancelled) setPreview(r)
      } catch (e: any) { if (!cancelled) setPreviewError(e?.message ?? 'Fecha inválida') }
    }, 250)
    return () => { cancelled = true; clearTimeout(t) }
  }, [date, override, programId, token])

  async function apply() {
    setMessage(null)
    if (!preview) return
    if (override && word.trim().toUpperCase() !== EXPIRY_OVERRIDE_WORD) { setMessage({ ok: false, text: `Escribe ${EXPIRY_OVERRIDE_WORD} para continuar.` }); return }
    const ok = await ask({
      title: override ? 'Aplicar vencimiento bajo tu responsabilidad' : 'Aplicar vencimiento',
      message: `${cardsText(preview.cards)} con saldo (${formatMoney(preview.balanceCents)} en total) ${preview.cards === 1 ? 'vencerá' : 'vencerán'} el ${dateText(date)}. `
        + `${preview.reachable} clientes recibirán el aviso en su celular; ${preview.notReached} no lo recibirán porque no tienen la tarjeta instalada. ${EXPIRY_LEGAL_WARNING}`,
      confirmLabel: 'Aplicar', danger: true,
    })
    if (!ok) return
    setBusy(true)
    try {
      const r = await api(`/api/admin/loyalty/programs/${programId}/expiry`, {
        method: 'POST', token, body: JSON.stringify({ date, underResponsibility: override, ...(override ? { confirmWord: word } : {}) }),
      })
      setMessage({ ok: true, text: r.replay ? `Ese vencimiento ya estaba aplicado (${cardsText(r.cards)}).` : `Listo: ${cardsText(r.cards)} ${r.cards === 1 ? 'vence' : 'vencen'} el ${dateText(date)}. Avisos enviados: ${r.queued}.` })
      setWord(''); setOverride(false)
      qc.invalidateQueries({ queryKey: ['loyalty-expiry', programId] })
    } catch (e: any) { setMessage({ ok: false, text: e?.message ?? 'No se pudo aplicar' }) } finally { setBusy(false) }
  }

  async function cancel(d: string) {
    // Only when another date is live and some cards of this one would be left without expiry (the other date never
    // included them): say it, with the way to include them. A plain cancel keeps the short message.
    let extra = ''
    try {
      const p = await api<{ withoutExpiry: number; otherLive: string[] }>(`/api/admin/loyalty/programs/${programId}/expiry/cancel?date=${d}`, { token })
      if (p.withoutExpiry > 0 && p.otherLive.length > 0) {
        const other = dateText(p.otherLive[p.otherLive.length - 1])
        extra = ` ${cardsText(p.withoutExpiry)} ${p.withoutExpiry === 1 ? 'quedará' : 'quedarán'} sin vencimiento: el vencimiento del ${other} no ${p.withoutExpiry === 1 ? 'la incluye' : 'las incluye'}. Si quieres que también ${p.withoutExpiry === 1 ? 'venza' : 'venzan'}, cancela el del ${other} y vuelve a aplicarlo.`
      }
    } catch { /* the cancel itself still answers; without the preview the plain message is shown */ }
    const ok = await ask({ title: 'Cancelar vencimiento', message: `Las tarjetas que vencen el ${dateText(d)} dejarán de vencer y sus clientes recibirán un aviso.${extra}`, confirmLabel: 'Cancelar vencimiento', cancelLabel: 'Volver' })
    if (!ok) return
    setBusy(true)
    try {
      const r = await api(`/api/admin/loyalty/programs/${programId}/expiry/cancel`, { method: 'POST', token, body: JSON.stringify({ date: d }) })
      setMessage({ ok: true, text: `Vencimiento cancelado: ${cardsText(r.cards)} ya no ${r.cards === 1 ? 'vence' : 'vencen'} el ${dateText(d)}.` })
      qc.invalidateQueries({ queryKey: ['loyalty-expiry', programId] })
    } catch (e: any) { setMessage({ ok: false, text: e?.message ?? 'No se pudo cancelar' }) } finally { setBusy(false) }
  }

  const minDate = override ? tomorrow : minNormal
  return (
    <section className="bg-white rounded-xl border border-gray-100 p-5 space-y-4" data-testid="expiry-apply">
      <div>
        <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Vencer el saldo de tarjetas ya entregadas</h4>
        <p className="text-xs text-gray-500 mt-1">Solo cambia las tarjetas que hoy tienen saldo. Las que ya vencen antes conservan su fecha. Cada cliente recibe un aviso en su celular.</p>
      </div>
      {(applied?.applied?.length ?? 0) > 0 && (
        <div className="space-y-2">
          {applied!.applied.map((a) => (
            <div key={a.date} className="flex items-center justify-between gap-3 border border-gray-100 rounded-lg px-3 py-2 text-sm">
              <span>Vencen el <strong>{dateText(a.date)}</strong> · {cardsText(a.cards)}{a.underResponsibility ? ' · con menos de 30 días de aviso' : ''}</span>
              <button type="button" onClick={() => cancel(a.date)} disabled={busy} className="min-h-[40px] border border-gray-200 rounded-lg px-3 text-gray-700 hover:bg-gray-50 disabled:opacity-50">Cancelar</button>
            </div>
          ))}
        </div>
      )}
      <label className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
        Último día del saldo:
        <input type="date" min={minDate} value={date} onChange={(e) => setDate(e.target.value)} aria-label="Último día del saldo"
          className="border border-gray-300 rounded-lg px-2 min-h-[44px] text-sm" />
      </label>
      {previewError && <p className="text-sm text-red-600" role="alert">{previewError}</p>}
      {preview && (
        <p className="text-sm text-gray-700 bg-gray-50 rounded-lg px-3 py-2" data-testid="expiry-preview">
          {cardsText(preview.cards)} con saldo ({formatMoney(preview.balanceCents)}). Recibirán el aviso: {preview.reachable}. Sin aviso (no tienen la tarjeta instalada): {preview.notReached}.
        </p>
      )}
      <p className="text-sm font-medium text-red-700" data-testid="expiry-legal">{EXPIRY_LEGAL_WARNING}</p>
      {!override ? (
        <div className="flex flex-col sm:flex-row gap-2">
          <button type="button" onClick={apply} disabled={busy || !preview || preview.cards === 0}
            className="min-h-[44px] bg-gray-900 text-white rounded-lg px-4 text-sm font-medium hover:bg-gray-800 disabled:opacity-50">
            {preview?.cards === 0 ? 'No hay tarjetas que cambiar' : 'Aplicar vencimiento'}
          </button>
          <button type="button" onClick={() => { setOverride(true); setDate(tomorrow) }} disabled={busy}
            className="min-h-[44px] bg-white border border-red-300 text-red-700 rounded-lg px-4 text-sm font-medium hover:bg-red-50">
            Aplicar antes de 30 días, bajo mi responsabilidad
          </button>
        </div>
      ) : (
        <div className="border border-red-200 bg-red-50 rounded-lg p-3 space-y-2" data-testid="expiry-override">
          <p className="text-sm text-red-800">Vas a dar a tus clientes menos de {EXPIRY_NOTICE_MIN_DAYS} días de aviso. La fecha puede ser a partir de mañana. Escribe <strong>{EXPIRY_OVERRIDE_WORD}</strong> para confirmar que es bajo responsabilidad de tu negocio.</p>
          <input type="text" value={word} onChange={(e) => setWord(e.target.value)} aria-label="Escribe ENTIENDO" placeholder={EXPIRY_OVERRIDE_WORD}
            className="w-full border border-red-300 rounded-lg px-3 min-h-[44px] text-sm bg-white" />
          <div className="flex flex-col sm:flex-row gap-2">
            <button type="button" onClick={apply} disabled={busy || !preview || preview.cards === 0 || word.trim().toUpperCase() !== EXPIRY_OVERRIDE_WORD}
              className="min-h-[44px] bg-red-600 text-white rounded-lg px-4 text-sm font-medium hover:bg-red-700 disabled:opacity-50">Aplicar bajo mi responsabilidad</button>
            <button type="button" onClick={() => { setOverride(false); setWord(''); setDate(minNormal) }} className="min-h-[44px] border border-gray-200 bg-white rounded-lg px-4 text-sm text-gray-700">Volver a {EXPIRY_NOTICE_MIN_DAYS} días</button>
          </div>
        </div>
      )}
      {message && <p className={`text-sm rounded-lg px-3 py-2 ${message.ok ? 'bg-green-50 text-green-800' : 'bg-red-50 text-red-700'}`} role="status">{message.text}</p>}
      {dialog}
    </section>
  )
}
