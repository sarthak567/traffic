import { useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { DIRECTIONS, DIRECTION_COLORS, DIRECTION_LABELS, DENSITY_COLORS, CLASS_COLORS } from '../lib/theme'
import { fmtTime, fmtAuto, fmtPct, fmtDate } from '../lib/format'
import { Button, CongestionBadge, DataTable, Th, Td } from './ui'

function DensityPip({ level }) {
  if (!level) return <span className="text-faint">—</span>
  return (
    <span
      className="inline-block h-2.5 w-2.5 rounded-sm align-middle"
      style={{ backgroundColor: DENSITY_COLORS[level] || '#64748b' }}
      title={level}
    />
  )
}

/**
 * Records table for normalized records (lib/data normalizeRecords).
 * Columns adapt: occupancy / classes / crossings only when present.
 */
export default function MeasurementsTable({ records = [], pageSize = 50, maxHeight = 480, directions = DIRECTIONS }) {
  const [page, setPage] = useState(0)
  const pages = Math.max(1, Math.ceil(records.length / pageSize))
  const p = Math.min(page, pages - 1)
  const slice = records.slice(p * pageSize, p * pageSize + pageSize)
  const hasOcc = records.some((r) => r.overallOccupancy !== null || directions.some((d) => r.occupancy[d] !== null))
  const hasClasses = records.some((r) => r.classCounts)
  const hasCross = records.some((r) => r.lineCrossings !== null)
  const hasCongestion = records.some((r) => r.congestion)
  const firstDate = records[0]?.timestamp ? fmtDate(records[0].timestamp) : null

  if (!records.length) return <div className="py-6 text-center text-[0.88rem] text-muted">No records.</div>

  return (
    <div>
      <DataTable maxHeight={maxHeight}>
        <thead>
          <tr>
            <Th>Time{firstDate ? <span className="ml-1 font-normal text-faint">({firstDate})</span> : null}</Th>
            {directions.map((d) => (
              <Th key={d} align="right">
                <span style={{ color: DIRECTION_COLORS[d] }}>{DIRECTION_LABELS[d]}</span>
              </Th>
            ))}
            <Th align="right">Total (veh)</Th>
            <Th>Density N S E W</Th>
            {hasOcc && <Th align="right">Occupancy</Th>}
            {hasCongestion && <Th>Status</Th>}
            {hasCross && <Th align="right">Crossings</Th>}
            {hasClasses && <Th>Classes</Th>}
          </tr>
        </thead>
        <tbody>
          {slice.map((r) => (
            <tr key={`${r.id}-${r.index}`} className="hover:bg-slate-800/30">
              <Td className="whitespace-nowrap tnum">
                {fmtTime(r.timestamp)}
                {r.offset !== null && <span className="ml-1.5 text-[0.74rem] text-faint">+{fmtAuto(r.offset)} s</span>}
              </Td>
              {directions.map((d) => (
                <Td key={d} align="right">
                  {fmtAuto(r.counts[d])}
                </Td>
              ))}
              <Td align="right" className="font-semibold text-ink">
                {fmtAuto(r.total)}
              </Td>
              <Td>
                <span className="inline-flex gap-1.5">
                  {DIRECTIONS.map((d) => (
                    <DensityPip key={d} level={r.densities[d]} />
                  ))}
                </span>
              </Td>
              {hasOcc && <Td align="right">{fmtPct(r.overallOccupancy)}</Td>}
              {hasCongestion && (
                <Td>
                  <CongestionBadge status={r.congestion} />
                </Td>
              )}
              {hasCross && <Td align="right">{fmtAuto(r.lineCrossings)}</Td>}
              {hasClasses && (
                <Td className="whitespace-nowrap text-[0.8rem]">
                  {r.classCounts
                    ? Object.entries(r.classCounts)
                        .filter(([, v]) => Number(v) > 0)
                        .map(([k, v]) => (
                          <span key={k} className="mr-2">
                            <span style={{ color: CLASS_COLORS[k] || '#94a3b8' }}>{k}</span> {fmtAuto(v)}
                          </span>
                        ))
                    : '—'}
                </Td>
              )}
            </tr>
          ))}
        </tbody>
      </DataTable>
      {pages > 1 && (
        <div className="mt-3 flex items-center justify-between text-[0.82rem] text-muted">
          <span className="tnum">
            Rows {p * pageSize + 1}–{Math.min(records.length, (p + 1) * pageSize)} of {records.length}
          </span>
          <div className="flex items-center gap-1">
            <Button size="icon" variant="ghost" icon={ChevronLeft} disabled={p === 0} onClick={() => setPage(p - 1)} aria-label="Previous page" />
            <span className="px-2 tnum">
              {p + 1} / {pages}
            </span>
            <Button size="icon" variant="ghost" icon={ChevronRight} disabled={p >= pages - 1} onClick={() => setPage(p + 1)} aria-label="Next page" />
          </div>
        </div>
      )}
    </div>
  )
}
