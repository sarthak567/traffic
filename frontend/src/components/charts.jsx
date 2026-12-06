import { ResponsiveContainer } from 'recharts'
import clsx from 'clsx'
import { UI } from '../lib/theme'
import { fmtAuto } from '../lib/format'

// Shared recharts styling for the dark UI.
export const axisProps = {
  stroke: UI.axis,
  tick: { fill: UI.muted, fontSize: 11.5 },
  tickMargin: 5,
  tickLine: { stroke: 'rgba(148,163,184,0.25)' },
  axisLine: { stroke: 'rgba(148,163,184,0.25)' },
}
export const gridProps = { stroke: UI.grid, strokeDasharray: '3 4', vertical: false }
export const cursorProps = { stroke: 'rgba(148,163,184,0.35)', strokeWidth: 1 }
export const barCursor = { fill: 'rgba(148,163,184,0.07)' }

/** Fixed-height responsive chart frame; `label` is read by screen readers. */
export function ChartFrame({ height = 260, children, className, label }) {
  return (
    <div
      className={clsx('w-full min-w-0', className)}
      style={{ height }}
      role={label ? 'img' : undefined}
      aria-label={label}
    >
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        {children}
      </ResponsiveContainer>
    </div>
  )
}

/** Dark tooltip. `formatter(value, name, entry)` and `labelFormatter(label, payload)` optional. */
export function ChartTooltip({ active, payload, label, formatter, labelFormatter, unit, nameFormatter }) {
  if (!active || !payload || payload.length === 0) return null
  const title = labelFormatter ? labelFormatter(label, payload) : label
  return (
    <div className="pointer-events-none min-w-[150px] max-w-[280px] rounded-lg border border-line-strong bg-[#0c1322]/95 px-3 py-2 text-[0.8rem] shadow-xl backdrop-blur">
      {title !== undefined && title !== null && title !== '' && (
        <div className="mb-1.5 font-medium text-slate-300 tnum">{title}</div>
      )}
      <div className="space-y-1">
        {payload
          .filter((p) => p.value !== null && p.value !== undefined)
          .map((p) => (
            <div key={`${p.dataKey}-${p.name}`} className="flex items-center justify-between gap-4">
              <span className="flex items-center gap-1.5 text-muted">
                <span
                  className="inline-block h-2 w-2 rounded-full"
                  style={{ backgroundColor: p.color || p.stroke || p.fill || p.payload?.fill }}
                />
                {nameFormatter ? nameFormatter(p.name, p) : p.name}
              </span>
              <span className="font-medium text-ink tnum">
                {formatter ? formatter(p.value, p.name, p) : `${fmtAuto(p.value)}${unit ? ` ${unit}` : ''}`}
              </span>
            </div>
          ))}
      </div>
    </div>
  )
}

/** Clickable legend chips that can toggle series. items: [{key,label,color}] */
export function LegendChips({ items, hidden = {}, onToggle, className }) {
  return (
    <div className={clsx('flex flex-wrap items-center gap-1.5', className)}>
      {items.map((it) => {
        const off = hidden[it.key]
        const Tag = onToggle ? 'button' : 'span'
        return (
          <Tag
            key={it.key}
            type={onToggle ? 'button' : undefined}
            onClick={onToggle ? () => onToggle(it.key) : undefined}
            aria-pressed={onToggle ? !off : undefined}
            className={clsx(
              'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[0.78rem] transition-[opacity,border-color,color] duration-100 focus-ring',
              off ? 'border-line text-faint opacity-60' : 'border-line-strong text-slate-200',
              onToggle && 'cursor-pointer hover:border-slate-500/60',
            )}
          >
            <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: off ? UI.faint : it.color }} />
            {it.label}
          </Tag>
        )
      })}
    </div>
  )
}
