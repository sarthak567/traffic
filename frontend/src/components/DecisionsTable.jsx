import { useEffect, useRef } from 'react'
import clsx from 'clsx'
import { DIRECTIONS, DIRECTION_COLORS, DIRECTION_SHORT, directionColor, directionLabel } from '../lib/theme'
import { fmtTime, fmtAuto, humanize } from '../lib/format'
import { Badge, DataTable, Th, Td } from './ui'

const TYPE_COLORS = {
  initial: '#8ea2ff',
  switch: '#38bdf8',
  extend: '#22c55e',
  hold: '#94a3b8',
  gap_out: '#eab308',
  early_termination: '#fb923c',
  starvation: '#ef4444',
  fixed_cycle: '#94a3b8',
}

export function DecisionTypeBadge({ type }) {
  return <Badge color={TYPE_COLORS[type] || '#8a96aa'}>{humanize(type || 'decision')}</Badge>
}

export function DirectionChip({ dir }) {
  if (!dir) return <span className="text-faint">—</span>
  return (
    <span className="inline-flex items-center gap-1.5 font-medium" style={{ color: directionColor(dir) }}>
      <span className="h-2 w-2 rounded-full" style={{ backgroundColor: directionColor(dir) }} />
      {directionLabel(dir)}
    </span>
  )
}

/** Decision log. selected: index into decisions; onSelect(index). */
export default function DecisionsTable({ decisions = [], selected, onSelect, maxHeight = 460 }) {
  const rowRefs = useRef({})
  useEffect(() => {
    // Keep the selected row visible by scrolling the table's own container only (never the page).
    if (selected === undefined || selected === null) return
    const row = rowRefs.current[selected]
    const box = row?.closest('.overflow-auto')
    if (!row || !box) return
    const head = box.querySelector('thead')?.offsetHeight || 0
    const top = row.offsetTop
    if (top - head < box.scrollTop) box.scrollTop = top - head
    else if (top + row.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = top + row.offsetHeight - box.clientHeight
  }, [selected])

  if (!decisions.length) {
    return <div className="py-6 text-center text-[0.88rem] text-muted">No decisions in this run.</div>
  }
  return (
    <DataTable maxHeight={maxHeight}>
      <thead>
        <tr>
          <Th align="right">#</Th>
          <Th>Time</Th>
          <Th>Type</Th>
          <Th>Green to</Th>
          <Th align="right">Green</Th>
          <Th>Priorities</Th>
          <Th className="min-w-[320px]">Reason</Th>
        </tr>
      </thead>
      <tbody>
        {decisions.map((d, i) => {
          const active = i === selected
          return (
            <tr
              key={d.seq ?? i}
              ref={(el) => {
                rowRefs.current[i] = el
              }}
              onClick={onSelect ? () => onSelect(i) : undefined}
              onKeyDown={
                onSelect
                  ? (e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onSelect(i)
                      }
                    }
                  : undefined
              }
              tabIndex={onSelect ? 0 : undefined}
              aria-selected={onSelect ? active : undefined}
              className={clsx(
                'transition-colors duration-100',
                onSelect && 'cursor-pointer focus-visible:bg-slate-700/50',
                active ? 'bg-slate-700/40' : 'hover:bg-slate-800/40',
              )}
            >
              <Td align="right" className="text-faint">{d.seq ?? i + 1}</Td>
              <Td className="whitespace-nowrap tnum">
                {fmtTime(d.timestamp)}
                {d.sim_offset !== undefined && <span className="ml-1.5 text-[0.74rem] text-faint">+{fmtAuto(d.sim_offset)} s</span>}
              </Td>
              <Td>
                <DecisionTypeBadge type={d.decision_type} />
              </Td>
              <Td className="whitespace-nowrap">
                <DirectionChip dir={d.selected_direction} />
              </Td>
              <Td align="right" className="whitespace-nowrap">
                {d.green_duration !== undefined && d.green_duration !== null ? `${fmtAuto(d.green_duration)} s` : '—'}
              </Td>
              <Td className="whitespace-nowrap">
                <span className="inline-flex gap-2.5 tnum">
                  {DIRECTIONS.map((dir) => (
                    <span key={dir} className="text-[0.8rem]" title={`${dir} priority`}>
                      <span style={{ color: DIRECTION_COLORS[dir] }}>{DIRECTION_SHORT[dir]}</span>{' '}
                      <span className="text-slate-300">{d.priorities?.[dir] !== undefined ? fmtAuto(d.priorities[dir]) : '—'}</span>
                    </span>
                  ))}
                </span>
              </Td>
              <Td className={clsx('text-[0.82rem] leading-snug text-slate-300', !active && 'line-clamp-2')}>{d.reason || d.decision_reason || '—'}</Td>
            </tr>
          )
        })}
      </tbody>
    </DataTable>
  )
}
