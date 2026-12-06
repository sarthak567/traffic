import { Check, TrendingDown, TrendingUp, X, Minus } from 'lucide-react'
import clsx from 'clsx'
import { fmtAuto, fmtDuration, fmtSignedPct, humanize } from '../lib/format'
import { improvementPct } from '../lib/data'

const ROWS = [
  { key: 'avg_wait_s', imp: 'avg_wait_pct', label: 'Average wait', unit: 's' },
  { key: 'max_wait_s', imp: 'max_wait_pct', label: 'Maximum wait', unit: 's' },
  { key: 'total_delay_veh_s', imp: 'total_delay_pct', label: 'Total delay', unit: 'veh·s' },
]

/** Adaptive vs fixed-time comparison. Lower is better for all three metrics. */
export function MetricsComparison({ metrics = {}, baseline, improvement }) {
  return (
    <div className="space-y-4">
      {ROWS.map((r) => {
        const a = Number(metrics?.[r.key])
        const f = baseline ? Number(baseline?.[r.key]) : NaN
        const pct = improvement?.[r.imp] ?? (baseline ? improvementPct(a, f) : null)
        const max = Math.max(Number.isFinite(a) ? a : 0, Number.isFinite(f) ? f : 0, 1e-9)
        const better = pct !== null && pct !== undefined && Number(pct) > 0.05
        const worse = pct !== null && pct !== undefined && Number(pct) < -0.05
        const TrendIcon = better ? TrendingDown : worse ? TrendingUp : Minus
        return (
          <div key={r.key}>
            <div className="mb-1.5 flex items-baseline justify-between gap-3">
              <span className="text-[0.88rem] font-medium text-slate-200">{r.label}</span>
              {baseline && (
                <span
                  className={clsx(
                    'inline-flex items-center gap-1 text-[0.85rem] font-semibold tnum',
                    better ? 'text-green-400' : worse ? 'text-red-400' : 'text-muted',
                  )}
                  title="Positive = adaptive control is better than fixed-time"
                >
                  <TrendIcon size={14} aria-hidden />
                  {fmtSignedPct(pct)}
                </span>
              )}
            </div>
            <div className="space-y-1">
              <Bar label="Adaptive" value={a} max={max} unit={r.unit} color="#22c55e" />
              {baseline && <Bar label="Fixed-time" value={f} max={max} unit={r.unit} color="#64748b" />}
            </div>
          </div>
        )
      })}
      {!baseline && <p className="text-[0.8rem] text-faint">No fixed-time baseline was computed for this run.</p>}
    </div>
  )
}

function Bar({ label, value, max, unit, color }) {
  const ok = Number.isFinite(value)
  return (
    <div className="flex items-center gap-3 text-[0.8rem]">
      <span className="w-[68px] shrink-0 text-muted">{label}</span>
      <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-slate-800/80">
        <div className="h-full rounded-full" style={{ width: ok ? `${(value / max) * 100}%` : 0, backgroundColor: color }} />
      </div>
      <span className="w-[92px] shrink-0 text-right text-slate-200 tnum">
        {ok ? fmtAuto(value) : '—'} <span className="text-faint">{unit}</span>
      </span>
    </div>
  )
}

/** Secondary run stats. */
export function RunStats({ metrics = {}, baseline }) {
  const items = [
    ['Vehicles served', metrics.vehicles_served, baseline?.vehicles_served],
    ['Decisions', metrics.num_decisions, baseline?.num_decisions],
    ['Phase switches', metrics.num_switches, baseline?.num_switches],
    ['Cycles', metrics.cycles, baseline?.cycles],
  ].filter(([, v]) => v !== undefined && v !== null)
  if (!items.length) return null
  return (
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      {items.map(([k, v, b]) => (
        <div key={k} className="rounded-lg border border-line bg-slate-950/30 px-3 py-2">
          <dt className="text-[0.75rem] text-faint">{k}</dt>
          <dd className="font-display text-[1.25rem] font-semibold text-ink tnum">{fmtAuto(v)}</dd>
          {b !== undefined && b !== null && <dd className="text-[0.72rem] text-faint tnum">fixed {fmtAuto(b)}</dd>}
        </div>
      ))}
    </dl>
  )
}

const SAFETY_LABELS = {
  conflicting_green_ticks: 'No conflicting greens',
  missing_yellow: 'Yellow before every red',
  missing_all_red: 'All-red clearance after yellow',
  min_green_violations: 'Green never shorter than minimum',
  max_green_violations: 'Green never longer than maximum (except hold)',
}

/** Safety invariants: every counter must be 0. */
export function SafetyChecks({ metrics = {} }) {
  const safety = metrics?.safety || {}
  const entries = Object.entries(safety).filter(([, v]) => typeof v === 'number' || typeof v === 'boolean')
  const starvation = metrics?.starvation
  const unserved = Array.isArray(starvation?.unserved_with_demand) ? starvation.unserved_with_demand : null
  if (!entries.length && !starvation) {
    return <div className="py-4 text-[0.88rem] text-muted">No safety report in this run.</div>
  }
  const allPass = entries.every(([, v]) => Number(v) === 0 || v === false) && (!unserved || unserved.length === 0)
  return (
    <div>
      <div
        className={clsx(
          'mb-3 flex items-center gap-2 rounded-lg px-3 py-2 text-[0.86rem] font-medium',
          allPass ? 'bg-go/10 text-green-300' : 'bg-stop/10 text-red-300',
        )}
      >
        {allPass ? <Check size={16} aria-hidden /> : <X size={16} aria-hidden />}
        {allPass ? 'All safety checks passed' : 'Some safety checks failed'}
      </div>
      <ul className="space-y-1.5">
        {entries.map(([k, v]) => {
          const pass = Number(v) === 0 || v === false
          return (
            <li key={k} className="flex items-center justify-between gap-3 text-[0.86rem]">
              <span className="flex items-center gap-2 text-slate-300">
                <span
                  className={clsx(
                    'grid h-5 w-5 shrink-0 place-items-center rounded-full',
                    pass ? 'bg-go/15 text-green-400' : 'bg-stop/15 text-red-400',
                  )}
                >
                  {pass ? <Check size={12} strokeWidth={3} aria-label="pass" /> : <X size={12} strokeWidth={3} aria-label="fail" />}
                </span>
                {SAFETY_LABELS[k] || humanize(k)}
              </span>
              <span className={clsx('tnum', pass ? 'text-faint' : 'font-semibold text-red-300')}>{fmtAuto(Number(v))}</span>
            </li>
          )
        })}
        {starvation && (
          <li className="flex items-center justify-between gap-3 text-[0.86rem]">
            <span className="flex items-center gap-2 text-slate-300">
              <span
                className={clsx(
                  'grid h-5 w-5 shrink-0 place-items-center rounded-full',
                  !unserved || unserved.length === 0 ? 'bg-go/15 text-green-400' : 'bg-stop/15 text-red-400',
                )}
              >
                {!unserved || unserved.length === 0 ? <Check size={12} strokeWidth={3} /> : <X size={12} strokeWidth={3} />}
              </span>
              No approach starved
              {starvation.threshold_s !== undefined && (
                <span className="text-faint">
                  (max wait {fmtDuration(starvation.max_wait_s)} of {fmtDuration(starvation.threshold_s)} limit)
                </span>
              )}
            </span>
            <span className="text-faint">{unserved && unserved.length ? unserved.join(', ') : '0'}</span>
          </li>
        )}
      </ul>
    </div>
  )
}
