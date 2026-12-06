import { useMemo, useState } from 'react'
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import {
  CLASS_COLORS,
  CLASS_LABELS,
  DENSITY_COLORS,
  DENSITY_SCORE,
  DIRECTION_COLORS,
  DIRECTION_LABELS,
  DIRECTIONS,
} from '../lib/theme'
import { fmtAuto, fmtTime, humanize } from '../lib/format'
import { countRows, downsample, occupancyRows } from '../lib/data'
import { ChartFrame, ChartTooltip, LegendChips, axisProps, barCursor, cursorProps, gridProps } from './charts'

const xTimeProps = { ...axisProps, dataKey: 'label', minTickGap: 28 }

/** Per-direction counts over time (one line per direction, optional total). */
export function DirectionCountsChart({ records, directions = DIRECTIONS, height = 280, showTotal = false }) {
  const [hidden, setHidden] = useState({})
  const rows = useMemo(() => downsample(countRows(records), 800), [records])
  const items = [
    ...directions.map((d) => ({ key: d, label: DIRECTION_LABELS[d], color: DIRECTION_COLORS[d] })),
    ...(showTotal ? [{ key: 'total', label: 'Total', color: '#e7ecf3' }] : []),
  ]
  return (
    <div>
      <LegendChips items={items} hidden={hidden} onToggle={(k) => setHidden((h) => ({ ...h, [k]: !h[k] }))} className="mb-3" />
      <ChartFrame height={height} label="Vehicle counts per approach over time">
        <LineChart data={rows} margin={{ top: 6, right: 14, bottom: 0, left: -10 }}>
          <CartesianGrid {...gridProps} />
          <XAxis {...xTimeProps} />
          <YAxis {...axisProps} allowDecimals={false} width={52} />
          <Tooltip content={<ChartTooltip unit="veh" />} cursor={cursorProps} />
          {items.map((it) => (
            <Line
              key={it.key}
              type="monotone"
              dataKey={it.key}
              name={it.label}
              stroke={it.color}
              strokeWidth={it.key === 'total' ? 1.5 : 2}
              strokeDasharray={it.key === 'total' ? '5 4' : undefined}
              dot={rows.length <= 40 ? { r: 2.5, strokeWidth: 0, fill: it.color } : false}
              activeDot={{ r: 4, strokeWidth: 0 }}
              hide={!!hidden[it.key]}
              isAnimationActive={false}
              connectNulls
            />
          ))}
        </LineChart>
      </ChartFrame>
    </div>
  )
}

/** Occupancy (% of zone area covered by vehicles) per direction over time. */
export function OccupancyChart({ records, directions = DIRECTIONS, height = 240 }) {
  const rows = useMemo(() => downsample(occupancyRows(records), 800), [records])
  const dirs = directions.filter((d) => rows.some((r) => r[d] !== null && r[d] !== undefined))
  if (!dirs.length) {
    return <div className="py-8 text-center text-[0.88rem] text-muted">No occupancy data in these records.</div>
  }
  return (
    <ChartFrame height={height} label="Occupancy per approach over time">
      <LineChart data={rows} margin={{ top: 6, right: 14, bottom: 0, left: -10 }}>
        <CartesianGrid {...gridProps} />
        <XAxis {...xTimeProps} />
        <YAxis {...axisProps} unit="%" domain={[0, 'auto']} width={48} />
        <Tooltip content={<ChartTooltip formatter={(v) => `${fmtAuto(v)}%`} />} cursor={cursorProps} />
        {dirs.map((d) => (
          <Line
            key={d}
            type="monotone"
            dataKey={d}
            name={DIRECTION_LABELS[d]}
            stroke={DIRECTION_COLORS[d]}
            strokeWidth={2}
            dot={false}
            isAnimationActive={false}
            connectNulls
          />
        ))}
      </LineChart>
    </ChartFrame>
  )
}

/** Density level heat strip: one row per direction, one cell per interval. */
export function DensityStrip({ records, directions = DIRECTIONS, maxCells = 160 }) {
  const cells = useMemo(() => {
    if (!records.length) return []
    const bucket = Math.max(1, Math.ceil(records.length / maxCells))
    const out = []
    for (let i = 0; i < records.length; i += bucket) {
      const group = records.slice(i, i + bucket)
      const lv = {}
      for (const d of directions) {
        let best = 'low'
        for (const r of group) if ((DENSITY_SCORE[r.densities[d]] ?? 0) > DENSITY_SCORE[best]) best = r.densities[d]
        lv[d] = best
      }
      out.push({ ts: group[0].timestamp, end: group[group.length - 1].timestamp, lv, counts: group[0].counts })
    }
    return out
  }, [records, directions, maxCells])

  if (!cells.length) return null
  return (
    <div>
      <div className="space-y-1.5">
        {directions.map((d) => (
          <div key={d} className="flex items-center gap-3">
            <span className="w-12 shrink-0 text-[0.78rem] font-medium" style={{ color: DIRECTION_COLORS[d] }}>
              {DIRECTION_LABELS[d]}
            </span>
            <div className="flex h-5 flex-1 gap-px overflow-hidden rounded">
              {cells.map((c, i) => (
                <span
                  key={i}
                  className="h-full min-w-[2px] flex-1"
                  style={{ backgroundColor: DENSITY_COLORS[c.lv[d]] || '#334155', opacity: c.lv[d] === 'low' ? 0.45 : 0.9 }}
                  title={`${fmtTime(c.ts)}${c.end !== c.ts ? `–${fmtTime(c.end)}` : ''}: ${DIRECTION_LABELS[d]} ${c.lv[d]}`}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="mt-1.5 flex justify-between pl-[60px] text-[0.7rem] text-faint tnum">
        <span>{fmtTime(cells[0].ts)}</span>
        {cells.length > 2 && <span>{fmtTime(cells[Math.floor(cells.length / 2)].ts)}</span>}
        <span>{fmtTime(cells[cells.length - 1].end)}</span>
      </div>
      <div className="mt-3 flex gap-3 text-[0.76rem] text-muted">
        {['low', 'medium', 'high'].map((l) => (
          <span key={l} className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: DENSITY_COLORS[l] }} />
            {humanize(l)}
          </span>
        ))}
      </div>
    </div>
  )
}

/** Vehicle class distribution (horizontal bars with share). byClass: {car: n, ...} */
export function ClassDistributionChart({ byClass = {}, height = 200 }) {
  const order = ['car', 'motorcycle', 'bus', 'truck']
  const keys = [...order.filter((k) => k in byClass), ...Object.keys(byClass).filter((k) => !order.includes(k))]
  const total = keys.reduce((a, k) => a + (Number(byClass[k]) || 0), 0)
  const rows = keys.map((k) => ({
    key: k,
    name: CLASS_LABELS[k] || humanize(k),
    value: Number(byClass[k]) || 0,
    share: total ? (Number(byClass[k]) || 0) / total : 0,
  }))
  if (!rows.length || total === 0) {
    return <div className="py-8 text-center text-[0.88rem] text-muted">No vehicles classified yet.</div>
  }
  return (
    <ChartFrame height={height} label="Vehicles by class">
      <BarChart data={rows} layout="vertical" margin={{ top: 4, right: 56, bottom: 0, left: 8 }}>
        <CartesianGrid {...gridProps} horizontal={false} vertical />
        <XAxis type="number" {...axisProps} allowDecimals={false} />
        <YAxis type="category" dataKey="name" {...axisProps} width={84} />
        <Tooltip
          cursor={barCursor}
          content={<ChartTooltip formatter={(v, n, p) => `${fmtAuto(v)} (${(p.payload.share * 100).toFixed(1)}%)`} />}
        />
        <Bar
          dataKey="value"
          name="Vehicles"
          radius={[0, 4, 4, 0]}
          isAnimationActive={false}
          label={{ position: 'right', fill: '#cbd5e1', fontSize: 11.5, formatter: (v) => fmtAuto(v) }}
        >
          {rows.map((r) => (
            <Cell key={r.key} fill={CLASS_COLORS[r.key] || '#94a3b8'} />
          ))}
        </Bar>
      </BarChart>
    </ChartFrame>
  )
}

/** Compact per-direction totals as horizontal meters. totals: {north: n, ...} */
export function DirectionTotals({ totals = {}, directions = DIRECTIONS }) {
  const max = Math.max(1, ...directions.map((d) => Number(totals[d]) || 0))
  return (
    <div className="space-y-2">
      {directions.map((d) => (
        <div key={d} className="flex items-center gap-3 text-[0.84rem]">
          <span className="w-12 shrink-0 font-medium" style={{ color: DIRECTION_COLORS[d] }}>
            {DIRECTION_LABELS[d]}
          </span>
          <div className="h-2 flex-1 overflow-hidden rounded-full bg-slate-800/80">
            <div className="h-full rounded-full" style={{ width: `${((Number(totals[d]) || 0) / max) * 100}%`, backgroundColor: DIRECTION_COLORS[d] }} />
          </div>
          <span className="w-12 shrink-0 text-right text-slate-200 tnum">{fmtAuto(Number(totals[d]) || 0)}</span>
        </div>
      ))}
    </div>
  )
}
