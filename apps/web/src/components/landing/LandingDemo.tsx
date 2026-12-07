'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { WalletButtons } from '@/components/WalletButtons'
import { currentWalletPlatform, type WalletPlatform } from '@/lib/wallet-platform'
import {
  DEMO_NAME_MAX, EXPIRY_NOTE, JOURNEY, PRIVACY_FORM, clearSession, demoRequest, errorMessage, filledStamps, formatTimeLeft, handoffHash, installNotice, loadSession,
  newRequestId, parseHandoff, pollDelayMs, prizesText, saveSession, soundLine, stampsText, stepState,
  type DemoCard, type DemoConfig, type DemoSession, type StepKey,
} from '@/lib/landing-demo'

type Phase = 'loading' | 'unavailable' | 'form' | 'card'

function storage(): Storage | null {
  try { return window.localStorage } catch { return null }
}

export function LandingDemo({ walletPendingMs }: { walletPendingMs?: number }) {
  const [phase, setPhase] = useState<Phase>('loading')
  const [config, setConfig] = useState<DemoConfig | null>(null)
  const [platform, setPlatform] = useState<WalletPlatform>('other')
  const [session, setSession] = useState<DemoSession | null>(null)
  const [card, setCard] = useState<DemoCard | null>(null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState<null | 'create' | StepKey>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [saved, setSaved] = useState(true)
  const [qr, setQr] = useState<string | null>(null)
  const wasInstalled = useRef(false)
  const startedAt = useRef(Date.now())
  // One requestId per tap that is still unanswered: a retry after a lost connection sends the SAME id, so the server never sends twice.
  const requestIds = useRef<Partial<Record<StepKey, string>>>({})

  // Apply a card state coming from the server. Remember if it was ever seen installed (to notice a deleted card).
  const applyCard = useCallback((c: DemoCard) => {
    setCard((prev) => {
      if (prev?.installed === 'yes') wasInstalled.current = true
      if (c.installed === 'yes') wasInstalled.current = false
      return c
    })
  }, [])

  const dropSession = useCallback((message: string | null) => {
    clearSession(storage())
    setSession(null); setCard(null); wasInstalled.current = false
    setPhase('form')
    setNotice(message)
  }, [])

  // First load: demo availability and the visitor's card (if the same browser already made one).
  useEffect(() => {
    let alive = true
    setPlatform(currentWalletPlatform())
    ;(async () => {
      const cfg = await demoRequest<DemoConfig>('/config')
      if (!alive) return
      if (!cfg.ok || !cfg.body.available) { setPhase('unavailable'); return }
      setConfig(cfg.body)
      // A phone opened from the computer's QR continues with the same card (the token travels in the #fragment).
      const handoff = parseHandoff(window.location.hash)
      if (handoff) {
        const r = await demoRequest(`/cards/${handoff.cardId}`, { token: handoff.token })
        window.history.replaceState(null, '', window.location.pathname + '#demo')
        if (!alive) return
        if (r.ok) {
          const adopted: DemoSession = { cardId: handoff.cardId, token: handoff.token, appleUrl: r.body.appleUrl, googleUrl: r.body.googleUrl }
          setSaved(saveSession(storage(), adopted))
          setSession(adopted); setCard(r.body); startedAt.current = Date.now(); setPhase('card'); return
        }
      }
      const s = loadSession(storage())
      if (s) {
        const r = await demoRequest(`/cards/${s.cardId}`, { token: s.token })
        if (!alive) return
        if (r.ok) { setSession(s); setCard(r.body); startedAt.current = Date.now(); setPhase('card'); return }
        clearSession(storage())
        if (r.status === 410) setNotice('Tu tarjeta de prueba anterior caducó. Crea otra para seguir probando.')
      }
      setPhase('form')
    })()
    return () => { alive = false }
  }, [])

  // QR to open the demo on the phone (computers only; loaded on demand so phones never download it).
  useEffect(() => {
    if (platform !== 'other' || phase === 'loading' || phase === 'unavailable') return
    let alive = true
    const target = `${window.location.origin}/${session ? handoffHash(session) : '#demo'}`
    import('qrcode').then((QR) => QR.toDataURL(target, { margin: 1, width: 168, color: { dark: '#0A2540', light: '#FFFFFF' } }))
      .then((url) => { if (alive) setQr(url) }).catch(() => {})
    return () => { alive = false }
  }, [platform, phase, session])

  // Keep the card state fresh: fast while the visitor installs it, slow afterwards, and right away on coming back.
  useEffect(() => {
    if (phase !== 'card' || !session) return
    let timer: ReturnType<typeof setTimeout>
    let stopped = false
    const refresh = async () => {
      if (stopped || document.visibilityState === 'hidden') return
      const r = await demoRequest(`/cards/${session.cardId}`, { token: session.token })
      if (stopped) return
      if (r.ok) applyCard(r.body)
      else if (r.status === 410 || r.status === 404) { dropSession(errorMessage(r.status, r.body)); return }
    }
    const loop = () => {
      timer = setTimeout(async () => { await refresh(); if (!stopped) loop() }, pollDelayMs(card?.installed ?? 'no', Date.now() - startedAt.current))
    }
    const onVisible = () => { if (document.visibilityState === 'visible') refresh() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    loop()
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('focus', onVisible) }
  }, [phase, session, card?.installed, applyCard, dropSession])

  async function createCard(e: React.FormEvent) {
    e.preventDefault()
    if (busy) return
    const clean = name.trim()
    if (!clean) { setError('Escribe tu nombre para crear tu tarjeta.'); return }
    setBusy('create'); setError(null); setNotice(null)
    const r = await demoRequest<DemoCard & { demoToken: string; appleUrl: string | null; googleUrl: string | null }>('/cards', { method: 'POST', body: { name: clean } })
    setBusy(null)
    if (!r.ok) { setError(errorMessage(r.status, r.body)); return }
    const s: DemoSession = { cardId: r.body.cardId, token: r.body.demoToken, appleUrl: r.body.appleUrl, googleUrl: r.body.googleUrl }
    setSaved(saveSession(storage(), s))
    setSession(s); setCard(r.body); setName(''); startedAt.current = Date.now(); wasInstalled.current = false
    setPhase('card')
  }

  const SENT: Record<StepKey, string> = {
    visit: 'Visita registrada. Mira tu celular: el aviso llega en unos segundos.',
    win: '¡Premio ganado! Mira tu celular: te llegó el aviso del premio.',
    redeem: '¡Premio canjeado! Mira tu celular: te llegó el aviso del canje.',
    offer: 'Oferta enviada. Mira tu celular: te llegó como a tus clientes.',
    birthday: 'Aviso de cumpleaños enviado. Mira tu celular.',
    inactive: 'Aviso de "Te extrañamos" enviado. Mira tu celular.',
  }

  async function act(kind: StepKey) {
    if (!session || busy) return
    setBusy(kind); setError(null); setNotice(null)
    // visit has no requestId (3 s between notices of a card); the others do.
    const id = kind === 'visit' ? undefined : (requestIds.current[kind] ??= newRequestId())
    const path = kind === 'offer' || kind === 'birthday' || kind === 'inactive' ? 'notice' : kind
    const body = kind === 'visit' ? {} : path === 'notice' ? { kind, requestId: id } : { requestId: id }
    const r = await demoRequest(`/cards/${session.cardId}/${path}`, { method: 'POST', token: session.token, body })
    setBusy(null)
    if (r.status !== 0) delete requestIds.current[kind] // answered (even with an error): the next tap is a new action
    if (r.status === 410 || r.status === 404) { dropSession(errorMessage(r.status, r.body)); return }
    if (typeof r.body?.points === 'number') applyCard(r.body)
    if (!r.ok) { setError(errorMessage(r.status, r.body)); return }
    setNotice(kind === 'visit' && r.body.prizeReady ? '¡Completaste tus sellos! Mira tu celular: te llegó el aviso del premio.' : SENT[kind])
  }

  const shell = 'rounded-2xl bg-white p-6 shadow-sm ring-1 ring-[var(--color-border)] md:p-8'

  if (phase === 'loading') {
    return <div className={shell} aria-busy="true"><p className="text-sm text-gray-500">Preparando la demo…</p></div>
  }
  if (phase === 'unavailable') {
    return (
      <div className={shell}>
        <p className="font-medium text-[var(--color-text-dark)]">La demo no está disponible por ahora.</p>
        <p className="mt-1 text-sm">Mientras tanto, mira cómo funciona más abajo o escríbenos y te la mostramos.</p>
      </div>
    )
  }

  if (phase === 'form' || !card || !session) {
    return (
      <div className={shell}>
        <div className="grid gap-8 md:grid-cols-[1fr_auto] md:items-center">
          <form onSubmit={createCard} noValidate>
            <h3 className="text-xl font-bold text-[var(--color-text-dark)]">Crea tu tarjeta de prueba</h3>
            <p className="mt-1 text-sm">Solo necesitamos tu nombre. En menos de un minuto verás cómo le llega un sello a un cliente.</p>
            <label htmlFor="demo-name" className="label mt-5">Tu nombre</label>
            <input
              id="demo-name" className="input" value={name} maxLength={DEMO_NAME_MAX} autoComplete="given-name"
              onChange={(e) => setName(e.target.value)} placeholder="Ej. Ana" aria-describedby="demo-privacy"
            />
            {notice && <p className="mt-3 text-sm text-[var(--color-text-dark)]" role="status">{notice}</p>}
            {error && <p className="mt-3 text-sm text-red-600" role="alert">{error}</p>}
            <button type="submit" disabled={busy === 'create'} className="btn-primary mt-4 w-full py-3 text-base disabled:opacity-60 md:w-auto md:px-8">
              {busy === 'create' ? 'Creando tu tarjeta…' : 'Crear mi tarjeta de prueba'}
            </button>
            <p id="demo-privacy" className="mt-3 text-xs text-gray-500">
              {PRIVACY_FORM(config?.ttlHours ?? 24)}
            </p>
          </form>
          {platform === 'other' && (
            <div className="hidden text-center md:block">
              {qr ? <img src={qr} width={168} height={168} alt="Código QR para abrir la demo en tu celular" className="mx-auto rounded-lg ring-1 ring-[var(--color-border)]" /> : <div className="mx-auto h-[168px] w-[168px] rounded-lg bg-gray-100" />}
              <p className="mt-2 max-w-[190px] text-xs text-gray-600">¿Estás en computadora? Escanea el código con tu celular y haz la demo desde ahí.</p>
            </div>
          )}
        </div>
      </div>
    )
  }

  const inst = installNotice({ platform, installed: card.installed, wasInstalled: wasInstalled.current })
  const sound = soundLine(platform, card.soundsLeft)
  const tone = inst.tone === 'ok' ? 'text-emerald-700 bg-emerald-50' : inst.tone === 'warn' ? 'text-amber-800 bg-amber-50' : 'text-gray-700 bg-gray-50'
  const goal = card.goal

  return (
    <div className={shell}>
      <div className="grid gap-8 md:grid-cols-[1fr_auto]">
        <div className="space-y-6">
          <div>
            <h3 className="text-xl font-bold text-[var(--color-text-dark)]">Tu tarjeta de prueba</h3>
            <p className="mt-1 text-sm">Caduca en {formatTimeLeft(card.minutesLeft)}. {EXPIRY_NOTE}</p>
            {!saved && <p className="mt-2 text-xs text-amber-800">Tu navegador no deja guardar la tarjeta: si cierras esta página no podrás volver a ella.</p>}
          </div>

          <section aria-labelledby="demo-step1">
            <h4 id="demo-step1" className="font-semibold text-[var(--color-text-dark)]">Primero, agrégala a tu billetera</h4>
            <div className="mt-3 max-w-sm"><WalletButtons appleUrl={session.appleUrl} googleUrl={session.googleUrl} pendingMs={walletPendingMs} /></div>
            <p className={`mt-3 rounded-lg px-3 py-2 text-sm ${tone}`} role="status">{inst.text}</p>
          </section>

          <section aria-labelledby="demo-progress" className="rounded-xl bg-[var(--color-surface)] p-4">
            <h4 id="demo-progress" className="sr-only">Tu progreso</h4>
            <ol className="flex flex-wrap gap-2" aria-label={stampsText(card)}>
              {Array.from({ length: card.goal }, (_, i) => (
                <li key={i} className={`flex h-10 w-10 items-center justify-center rounded-full text-lg ${i < filledStamps(card.points, card.goal) ? 'bg-[#7C4A2D] text-amber-100' : 'bg-gray-200 text-gray-400'}`} aria-hidden="true">★</li>
              ))}
            </ol>
            <p className="mt-2 text-sm font-medium text-[var(--color-text-dark)]" data-testid="progress">{stampsText(card)} · <span data-testid="prizes">{prizesText(card)}</span></p>
          </section>

          <div aria-live="polite">
            {notice && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{notice}</p>}
            {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{error}</p>}
            {sound && <p className="mt-2 text-sm text-gray-600" data-testid="sound-line">{sound}</p>}
          </div>

          {JOURNEY.map((step, i) => {
            const st = stepState(step.key, card)
            const days = card.notices.inactive.days
            return (
              <section key={step.key} aria-labelledby={`demo-step-${step.key}`}>
                <h4 id={`demo-step-${step.key}`} className="font-semibold text-[var(--color-text-dark)]">
                  <span className="mr-2 inline-flex h-6 w-6 items-center justify-center rounded-full bg-[var(--color-primary)] text-xs text-white">{i + 1}</span>{step.title}
                </h4>
                <button
                  type="button" data-step={step.key} onClick={() => act(step.key)} disabled={!!busy || st.disabled}
                  className="btn-primary mt-3 min-h-[44px] w-full py-3 text-base disabled:opacity-50 sm:w-auto sm:px-8"
                >
                  {busy === step.key ? 'Enviando…' : step.button}
                </button>
                {st.reason && <p className="mt-2 text-sm text-amber-800" data-testid={`reason-${step.key}`}>{st.reason}</p>}
                <p className="mt-2 text-sm text-gray-600">{step.how(days)}</p>
              </section>
            )
          })}

          <button type="button" onClick={() => dropSession(null)} className="text-sm text-gray-500 underline">Empezar con otra tarjeta</button>
        </div>
        {platform === 'other' && (
          <div className="hidden text-center md:block">
            {qr ? <img src={qr} width={168} height={168} alt="Código QR para abrir la demo en tu celular" className="mx-auto rounded-lg ring-1 ring-[var(--color-border)]" /> : <div className="mx-auto h-[168px] w-[168px] rounded-lg bg-gray-100" />}
            <p className="mt-2 max-w-[190px] text-xs text-gray-600">Escanea el código con tu celular para agregar esta misma tarjeta y recibir los avisos.</p>
          </div>
        )}
      </div>
    </div>
  )
}
