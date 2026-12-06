// Small custom icons in lucide's style (24 grid, stroke 2, currentColor).

export function TrafficLightIcon({ size = 18, className, strokeWidth = 2, ...rest }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
      {...rest}
    >
      <rect x="7" y="2" width="10" height="20" rx="3" />
      <circle cx="12" cy="7" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="12" cy="17" r="1.6" />
    </svg>
  )
}

/** Brand mark: a signal head with lit lamps. */
export function BrandMark({ size = 30 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden>
      <rect x="9.5" y="1.5" width="13" height="29" rx="4.5" fill="#0f172a" stroke="#334155" strokeWidth="1.4" />
      <circle cx="16" cy="8.5" r="3" fill="#ef4444" opacity="0.28" />
      <circle cx="16" cy="16" r="3" fill="#eab308" opacity="0.28" />
      <circle cx="16" cy="23.5" r="3" fill="#22c55e" />
      <circle cx="16" cy="23.5" r="5.5" fill="#22c55e" opacity="0.18" />
    </svg>
  )
}
