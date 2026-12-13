import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createLiveSearch, LIVE_SEARCH_DEBOUNCE_MS, type LiveSearchState } from '../live-search'
import { parseCardSearchText, handoffNeedsManager } from '@storehub/schemas'

// Controllable fetcher: each call returns a promise the test resolves (or rejects) when it wants.
function setup() {
  const calls: { text: string; signal: AbortSignal; resolve: (v: string[]) => void; reject: (e: unknown) => void }[] = []
  const states: LiveSearchState<string>[] = []
  const s = createLiveSearch<string>({
    fetcher: (text, signal) => new Promise((resolve, reject) => { calls.push({ text, signal, resolve, reject }) }),
    problem: (t) => { const p = parseCardSearchText(t); return p.kind === 'error' ? p.message : null },
    errorMessage: (e: any) => `error:${e?.message}`,
    onChange: (st) => states.push(st),
  })
  return { s, calls, states, last: () => states[states.length - 1] }
}

describe('createLiveSearch', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('espera 300 ms sin teclear y manda una sola petición con el último texto', async () => {
    const { s, calls } = setup()
    for (const t of ['mar', 'mari', 'maria']) { s.setText(t); await vi.advanceTimersByTimeAsync(100) }
    expect(calls).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(LIVE_SEARCH_DEBOUNCE_MS)
    expect(calls.map((c) => c.text)).toEqual(['maria'])
  })

  it('menos de 3 letras o 4 dígitos: no pide nada y muestra la ayuda', async () => {
    const { s, calls, last } = setup()
    s.setText('ma'); await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toHaveLength(0)
    expect(last()).toMatchObject({ status: 'hint', message: 'Escribe al menos 3 letras del nombre o 4 dígitos del celular.' })
    s.setText('123'); await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toHaveLength(0)
  })

  it('la respuesta lenta de la búsqueda anterior no pisa a la nueva', async () => {
    const { s, calls, last } = setup()
    s.setText('mar'); await vi.advanceTimersByTimeAsync(300)
    s.setText('maria'); await vi.advanceTimersByTimeAsync(300)
    expect(calls.map((c) => c.text)).toEqual(['mar', 'maria'])
    expect(calls[0].signal.aborted).toBe(true) // the older request was cancelled
    calls[1].resolve(['María López'])
    await vi.advanceTimersByTimeAsync(0)
    expect(last()).toMatchObject({ status: 'done', items: ['María López'], stale: false })
    // The old one answers anyway (it ignored the abort): it must be dropped.
    calls[0].resolve(['Mario', 'Marta', 'Marcos'])
    await vi.advanceTimersByTimeAsync(0)
    expect(last()).toMatchObject({ status: 'done', items: ['María López'] })
  })

  it('si la nueva llega primero y la vieja después, se queda la nueva (orden invertido)', async () => {
    const { s, calls, last } = setup()
    s.setText('mar'); await vi.advanceTimersByTimeAsync(300)
    s.setText('maria'); await vi.advanceTimersByTimeAsync(300)
    calls[0].resolve(['viejo']); await vi.advanceTimersByTimeAsync(0)
    expect(last().items).not.toContain('viejo')
    calls[1].resolve(['nuevo']); await vi.advanceTimersByTimeAsync(0)
    expect(last().items).toEqual(['nuevo'])
  })

  it('mientras llega la nueva, los resultados viejos siguen a la vista pero marcados como viejos (sin acciones)', async () => {
    const { s, calls, last } = setup()
    s.setText('mar'); await vi.advanceTimersByTimeAsync(300)
    calls[0].resolve(['Mario']); await vi.advanceTimersByTimeAsync(0)
    s.setText('maria')
    expect(last()).toMatchObject({ status: 'loading', items: ['Mario'], stale: true })
  })

  it('vaciar el campo cancela la petición en vuelo y limpia los resultados', async () => {
    const { s, calls, last } = setup()
    s.setText('maria'); await vi.advanceTimersByTimeAsync(300)
    s.setText('  ')
    expect(calls[0].signal.aborted).toBe(true)
    expect(last()).toMatchObject({ status: 'idle', items: [], stale: false })
    calls[0].resolve(['tarde']); await vi.advanceTimersByTimeAsync(0)
    expect(last().status).toBe('idle')
  })

  it('un error de la búsqueda vieja no tapa los resultados de la nueva; el de la última sí se muestra', async () => {
    const { s, calls, last } = setup()
    s.setText('mar'); await vi.advanceTimersByTimeAsync(300)
    s.setText('maria'); await vi.advanceTimersByTimeAsync(300)
    calls[0].reject(new Error('abortada')); await vi.advanceTimersByTimeAsync(0)
    expect(last().status).toBe('loading')
    calls[1].reject(new Error('429')); await vi.advanceTimersByTimeAsync(0)
    expect(last()).toMatchObject({ status: 'error', message: 'error:429', items: [] })
  })

  it('dispose (al cerrar la ventana) cancela todo y no avisa más', async () => {
    const { s, calls, states } = setup()
    s.setText('maria'); await vi.advanceTimersByTimeAsync(300)
    const n = states.length
    s.dispose()
    expect(calls[0].signal.aborted).toBe(true)
    calls[0].resolve(['x']); await vi.advanceTimersByTimeAsync(0)
    expect(states).toHaveLength(n)
  })

  it('dispose antes de que venza el debounce: no se manda la petición', async () => {
    const { s, calls } = setup()
    s.setText('maria'); s.dispose(); await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toHaveLength(0)
  })
})

describe('reglas compartidas con la API (@storehub/schemas)', () => {
  it('nombre y celular', () => {
    expect(parseCardSearchText('José  Pérez')).toEqual({ kind: 'name', words: ['José', 'Pérez'] })
    expect(parseCardSearchText('+52 55 1234 5678')).toEqual({ kind: 'phone', digits: '5512345678', whole: true })
    expect(parseCardSearchText('5678')).toEqual({ kind: 'phone', digits: '5678', whole: false })
    expect(parseCardSearchText('12').kind).toBe('error')
    expect(parseCardSearchText('ab').kind).toBe('error')
  })
  it('entregar tarjeta: regalo y cashback solo admin/gerente', () => {
    expect(['gift', 'cashback'].every(handoffNeedsManager)).toBe(true)
    expect(['stamps', 'coupon', 'discount', undefined, null].some((t) => handoffNeedsManager(t as any))).toBe(false)
  })
})
