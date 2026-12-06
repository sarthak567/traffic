import { DIRECTIONS, DIRECTION_COLORS, DIRECTION_LABELS, DIRECTION_SHORT, SIGNAL_COLORS, DENSITY_COLORS } from '../lib/theme'
import { fmtAuto } from '../lib/format'

// Top-down four-way junction (right-hand traffic). Geometry is drawn once for the
// north approach and rotated for the others: north 0°, east 90°, south 180°, west 270°.
const ROT = { north: 0, east: 90, south: 180, west: 270 }
const ROAD_A = 112 // road band from 112..188 (width 76)
const ROAD_B = 188

// Corner label anchors (not rotated, so text stays upright)
const LABEL_POS = {
  north: { x: 10, y: 20, anchor: 'start' },
  east: { x: 290, y: 20, anchor: 'end' },
  south: { x: 290, y: 236, anchor: 'end' },
  west: { x: 10, y: 236, anchor: 'start' },
}

function carsFor(q) {
  const n = Number(q) || 0
  if (n <= 0) return 0
  if (n < 5) return 1
  if (n < 15) return 2
  if (n < 30) return 3
  return 4
}

function SignalHead({ state }) {
  // In the north frame: vertical head left of the road, close to the stop line.
  const lamps = [
    ['red', 64],
    ['yellow', 76],
    ['green', 88],
  ]
  return (
    <g>
      <rect x={93} y={56} width={14} height={40} rx={4} fill="#070b14" stroke="#334155" strokeWidth={1} />
      {lamps.map(([s, cy]) => {
        const on = state === s
        return (
          <g key={s}>
            {on && <circle cx={100} cy={cy} r={8} fill={SIGNAL_COLORS[s]} opacity={0.22} />}
            <circle cx={100} cy={cy} r={4.3} fill={SIGNAL_COLORS[s]} opacity={on ? 1 : 0.16} />
          </g>
        )
      })}
    </g>
  )
}

function Approach({ dir, state, count }) {
  const color = DIRECTION_COLORS[dir]
  const cars = carsFor(count)
  const moving = state === 'green'
  return (
    <g transform={`rotate(${ROT[dir]} 150 150)`}>
      {/* inbound lane tint */}
      <rect x={ROAD_A} y={0} width={38} height={96} fill={color} opacity={moving ? 0.07 : 0.035} />
      {/* stop line */}
      <line x1={ROAD_A + 2} y1={96} x2={150} y2={96} stroke="#e2e8f0" strokeWidth={2.5} opacity={0.85} />
      {/* crosswalk */}
      {Array.from({ length: 9 }).map((_, i) => (
        <rect key={i} x={ROAD_A + 4 + i * 8} y={100} width={4.5} height={10} fill="#cbd5e1" opacity={0.28} />
      ))}
      {/* queued vehicles */}
      {Array.from({ length: cars }).map((_, i) => (
        <rect
          key={i}
          x={124}
          y={(moving ? 66 : 70) - i * 26}
          width={14}
          height={21}
          rx={3.5}
          fill={color}
          opacity={0.9 - i * 0.12}
        />
      ))}
      {/* a vehicle entering the junction while green */}
      {moving && cars > 0 && <rect x={124} y={118} width={14} height={21} rx={3.5} fill={color} opacity={0.55} />}
      <SignalHead state={state} />
    </g>
  )
}

/**
 * signals: {north:'green'|'yellow'|'red', ...}
 * counts / priorities / waiting / densities: per-direction maps (optional)
 */
export default function IntersectionView({ signals = {}, counts = {}, priorities = {}, waiting = {}, densities = {}, selected, className }) {
  return (
    <svg viewBox="0 0 300 300" className={className} role="img" aria-label="Intersection signal status">
      <defs>
        <pattern id="iv-grid" width="12" height="12" patternUnits="userSpaceOnUse">
          <path d="M12 0H0V12" fill="none" stroke="rgba(148,163,184,0.06)" strokeWidth="1" />
        </pattern>
      </defs>
      <rect x={0} y={0} width={300} height={300} rx={14} fill="#0b111d" />
      <rect x={0} y={0} width={300} height={300} rx={14} fill="url(#iv-grid)" />
      {/* roads */}
      <rect x={ROAD_A} y={0} width={ROAD_B - ROAD_A} height={300} fill="#1a2131" />
      <rect x={0} y={ROAD_A} width={300} height={ROAD_B - ROAD_A} fill="#1a2131" />
      {/* kerbs */}
      {[ROAD_A, ROAD_B].map((v) => (
        <g key={v} stroke="rgba(148,163,184,0.28)" strokeWidth={1}>
          <line x1={v} y1={0} x2={v} y2={ROAD_A} />
          <line x1={v} y1={ROAD_B} x2={v} y2={300} />
          <line x1={0} y1={v} x2={ROAD_A} y2={v} />
          <line x1={ROAD_B} y1={v} x2={300} y2={v} />
        </g>
      ))}
      {/* centre lines */}
      <g stroke="#cbd5e1" strokeWidth={1.4} strokeDasharray="8 7" opacity={0.35}>
        <line x1={150} y1={0} x2={150} y2={92} />
        <line x1={150} y1={208} x2={150} y2={300} />
        <line x1={0} y1={150} x2={92} y2={150} />
        <line x1={208} y1={150} x2={300} y2={150} />
      </g>

      {DIRECTIONS.map((d) => (
        <Approach key={d} dir={d} state={signals[d] || 'red'} count={counts[d]} />
      ))}

      {/* junction box marker */}
      <rect x={136} y={136} width={28} height={28} rx={6} fill="#0b111d" stroke="rgba(148,163,184,0.25)" />
      <text x={150} y={154.5} textAnchor="middle" fontSize={11} fontWeight={700} fill="#e7ecf3" fontFamily="var(--font-display)">
        {selected
          ? String(selected)
              .split('_')
              .map((p) => DIRECTION_SHORT[p] || '')
              .join('')
          : '—'}
      </text>

      {/* corner labels */}
      {DIRECTIONS.map((d) => {
        const p = LABEL_POS[d]
        const state = signals[d] || 'red'
        const dens = densities[d]
        return (
          <g key={d} fontFamily="var(--font-sans)" textAnchor={p.anchor}>
            <text x={p.x} y={p.y} fontSize={12.5} fontWeight={700} fill={DIRECTION_COLORS[d]}>
              {DIRECTION_LABELS[d]}
              <tspan dx={5} fontSize={10.5} fontWeight={600} fill={SIGNAL_COLORS[state]}>
                {state}
              </tspan>
            </text>
            <text x={p.x} y={p.y + 15} fontSize={10.5} fill="#cbd5e1">
              {counts[d] !== undefined ? `${fmtAuto(counts[d])} veh` : ''}
              {dens ? (
                <tspan dx={5} fill={DENSITY_COLORS[dens] || '#8a96aa'}>
                  {dens}
                </tspan>
              ) : null}
            </text>
            {priorities[d] !== undefined && (
              <text x={p.x} y={p.y + 29} fontSize={10.5} fill="#8a96aa">
                priority {fmtAuto(priorities[d])}
              </text>
            )}
            {waiting[d] !== undefined && (
              <text x={p.x} y={p.y + 43} fontSize={10.5} fill="#8a96aa">
                waited {fmtAuto(waiting[d])} s
              </text>
            )}
          </g>
        )
      })}
    </svg>
  )
}
