import { Link } from 'react-router-dom'
import clsx from 'clsx'
import { AlertTriangle, Inbox, LoaderCircle, RefreshCw } from 'lucide-react'
import { DENSITY_COLORS, SEVERITY_COLORS, CONGESTION_COLORS, CONGESTION_LABELS } from '../lib/theme'
import { humanize } from '../lib/format'

// ---------------------------------------------------------------------------
// Layout primitives
// ---------------------------------------------------------------------------

export function PageHeader({ title, description, actions, children }) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0 max-w-3xl">
        <h1 className="font-display text-[1.75rem] font-semibold leading-tight text-ink">{title}</h1>
        {description && <p className="mt-1 text-[0.95rem] text-muted">{description}</p>}
        {children}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  )
}

export function Panel({ title, subtitle, actions, children, className, bodyClassName, padded = true, as: Tag = 'section' }) {
  return (
    <Tag className={clsx('panel min-w-0', className)}>
      {(title || actions) && (
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-3.5">
          <div className="min-w-0">
            {title && <h2 className="font-display text-[1.05rem] font-semibold leading-snug text-ink">{title}</h2>}
            {subtitle && <p className="mt-0.5 text-[0.82rem] text-muted">{subtitle}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      <div className={clsx(padded && 'p-5', bodyClassName)}>{children}</div>
    </Tag>
  )
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

const BUTTON_VARIANTS = {
  primary:
    'bg-marking text-night hover:bg-white shadow-[0_1px_0_rgba(255,255,255,0.4)_inset] disabled:bg-marking/50',
  secondary: 'bg-slate-800/80 text-ink border border-line-strong hover:bg-slate-700/80 hover:border-slate-500/50',
  ghost: 'text-muted hover:text-ink hover:bg-slate-800/70',
  danger: 'text-red-300 border border-red-500/30 bg-red-500/10 hover:bg-red-500/20 hover:text-red-200',
  go: 'bg-go/90 text-night hover:bg-go font-semibold',
}
const BUTTON_SIZES = {
  sm: 'h-8 px-2.5 text-[0.82rem] gap-1.5 rounded-md',
  md: 'h-9.5 px-3.5 text-[0.9rem] gap-2 rounded-lg',
  lg: 'h-11 px-5 text-[0.95rem] gap-2 rounded-lg',
  icon: 'h-8 w-8 justify-center rounded-md',
}

export function Button({
  variant = 'secondary',
  size = 'md',
  icon: Icon,
  iconRight: IconRight,
  loading = false,
  to,
  href,
  download,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}) {
  const cls = clsx(
    'inline-flex shrink-0 select-none items-center font-medium whitespace-nowrap transition-colors duration-100',
    'disabled:cursor-not-allowed disabled:opacity-55',
    BUTTON_VARIANTS[variant],
    BUTTON_SIZES[size],
    className,
  )
  const iconSize = size === 'sm' || size === 'icon' ? 15 : 17
  const content = (
    <>
      {loading ? (
        <LoaderCircle size={iconSize} className="animate-spin" aria-hidden />
      ) : (
        Icon && <Icon size={iconSize} aria-hidden strokeWidth={2} />
      )}
      {children}
      {IconRight && <IconRight size={iconSize} aria-hidden />}
    </>
  )
  if (to && !disabled) {
    return (
      <Link to={to} className={cls} {...rest}>
        {content}
      </Link>
    )
  }
  if (href && !disabled) {
    return (
      <a href={href} className={cls} download={download} {...rest}>
        {content}
      </a>
    )
  }
  return (
    <button type={type} className={cls} disabled={disabled || loading} {...rest}>
      {content}
    </button>
  )
}

// ---------------------------------------------------------------------------
// Badges
// ---------------------------------------------------------------------------

export function Badge({ color, children, className, title, solid = false }) {
  const c = color || '#8a96aa'
  return (
    <span
      title={title}
      className={clsx(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-[0.75rem] font-medium leading-5',
        className,
      )}
      style={
        solid
          ? { backgroundColor: c, color: '#0a0f1a' }
          : { backgroundColor: `${c}1f`, color: c, boxShadow: `inset 0 0 0 1px ${c}40` }
      }
    >
      {children}
    </span>
  )
}

export function Dot({ color, className, pulse = false, size = 8 }) {
  return (
    <span
      aria-hidden
      className={clsx('inline-block shrink-0 rounded-full', pulse && 'animate-lamp', className)}
      style={{ width: size, height: size, backgroundColor: color, boxShadow: `0 0 8px ${color}99` }}
    />
  )
}

export function DensityBadge({ level, className }) {
  if (!level) return <span className="text-faint">—</span>
  const l = String(level).toLowerCase()
  return (
    <Badge color={DENSITY_COLORS[l] || '#8a96aa'} className={className}>
      {humanize(l)}
    </Badge>
  )
}

export function CongestionBadge({ status }) {
  if (!status) return <span className="text-faint">—</span>
  return <Badge color={CONGESTION_COLORS[status] || '#8a96aa'}>{CONGESTION_LABELS[status] || humanize(status)}</Badge>
}

export function SeverityBadge({ severity }) {
  const s = String(severity || 'info').toLowerCase()
  return <Badge color={SEVERITY_COLORS[s] || '#8a96aa'}>{humanize(s)}</Badge>
}

const STATUS_COLORS = {
  completed: '#22c55e',
  processing: '#38bdf8',
  queued: '#8a96aa',
  failed: '#ef4444',
  valid: '#22c55e',
  valid_with_warnings: '#eab308',
  invalid: '#ef4444',
}
const STATUS_LABELS = { valid_with_warnings: 'Valid, with warnings' }

export function StatusBadge({ status, progress }) {
  if (!status) return <span className="text-faint">—</span>
  const s = String(status).toLowerCase()
  const label = STATUS_LABELS[s] || humanize(s)
  return (
    <Badge color={STATUS_COLORS[s]}>
      {s === 'processing' && <LoaderCircle size={11} className="animate-spin" aria-hidden />}
      {label}
      {s === 'processing' && Number.isFinite(Number(progress)) ? ` ${Math.round(Number(progress))}%` : ''}
    </Badge>
  )
}

// ---------------------------------------------------------------------------
// KPI tile
// ---------------------------------------------------------------------------

export function Kpi({ label, value, unit, hint, icon: Icon, color, className, children }) {
  return (
    <div className={clsx('panel relative overflow-hidden px-4 py-3.5', className)}>
      {color && <span aria-hidden className="absolute inset-y-3 left-0 w-[3px] rounded-r" style={{ backgroundColor: color }} />}
      <div className="flex items-center justify-between gap-2 text-[0.82rem] text-muted">
        <span className="truncate">{label}</span>
        {Icon && <Icon size={16} className="shrink-0 text-faint" aria-hidden />}
      </div>
      <div className="mt-1 flex items-baseline gap-1.5">
        <span className="font-display text-[1.85rem] font-semibold leading-none tnum text-ink">{value ?? '—'}</span>
        {unit && <span className="text-[0.85rem] text-muted">{unit}</span>}
      </div>
      {hint && <div className="mt-1.5 truncate text-[0.78rem] text-faint">{hint}</div>}
      {children}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Feedback states
// ---------------------------------------------------------------------------

export function Spinner({ size = 18, className }) {
  return <LoaderCircle size={size} className={clsx('animate-spin text-muted', className)} aria-hidden />
}

export function Loading({ label = 'Loading…', className }) {
  return (
    <div className={clsx('flex items-center gap-2.5 py-8 text-[0.9rem] text-muted', className)} role="status">
      <Spinner />
      {label}
    </div>
  )
}

export function ErrorNotice({ error, onRetry, title, className, compact = false }) {
  if (!error) return null
  const message = typeof error === 'string' ? error : error.message || 'Something went wrong.'
  return (
    <div
      role="alert"
      className={clsx(
        'flex items-start gap-3 rounded-lg border border-red-500/30 bg-red-500/[0.07] text-[0.88rem] text-red-200',
        compact ? 'px-3 py-2' : 'px-4 py-3',
        className,
      )}
    >
      <AlertTriangle size={17} className="mt-0.5 shrink-0 text-red-400" aria-hidden />
      <div className="min-w-0 flex-1">
        {title && <div className="font-semibold text-red-100">{title}</div>}
        <div className="break-words">{message}</div>
      </div>
      {onRetry && (
        <Button size="sm" variant="ghost" icon={RefreshCw} onClick={() => onRetry()} className="-my-1 text-red-200">
          Retry
        </Button>
      )}
    </div>
  )
}

export function EmptyState({ icon: Icon = Inbox, title, children, action, className }) {
  return (
    <div className={clsx('flex flex-col items-center justify-center px-6 py-10 text-center', className)}>
      <div className="mb-3 grid h-11 w-11 place-items-center rounded-full border border-line bg-slate-800/50">
        <Icon size={20} className="text-muted" aria-hidden />
      </div>
      {title && <div className="font-display text-[1.02rem] font-semibold text-ink">{title}</div>}
      {children && <div className="mt-1 max-w-md text-[0.88rem] text-muted">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  )
}

/** Renders loading / error / empty, else children. */
export function AsyncBlock({ loading, error, onRetry, empty, emptyTitle, emptyText, emptyIcon, emptyAction, children, loadingLabel }) {
  if (loading) return <Loading label={loadingLabel} />
  if (error) return <ErrorNotice error={error} onRetry={onRetry} />
  if (empty)
    return (
      <EmptyState icon={emptyIcon} title={emptyTitle} action={emptyAction}>
        {emptyText}
      </EmptyState>
    )
  return children
}

export function ProgressBar({ value = 0, color = '#38bdf8', className, label, striped = false }) {
  const v = Math.max(0, Math.min(100, Number(value) || 0))
  return (
    <div className={className}>
      <div
        className="relative h-2 overflow-hidden rounded-full bg-slate-800"
        role="progressbar"
        aria-valuenow={Math.round(v)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={label}
      >
        <div
          className="h-full rounded-full transition-[width] duration-500 ease-out"
          style={{
            width: `${v}%`,
            backgroundColor: color,
            backgroundImage: striped
              ? 'repeating-linear-gradient(-45deg, rgba(255,255,255,0.16) 0 8px, transparent 8px 16px)'
              : undefined,
          }}
        />
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Form controls
// ---------------------------------------------------------------------------

export function Field({ label, hint, htmlFor, children, className, error }) {
  return (
    <div className={clsx('min-w-0', className)}>
      {label && (
        <label htmlFor={htmlFor} className="mb-1.5 block text-[0.83rem] font-medium text-slate-300">
          {label}
        </label>
      )}
      {children}
      {error ? (
        <p className="mt-1 text-[0.78rem] text-red-300">{error}</p>
      ) : (
        hint && <p className="mt-1 text-[0.78rem] leading-snug text-faint">{hint}</p>
      )}
    </div>
  )
}

export function Input({ className, ...props }) {
  return <input className={clsx('field', className)} {...props} />
}

export function Select({ className, children, ...props }) {
  return (
    <select className={clsx('field cursor-pointer pr-8', className)} {...props}>
      {children}
    </select>
  )
}

/** Segmented control: options [{value,label,icon}] */
export function Segmented({ options, value, onChange, className, size = 'md', ariaLabel }) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={clsx('inline-flex rounded-lg border border-line-strong bg-slate-950/50 p-0.5', className)}
    >
      {options.map((o) => {
        const active = o.value === value
        const Icon = o.icon
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(o.value)}
            className={clsx(
              'inline-flex items-center gap-1.5 rounded-md font-medium transition-colors',
              size === 'sm' ? 'px-2.5 py-1 text-[0.8rem]' : 'px-3 py-1.5 text-[0.86rem]',
              active ? 'bg-slate-700/80 text-ink shadow-sm' : 'text-muted hover:text-ink',
            )}
          >
            {Icon && <Icon size={14} aria-hidden />}
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

/** Small key/value list. items: [[label, value], ...] */
export function KeyValues({ items, className, cols = 2 }) {
  const rows = items.filter(Boolean)
  return (
    <dl
      className={clsx('grid gap-x-6 gap-y-2.5 text-[0.88rem]', className)}
      style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
    >
      {rows.map(([k, v]) => (
        <div key={k} className="min-w-0">
          <dt className="text-[0.78rem] text-faint">{k}</dt>
          <dd className="truncate text-ink tnum" title={typeof v === 'string' ? v : undefined}>
            {v ?? '—'}
          </dd>
        </div>
      ))}
    </dl>
  )
}

/** Table wrapper with sticky header + scroll. */
export function DataTable({ children, className, maxHeight }) {
  return (
    <div className={clsx('overflow-auto rounded-lg border border-line', className)} style={{ maxHeight }}>
      <table className="w-full border-collapse text-left text-[0.85rem]">{children}</table>
    </div>
  )
}

export function Th({ children, className, align = 'left' }) {
  return (
    <th
      className={clsx(
        'sticky top-0 z-[1] whitespace-nowrap border-b border-line bg-[#111a2b] px-3 py-2 text-[0.78rem] font-semibold text-muted',
        align === 'right' && 'text-right',
        align === 'center' && 'text-center',
        className,
      )}
    >
      {children}
    </th>
  )
}

export function Td({ children, className, align = 'left', ...rest }) {
  return (
    <td
      className={clsx(
        'border-b border-line/70 px-3 py-2 align-middle text-slate-200',
        align === 'right' && 'text-right tnum',
        align === 'center' && 'text-center',
        className,
      )}
      {...rest}
    >
      {children}
    </td>
  )
}
