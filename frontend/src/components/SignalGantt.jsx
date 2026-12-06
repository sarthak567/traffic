import { useMemo, useState } from 'react'
import clsx from 'clsx'
import { DIRECTIONS, DIRECTION_COLORS, DIRECTION_LABELS, SIGNAL_COLORS } from '../lib/theme'
import { toDate, fmtTime, fmtDuration } from '../lib/format'
import { Segmented } from './ui'

/** Build per-direction segments from per-second timeline samples (fallback when history is absent). */
function segmentsFromTimeline(timeline) {
  const segs = []
  const open = {}
  timeline.forEach((s, i) => {
    const t = Number(s.t ?? i)
    for (const d of DIRECTIONS) {
      const state = s.signals?.[d] || 'red'
      const cur = open[d]
      if (!cur || cur.state !== state) {
        if (cur) segs.push({ ...cur, end: t })
        open[d] = { direction: d, state, start: t }
      }
    }
  })
  const lastT = Number(timeline[timeline.length - 1]?.t ?? timeline.length - 1) + 1
  for (const d of DIRECTIONS) if (open[d]) segs.push({ ...open[d], end: lastT })
  return segs
}

function niceStep(span, target = 8) {
  const raw = span / target
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600]
  return steps.find((s) => s >= raw) || 3600
}

/**
 * Gantt chart of signal states per direction.
 * history: [{direction, signal_state, start, end, duration}] (ISO times)
 * timeline: optional per-second samples, used when history is empty.
 * markerTime: optional ISO time to draw a cursor (step-through sync).
 */
export default function SignalGantt({ history = [], timeline = [], markerTime, onSeek }) {
  const [zoom, setZoom] = useState('fit')

  const model = useMemo(() => {
    if (history.length) {
      const segs = history
        .map((h) => {
          const s = toDate(h.start ?? h.start_timestamp)?.getTime()
          let e = toDate(h.end ?? h.end_timestamp)?.getTime()
          if ((e === undefined || Number.isNaN(e)) && s !== undefined) e = s + (Number(h.duration) || 0) * 1000
          return { direction: h.direction, state: h.signal_state || h.state, start: s, end: e, duration: h.duration }
        })
        .filter((x) => Number.isFinite(x.start) && Number.isFinite(x.end) && DIRECTIONS.includes(x.direction))
      if (!segs.length) return null
      const t0 = Math.min(...segs.map((x) => x.start))
      const t1 = Math.max(...segs.map((x) => x.end))
      return {
        kind: 'abs',
        t0,
        span: Math.max(1, (t1 - t0) / 1000),
        segs: segs.map((x) => ({ ...x, s: (x.start - t0) / 1000, e: (x.end - t0) / 1000 })),
      }
    }
    if (timeline.length) {
      const segs = segmentsFromTimeline(timeline)
      const t0ts = toDate(timeline[0]?.timestamp)?.getTime() ?? null
      const span = Math.max(1, Math.max(...segs.map((x) => x.end)))
      return {
        kind: 'rel',
        t0: t0ts,
        span,
        segs: segs.map((x) => ({ ...x, s: x.start, e: x.end, duration: x.end - x.start })),
      }
    }
    return null
  }, [history, timeline])

  if (!model) {
    return <div className="py-6 text-center text-[0.88rem] text-muted">No signal timeline recorded for this run.</div>
  }

  const { span, segs, t0 } = model
  const pxPerSec = zoom === 'fit' ? null : Number(zoom)
  const innerWidth = pxPerSec ? Math.max(span * pxPerSec, 600) : null
  const step = niceStep(span, pxPerSec ? Math.max(6, (span * pxPerSec) / 110) : 8)
  const ticks = []
  for (let t = 0; t <= span + 0.001; t += step) ticks.push(t)

  const tickLabel = (sec) => (t0 !== null && t0 !== undefined ? fmtTime(new Date(t0 + sec * 1000)) : `${Math.round(sec)} s`)
  const markerSec =
    markerTime && t0 !== null && t0 !== undefined ? ((toDate(markerTime)?.getTime() ?? NaN) - t0) / 1000 : null

  const handleClick = (e) => {
    if (!onSeek || t0 === null || t0 === undefined) return
    const rect = e.currentTarget.getBoundingClientRect()
    const frac = (e.clientX - rect.left) / rect.width
    onSeek(new Date(t0 + frac * span * 1000))
  }

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 text-[0.78rem] text-muted">
          {['green', 'yellow', 'red'].map((s) => (
            <span key={s} className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-4 rounded-sm" style={{ backgroundColor: SIGNAL_COLORS[s], opacity: s === 'red' ? 0.55 : 1 }} />
              {s === 'green' ? 'Green' : s === 'yellow' ? 'Yellow' : 'Red / all-red'}
            </span>
          ))}
          <span className="text-faint">Span {fmtDuration(span)}</span>
        </div>
        <Segmented
          size="sm"
          ariaLabel="Timeline zoom"
          value={zoom}
          onChange={setZoom}
          options={[
            { value: 'fit', label: 'Fit' },
            { value: '3', label: '3 px/s' },
            { value: '8', label: '8 px/s' },
          ]}
        />
      </div>

      <div className="flex">
        <div className="w-[72px] shrink-0 pt-0">
          {DIRECTIONS.map((d) => (
            <div key={d} className="flex h-8 items-center gap-1.5 text-[0.8rem] font-medium" style={{ color: DIRECTION_COLORS[d] }}>
              {DIRECTION_LABELS[d]}
            </div>
          ))}
          <div className="h-6" />
        </div>
        <div className="min-w-0 flex-1 overflow-x-auto pb-1">
          <div className="relative" style={{ width: innerWidth ? `${innerWidth}px` : '100%' }}>
            <div className={onSeek ? 'cursor-crosshair' : undefined} onClick={handleClick}>
              {DIRECTIONS.map((d) => (
                <div key={d} className="relative h-8 border-b border-line/60">
                  <div className="absolute inset-y-[7px] left-0 right-0 rounded-sm" style={{ backgroundColor: `${SIGNAL_COLORS.red}26` }} />
                  {segs
                    .filter((x) => x.direction === d && x.state !== 'red')
                    .map((x, i) => (
                      <div
                        key={i}
                        className="absolute inset-y-[7px] rounded-[3px]"
                        title={`${DIRECTION_LABELS[d]} ${x.state}: ${tickLabel(x.s)} – ${tickLabel(x.e)} (${fmtDuration(x.e - x.s)})`}
                        style={{
                          left: `${(x.s / span) * 100}%`,
                          width: `max(2px, ${((x.e - x.s) / span) * 100}%)`,
                          backgroundColor: SIGNAL_COLORS[x.state] || '#64748b',
                        }}
                      />
                    ))}
                </div>
              ))}
            </div>
            {markerSec !== null && Number.isFinite(markerSec) && markerSec >= 0 && markerSec <= span && (
              <div
                aria-hidden
                className="pointer-events-none absolute top-0 h-[128px] w-[2px] bg-marking shadow-[0_0_6px_rgba(232,238,247,0.8)]"
                style={{ left: `${(markerSec / span) * 100}%` }}
              />
            )}
            <div className="relative h-6">
              {ticks.map((t) => (
                <span
                  key={t}
                  className={clsx(
                    'absolute top-1 whitespace-nowrap text-[0.7rem] text-faint tnum',
                    t === 0 ? '' : t / span > 0.97 ? '-translate-x-full' : '-translate-x-1/2',
                  )}
                  style={{ left: `${(t / span) * 100}%` }}
                >
                  {tickLabel(t)}
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
