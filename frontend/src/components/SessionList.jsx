import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Cctv, Trash2 } from 'lucide-react'
import { apiUrl } from '../lib/api'
import { DIRECTION_COLORS, directionLabel } from '../lib/theme'
import { fmtAuto, fmtRelative, fmtDuration } from '../lib/format'
import { sessionName } from '../lib/data'
import { StatusBadge, ProgressBar } from './ui'

function Thumb({ url }) {
  const [broken, setBroken] = useState(false)
  if (!url || broken) {
    return (
      <span className="grid h-11 w-[72px] shrink-0 place-items-center rounded-md border border-line bg-slate-950/50">
        <Cctv size={17} className="text-faint" aria-hidden />
      </span>
    )
  }
  return (
    <img
      src={apiUrl(url)}
      alt=""
      loading="lazy"
      onError={() => setBroken(true)}
      className="h-11 w-[72px] shrink-0 rounded-md border border-line object-cover"
    />
  )
}

/** List of video sessions linking to analytics. onDelete(session) optional. */
export default function SessionList({ sessions = [], onDelete, onSelect, compact = false }) {
  return (
    <ul className="divide-y divide-line">
      {sessions.map((s) => {
        const summary = s.summary || {}
        const vehicles = summary.total_unique_vehicles ?? s.total_unique_vehicles
        const active = s.status === 'processing' || s.status === 'queued'
        const content = (
          <>
            <Thumb url={s.thumbnail_url} />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-medium text-ink" title={sessionName(s)}>
                  {sessionName(s)}
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[0.78rem] text-muted">
                <span>
                  {s.mode === 'single_approach' ? (
                    <>
                      Single approach,{' '}
                      <span style={{ color: DIRECTION_COLORS[s.direction] }}>{directionLabel(s.direction)}</span>
                    </>
                  ) : (
                    'Intersection'
                  )}
                </span>
                {summary.duration_s !== undefined && <span>{fmtDuration(summary.duration_s)} video</span>}
                <span className="text-faint">{fmtRelative(s.created_at)}</span>
              </div>
              {active && <ProgressBar value={s.progress} className="mt-1.5 max-w-[240px]" striped />}
            </div>
            {!compact && vehicles !== undefined && vehicles !== null && (
              <div className="hidden shrink-0 text-right sm:block">
                <div className="font-display text-[1.15rem] font-semibold leading-none text-ink tnum">{fmtAuto(vehicles)}</div>
                <div className="text-[0.72rem] text-faint">vehicles</div>
              </div>
            )}
            <div className="w-[118px] shrink-0 text-right">
              <StatusBadge status={s.status} progress={s.progress} />
            </div>
          </>
        )
        return (
          <li key={s.session_id} className="group flex items-center gap-2">
            {onSelect ? (
              <button
                type="button"
                onClick={() => onSelect(s)}
                className="focus-ring flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-2.5 text-left transition-colors duration-100 hover:bg-slate-800/40"
              >
                {content}
              </button>
            ) : (
              <Link
                to={`/sessions/${s.session_id}`}
                className="focus-ring flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-2.5 transition-colors duration-100 hover:bg-slate-800/40"
              >
                {content}
              </Link>
            )}
            {onDelete && (
              <button
                type="button"
                onClick={() => onDelete(s)}
                className="focus-ring rounded-md p-1.5 text-faint opacity-60 transition-[background-color,color,opacity] duration-100 hover:bg-red-500/10 hover:text-red-300 group-hover:opacity-100"
                aria-label={`Delete session ${sessionName(s)}`}
                title="Delete session"
              >
                <Trash2 size={15} />
              </button>
            )}
          </li>
        )
      })}
    </ul>
  )
}
