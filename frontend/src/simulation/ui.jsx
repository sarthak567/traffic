// Small presentational helpers for the simulation page (self-contained).
import clsx from 'clsx';
import { CircleCheck, CircleX, LoaderCircle, RefreshCw } from 'lucide-react';
import { DIRECTION_COLORS, DIRECTION_LABELS, DENSITY_COLORS, SIGNAL_COLORS } from './colors.js';

export function Panel({ title, icon: Icon, right, className, children, bodyClassName }) {
  return (
    <section className={clsx('rounded-xl border border-slate-700/50 bg-slate-900/70 shadow-sm backdrop-blur-sm', className)}>
      {title ? (
        <header className="flex items-center gap-2 border-b border-slate-700/40 px-3.5 py-2.5">
          {Icon ? <Icon size={14} className="text-slate-400" /> : null}
          <h3 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-slate-400">{title}</h3>
          <div className="ml-auto">{right}</div>
        </header>
      ) : null}
      <div className={clsx('px-3.5 py-3', bodyClassName)}>{children}</div>
    </section>
  );
}

export function DirName({ dir, short = false, className }) {
  return (
    <span className={clsx('inline-flex items-center gap-1.5 font-medium', className)}>
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: DIRECTION_COLORS[dir] || '#94a3b8' }} />
      <span style={{ color: DIRECTION_COLORS[dir] || undefined }}>{short ? (DIRECTION_LABELS[dir] || dir || '?')[0] : DIRECTION_LABELS[dir] || dir}</span>
    </span>
  );
}

/** Direction or two-phase group name, e.g. "north_south" -> "North + South". */
export function phaseLabel(phase) {
  if (!phase) return '—';
  return String(phase)
    .split(/[_\s,+/]+/)
    .map((d) => DIRECTION_LABELS[d] || d)
    .join(' + ');
}

export function SignalPill({ state, className }) {
  const s = state || 'red';
  return (
    <span
      className={clsx('inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide', className)}
      style={{ color: SIGNAL_COLORS[s] || '#94a3b8', background: `${SIGNAL_COLORS[s] || '#94a3b8'}1f`, border: `1px solid ${SIGNAL_COLORS[s] || '#94a3b8'}55` }}
    >
      <span className="h-1.5 w-1.5 rounded-full" style={{ background: SIGNAL_COLORS[s] || '#94a3b8', boxShadow: `0 0 6px ${SIGNAL_COLORS[s] || '#94a3b8'}` }} />
      {s}
    </span>
  );
}

export function PhaseStatePill({ state }) {
  if (!state) return <span className="text-slate-500">—</span>;
  const key = SIGNAL_COLORS[state] ? state : 'red';
  const label = state === 'all_red' ? 'all-red' : String(state);
  return (
    <span
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide"
      style={{ color: SIGNAL_COLORS[key], background: `${SIGNAL_COLORS[key]}1f`, border: `1px solid ${SIGNAL_COLORS[key]}55` }}
    >
      {label}
    </span>
  );
}

export function DensityBadge({ level }) {
  const c = DENSITY_COLORS[level] || '#94a3b8';
  return (
    <span className="rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase" style={{ color: c, background: `${c}1c` }}>
      {level || '—'}
    </span>
  );
}

export function StatusIcon({ status, size = 15 }) {
  if (status === 'ok') return <CircleCheck size={size} className="text-emerald-400" aria-label="match" />;
  if (status === 'adjusting') return <RefreshCw size={size - 1} className="text-amber-400" aria-label="adjusting" />;
  if (status === 'mismatch') return <CircleX size={size} className="text-red-400" aria-label="mismatch" />;
  return <span className="text-slate-500">–</span>;
}

export function Spinner({ label }) {
  return (
    <div className="flex items-center gap-2 text-sm text-slate-400">
      <LoaderCircle size={16} className="animate-spin" />
      {label}
    </div>
  );
}

export function Button({ children, onClick, disabled, variant = 'default', className, title, type = 'button', active, ...rest }) {
  return (
    <button
      type={type}
      title={title}
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active === undefined ? undefined : !!active}
      {...rest}
      className={clsx(
        'inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40',
        variant === 'primary' && 'bg-sky-500/90 text-slate-950 hover:bg-sky-400',
        variant === 'default' && 'border border-slate-700/70 bg-slate-800/60 text-slate-200 hover:border-slate-500/70 hover:bg-slate-700/60',
        variant === 'ghost' && 'text-slate-300 hover:bg-slate-800/70 hover:text-white',
        active && '!border-sky-400/70 !bg-sky-500/15 !text-sky-200',
        className,
      )}
    >
      {children}
    </button>
  );
}
