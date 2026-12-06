import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Load data from an async function. Re-runs when deps change.
 * Returns {data, error, loading, reload, setData}.
 * `reload({silent:true})` refreshes without flipping `loading` (for polling).
 */
export function useApi(fn, deps = [], { enabled = true, initial = null } = {}) {
  const [data, setData] = useState(initial)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(enabled)
  const fnRef = useRef(fn)
  fnRef.current = fn
  const seq = useRef(0)

  const reload = useCallback(
    async ({ silent = false } = {}) => {
      const id = ++seq.current
      if (!silent) setLoading(true)
      try {
        const result = await fnRef.current()
        if (id === seq.current) {
          setData(result)
          setError(null)
        }
        return result
      } catch (err) {
        if (id === seq.current && err?.name !== 'AbortError') setError(err)
        return undefined
      } finally {
        if (id === seq.current) setLoading(false)
      }
    },
    [],
  )

  useEffect(() => {
    if (!enabled) {
      setLoading(false)
      return undefined
    }
    reload()
    return () => {
      seq.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ...deps])

  return { data, error, loading, reload, setData }
}

/** setInterval that always calls the latest callback; pass delay=null to pause. */
export function useInterval(callback, delay) {
  const saved = useRef(callback)
  saved.current = callback
  useEffect(() => {
    if (delay === null || delay === undefined) return undefined
    const id = setInterval(() => saved.current(), delay)
    return () => clearInterval(id)
  }, [delay])
}

export function useLocalStorage(key, initialValue) {
  const [value, setValue] = useState(() => {
    try {
      const raw = window.localStorage.getItem(key)
      return raw === null ? initialValue : JSON.parse(raw)
    } catch {
      return initialValue
    }
  })
  useEffect(() => {
    try {
      window.localStorage.setItem(key, JSON.stringify(value))
    } catch {
      /* storage unavailable */
    }
  }, [key, value])
  return [value, setValue]
}

/** Run an async action with pending + error state. */
export function useAction(fn) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(null)
  const fnRef = useRef(fn)
  fnRef.current = fn
  const run = useCallback(async (...args) => {
    setPending(true)
    setError(null)
    try {
      return await fnRef.current(...args)
    } catch (err) {
      setError(err)
      return undefined
    } finally {
      setPending(false)
    }
  }, [])
  return { run, pending, error, setError }
}

/** Reactive CSS media query match. */
export function useMediaQuery(query) {
  const get = () => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(query).matches : true)
  const [matches, setMatches] = useState(get)
  useEffect(() => {
    if (!window.matchMedia) return undefined
    const mql = window.matchMedia(query)
    const onChange = () => setMatches(mql.matches)
    onChange()
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [query])
  return matches
}

/**
 * Set the browser tab title for the current page.
 * Pass the page name only; the app suffix is added here.
 */
export function useDocumentTitle(title) {
  useEffect(() => {
    document.title = title ? `${title} · Traffic AI` : 'Traffic AI · Monitoring & Adaptive Signal Control'
  }, [title])
}
