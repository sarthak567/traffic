import { Link } from 'react-router-dom'
import { Box, Cctv, ChartLine, Database, ScanSearch, Waypoints } from 'lucide-react'
import { TrafficLightIcon } from './icons'

/**
 * The system pipeline drawn as a road: each processing stage is a stop along it.
 * stats: optional {key: string} live figures shown under each stage.
 */
const STAGES = [
  { key: 'upload', title: 'Video upload', text: 'Junction or single-approach footage', icon: Cctv, to: '/monitor' },
  { key: 'detect', title: 'YOLOv8 CNN detection', text: 'Cars, motorcycles, buses, trucks per frame', icon: ScanSearch, to: '/model' },
  { key: 'track', title: 'ByteTrack tracking', text: 'Stable IDs, zone counts, line crossings', icon: Waypoints, to: '/monitor' },
  { key: 'records', title: 'Time-series records', text: 'Counts, density and occupancy per interval', icon: ChartLine, to: '/history' },
  { key: 'db', title: 'Database', text: 'Sessions, measurements, alerts, runs', icon: Database, to: '/history' },
  { key: 'control', title: 'Adaptive controller', text: 'Priority-based green allocation', icon: TrafficLightIcon, to: '/signal' },
  { key: 'sim', title: '3D simulation', text: 'Replays the controller decisions', icon: Box, to: '/simulation' },
]

const TRAVELLERS = ['#38bdf8', '#a3e635', '#f472b6']

export default function PipelineDiagram({ stats = {} }) {
  return (
    <div className="relative">
      {/* The road (wide screens): kerbs, lane dashes and a little traffic flowing through */}
      <div aria-hidden className="pointer-events-none absolute inset-x-[4%] top-[22px] hidden h-[44px] xl:block">
        <div className="absolute inset-0 rounded-[3px] bg-[#141b2a] shadow-[inset_0_1px_0_rgba(148,163,184,0.18),inset_0_-1px_0_rgba(148,163,184,0.18)]" />
        <div
          className="absolute inset-x-0 top-1/2 h-[2px] -translate-y-1/2 opacity-40"
          style={{ backgroundImage: 'repeating-linear-gradient(90deg, #cbd5e1 0 18px, transparent 18px 34px)' }}
        />
        <style>{`
          @keyframes pipeline-drive { from { left: -2%; } to { left: 100%; } }
          @media (prefers-reduced-motion: reduce) { .pipeline-car { display: none; } }
        `}</style>
        {TRAVELLERS.map((c, i) => (
          <span
            key={c}
            className="pipeline-car absolute h-[7px] w-[14px] rounded-[2px]"
            style={{
              top: i % 2 ? 29 : 9,
              backgroundColor: c,
              boxShadow: `0 0 10px ${c}aa`,
              opacity: 0.85,
              animation: `pipeline-drive ${16 + i * 3}s linear ${-i * 5.3}s infinite`,
            }}
          />
        ))}
      </div>

      <ol className="relative grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-4 xl:grid-cols-7">
        {STAGES.map((s, i) => {
          const Icon = s.icon
          return (
            <li key={s.key} className="min-w-0">
              <Link
                to={s.to}
                className="group flex flex-col items-start rounded-xl p-1 outline-none xl:items-center xl:text-center"
              >
                <span className="relative grid h-[88px] w-full place-items-start xl:place-items-center">
                  <span className="relative grid h-[60px] w-[60px] place-items-center rounded-full border border-line-strong bg-[#0d1424] text-slate-200 shadow-[0_0_0_6px_rgba(10,15,26,0.9)] transition-colors group-hover:border-slate-400/60 group-hover:text-white">
                    <Icon size={24} strokeWidth={1.8} />
                    <span className="absolute -right-1 -top-1 grid h-5 min-w-5 place-items-center rounded-full bg-marking px-1 text-[0.7rem] font-bold text-night tnum">
                      {i + 1}
                    </span>
                  </span>
                </span>
                <span className="font-display text-[0.98rem] font-semibold leading-tight text-ink group-hover:text-white">
                  {s.title}
                </span>
                <span className="mt-1 text-[0.8rem] leading-snug text-muted">{s.text}</span>
                {stats[s.key] !== undefined && stats[s.key] !== null && (
                  <span className="mt-2 inline-flex rounded-md border border-line bg-slate-900/70 px-2 py-0.5 text-[0.76rem] text-slate-300 tnum">
                    {stats[s.key]}
                  </span>
                )}
              </Link>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
