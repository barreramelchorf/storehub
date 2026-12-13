/**
 * Live search controller (no React, so it can be tested with fake timers): waits `debounceMs` after the last keystroke,
 * aborts the request that is still in flight, and ignores any answer that is not for the latest text. Used by
 * CardSearch (.kiro/specs/loyalty-search.md, §3.3). The text typed is never logged.
 */
export interface LiveSearchState<T> {
  /** idle: nothing typed. hint: typed but too short to search. loading: waiting for the latest answer. done / error. */
  status: 'idle' | 'hint' | 'loading' | 'done' | 'error'
  /** Results for `answeredText` (kept while the next search loads, flagged by `stale`). */
  items: T[]
  /** True while `items` belong to an older text than the one in the box: the screen must not offer actions on them. */
  stale: boolean
  /** Message for hint and error states. */
  message: string | null
}

export interface LiveSearchOptions<T> {
  fetcher: (text: string, signal: AbortSignal) => Promise<T[]>
  /** A message when the text is too short or not valid to search, else null. */
  problem: (text: string) => string | null
  /** Message for a failed request (the server's text when it has one). */
  errorMessage: (err: unknown) => string
  onChange: (state: LiveSearchState<T>) => void
  debounceMs?: number
}

export const LIVE_SEARCH_DEBOUNCE_MS = 300

export function createLiveSearch<T>(opts: LiveSearchOptions<T>) {
  const debounceMs = opts.debounceMs ?? LIVE_SEARCH_DEBOUNCE_MS
  let timer: ReturnType<typeof setTimeout> | null = null
  let controller: AbortController | null = null
  let seq = 0
  let state: LiveSearchState<T> = { status: 'idle', items: [], stale: false, message: null }
  let disposed = false

  const emit = (next: LiveSearchState<T>) => { if (disposed) return; state = next; opts.onChange(state) }
  const cancel = () => {
    if (timer) { clearTimeout(timer); timer = null }
    if (controller) { controller.abort(); controller = null }
  }

  function setText(text: string) {
    cancel()
    const mine = ++seq
    const trimmed = text.trim()
    if (!trimmed) return emit({ status: 'idle', items: [], stale: false, message: null })
    const problem = opts.problem(trimmed)
    if (problem) return emit({ status: 'hint', items: [], stale: false, message: problem })
    // Keep the old results on screen (no flicker) but mark them stale so they cannot be acted on.
    emit({ status: 'loading', items: state.items, stale: true, message: null })
    timer = setTimeout(async () => {
      timer = null
      const ctl = new AbortController()
      controller = ctl
      try {
        const items = await opts.fetcher(trimmed, ctl.signal)
        if (mine !== seq || disposed) return // an older answer must never replace a newer search
        controller = null
        emit({ status: 'done', items, stale: false, message: null })
      } catch (err) {
        if (mine !== seq || disposed || ctl.signal.aborted) return
        controller = null
        emit({ status: 'error', items: [], stale: false, message: opts.errorMessage(err) })
      }
    }, debounceMs)
  }

  function dispose() { disposed = true; seq++; cancel() }
  return { setText, dispose, get state() { return state } }
}
