import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react'

// ---------------------------------------------------------------------------
// Toasts: short confirmations for actions that changed server state.
// `useToast()` returns { success, error, info, dismiss }.
// ---------------------------------------------------------------------------

const NOOP = () => {}
const ToastContext = createContext({ success: NOOP, error: NOOP, info: NOOP, dismiss: NOOP })

const TONES = {
  success: {
    icon: CircleCheck,
    accent: 'text-green-400',
    ring: 'border-go/35',
    bar: 'bg-go',
  },
  error: {
    icon: CircleAlert,
    accent: 'text-red-400',
    ring: 'border-stop/35',
    bar: 'bg-stop',
  },
  info: {
    icon: Info,
    accent: 'text-accent',
    ring: 'border-line-strong',
    bar: 'bg-accent',
  },
}

let nextId = 0

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([])
  const timers = useRef(new Map())

  const dismiss = useCallback((id) => {
    const timer = timers.current.get(id)
    if (timer) {
      clearTimeout(timer)
      timers.current.delete(id)
    }
    setToasts((list) => list.filter((t) => t.id !== id))
  }, [])

  const push = useCallback(
    (message, { tone = 'success', title, timeout = 4200 } = {}) => {
      if (!message) return null
      const id = ++nextId
      setToasts((list) => [...list.slice(-3), { id, message, title, tone }])
      if (timeout) {
        timers.current.set(
          id,
          setTimeout(() => {
            timers.current.delete(id)
            setToasts((list) => list.filter((t) => t.id !== id))
          }, timeout),
        )
      }
      return id
    },
    [],
  )

  useEffect(() => {
    const pending = timers.current
    return () => {
      pending.forEach((timer) => clearTimeout(timer))
      pending.clear()
    }
  }, [])

  const api = useMemo(
    () => ({
      success: (message, options) => push(message, { ...options, tone: 'success' }),
      error: (message, options) => push(message, { ...options, tone: 'error', timeout: options?.timeout ?? 7000 }),
      info: (message, options) => push(message, { ...options, tone: 'info' }),
      dismiss,
    }),
    [push, dismiss],
  )

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div
        aria-live="polite"
        aria-atomic="false"
        className="pointer-events-none fixed inset-x-0 bottom-0 z-[70] flex flex-col items-center gap-2 px-4 pb-4 sm:items-end sm:px-6 sm:pb-6"
      >
        {toasts.map((t) => {
          const tone = TONES[t.tone] || TONES.info
          const Icon = tone.icon
          return (
            <div
              key={t.id}
              role="status"
              className={clsx(
                'pointer-events-auto relative flex w-full max-w-sm animate-toast-in items-start gap-3 overflow-hidden rounded-xl border bg-[#0c1322]/95 py-3 pl-4 pr-2.5 text-[0.86rem] shadow-2xl shadow-black/40 backdrop-blur',
                tone.ring,
              )}
            >
              <span aria-hidden className={clsx('absolute inset-y-0 left-0 w-[3px]', tone.bar)} />
              <Icon size={18} className={clsx('mt-0.5 shrink-0', tone.accent)} aria-hidden />
              <div className="min-w-0 flex-1">
                {t.title && <div className="font-medium text-ink">{t.title}</div>}
                <div className="break-words leading-snug text-slate-300">{t.message}</div>
              </div>
              <button
                type="button"
                onClick={() => dismiss(t.id)}
                className="focus-ring -my-0.5 shrink-0 rounded-md p-1 text-faint transition-colors duration-100 hover:text-ink"
                aria-label="Dismiss notification"
              >
                <X size={14} />
              </button>
            </div>
          )
        })}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast() {
  return useContext(ToastContext)
}

export default ToastProvider
