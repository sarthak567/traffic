import { Link } from 'react-router-dom'
import {
  AlertTriangle,
  Box,
  Car,
  Cctv,
  Database,
  FileSpreadsheet,
  Layers,
  ListOrdered,
  Upload,
} from 'lucide-react'
import { getDashboard } from '../lib/api'
import { useApi, useDocumentTitle } from '../lib/hooks'
import { fmtAuto, fmtRelative, fmtSignedPct, fmtTime, humanize } from '../lib/format'
import { sourceTypeLabel } from '../lib/data'
import { directionLabel, DIRECTION_COLORS } from '../lib/theme'
import { asList } from '../lib/api'
import { useHealth } from '../components/Layout'
import { TrafficLightIcon } from '../components/icons'
import PipelineDiagram from '../components/PipelineDiagram'
import SessionList from '../components/SessionList'
import { ClassDistributionChart } from '../components/TrafficCharts'
import { Button, EmptyState, ErrorNotice, Kpi, PageHeader, Panel, SeverityBadge, Skeleton, SkeletonRows } from '../components/ui'

function QuickAction({ to, icon: Icon, title, text }) {
  return (
    <Link
      to={to}
      className="focus-ring group flex items-start gap-3 rounded-lg border border-line bg-slate-950/30 px-3.5 py-3 transition-[background-color,border-color] duration-100 hover:border-line-strong hover:bg-slate-800/40"
    >
      <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-md bg-slate-800 text-slate-200 group-hover:text-white">
        <Icon size={17} />
      </span>
      <span className="min-w-0">
        <span className="block text-[0.9rem] font-medium text-ink">{title}</span>
        <span className="block text-[0.78rem] leading-snug text-muted">{text}</span>
      </span>
    </Link>
  )
}

function RunRow({ r }) {
  const m = r.metrics || {}
  const avgWait = m.avg_wait_s ?? r.avg_wait_s
  const imp = r.improvement?.avg_wait_pct ?? m.improvement?.avg_wait_pct ?? r.avg_wait_improvement_pct
  return (
    <li className="flex items-center gap-3 py-2.5">
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md border border-line bg-slate-950/40 text-slate-300">
        <TrafficLightIcon size={17} />
      </span>
      <div className="min-w-0 flex-1">
        <Link to={`/signal?run=${r.run_id}`} className="block truncate font-medium text-ink hover:underline">
          {r.source_name || r.source_id || r.run_id}
        </Link>
        <div className="flex flex-wrap gap-x-3 text-[0.78rem] text-muted">
          <span>{humanize(r.mode || 'adaptive')}</span>
          <span>{sourceTypeLabel(r.source_type || 'scenario')}</span>
          {r.num_decisions !== undefined && <span>{fmtAuto(r.num_decisions)} decisions</span>}
          <span className="text-faint">{fmtRelative(r.created_at)}</span>
        </div>
      </div>
      <div className="hidden shrink-0 text-right sm:block">
        {avgWait !== undefined && avgWait !== null && (
          <div className="text-[0.85rem] text-slate-200 tnum">{fmtAuto(avgWait)} s avg wait</div>
        )}
        {imp !== undefined && imp !== null && (
          <div className={`text-[0.76rem] tnum ${imp > 0 ? 'text-green-400' : 'text-red-400'}`}>{fmtSignedPct(imp)} vs fixed</div>
        )}
      </div>
      <Button size="sm" variant="ghost" icon={Box} to={`/simulation/${r.run_id}`} title="Open in 3D simulation">
        3D
      </Button>
    </li>
  )
}

export default function DashboardPage() {
  useDocumentTitle('Dashboard')
  const { data, error, loading, reload } = useApi(() => getDashboard(), [])
  const { health } = useHealth()
  const loadingInitial = loading && !data
  // Keep "—" instead of "0" when the request failed, so a failure never looks like real data.
  const num = (v) => (data ? fmtAuto(v ?? 0) : '—')
  const counts = data?.counts || {}
  const sessions = asList(data?.recent_sessions)
  const runs = asList(data?.recent_runs)
  const alerts = asList(data?.recent_alerts)
  const classTotals = data?.class_totals || {}

  const stats = data
    ? {
        upload: `${fmtAuto(counts.sessions ?? 0)} sessions`,
        detect: health?.model ? `${health.model.name || 'YOLOv8'}${health.model.fine_tuned ? ', fine-tuned' : ''}` : undefined,
        track: `${fmtAuto(data.vehicles_total ?? 0)} vehicles`,
        records: `${fmtAuto(counts.measurements ?? 0)} records`,
        db: health?.db?.url_kind ? (health.db.url_kind === 'postgresql' ? 'PostgreSQL' : 'SQLite') : undefined,
        control: `${fmtAuto(counts.signal_runs ?? 0)} runs`,
        sim: runs[0] ? 'Latest run ready' : undefined,
      }
    : {}

  return (
    <div className="space-y-6">
      <PageHeader
        title="Traffic control centre"
        description="Detect and count vehicles in junction video, store them as time-series records, and let the adaptive controller allocate green time."
        actions={
          <>
            <Button variant="secondary" icon={TrafficLightIcon} to="/signal">
              Run signal control
            </Button>
            <Button variant="primary" icon={Upload} to="/monitor">
              Analyse a video
            </Button>
          </>
        }
      />

      {error && <ErrorNotice error={error} onRetry={reload} title="Dashboard data unavailable" />}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi
          label="Video sessions"
          icon={Cctv}
          value={num(counts.sessions)}
          loading={loadingInitial}
          hint={data ? `${fmtAuto(counts.completed_sessions ?? 0)} completed` : ' '}
        />
        <Kpi label="Vehicles counted" icon={Car} value={num(data?.vehicles_total)} hint="Unique tracked IDs" loading={loadingInitial} />
        <Kpi label="Measurements" icon={Database} value={num(counts.measurements)} hint="Time-series records, synthetic inputs included" loading={loadingInitial} />
        <Kpi label="Scenarios" icon={FileSpreadsheet} value={num(counts.scenarios)} hint="Uploaded, paired and synthetic inputs" loading={loadingInitial} />
        <Kpi label="Signal runs" icon={ListOrdered} value={num(counts.signal_runs)} hint="Saved controller executions" loading={loadingInitial} />
        <Kpi
          label="Alerts"
          icon={AlertTriangle}
          value={num(counts.alerts)}
          hint="Density, congestion, stopped"
          loading={loadingInitial}
          color={(counts.alerts ?? 0) > 0 ? '#eab308' : undefined}
        />
      </div>

      <Panel title="From camera to green light" subtitle="Each stage of the pipeline. Select a stage to open the matching page.">
        <PipelineDiagram stats={stats} />
      </Panel>

      <div className="grid gap-6 xl:grid-cols-12">
        <Panel
          className="xl:col-span-7"
          title="Recent video sessions"
          actions={
            <Button size="sm" variant="ghost" to="/monitor">
              All sessions
            </Button>
          }
          bodyClassName="px-3 py-2"
        >
          {loadingInitial ? (
            <SkeletonRows rows={3} className="px-1" />
          ) : sessions.length ? (
            <SessionList sessions={sessions} />
          ) : (
            <EmptyState
              icon={Cctv}
              title="No videos analysed yet"
              action={
                <Button variant="primary" icon={Upload} to="/monitor">
                  Upload a video
                </Button>
              }
            >
              Upload junction footage to detect, track and count vehicles. Test clips are in{' '}
              <code className="text-slate-300">sample_data/videos/</code>.
            </EmptyState>
          )}
        </Panel>

        <div className="space-y-6 xl:col-span-5">
          <Panel title="Quick actions">
            <div className="grid gap-2.5 sm:grid-cols-2">
              <QuickAction to="/monitor" icon={Upload} title="Analyse a video" text="Upload footage for detection and counting" />
              <QuickAction to="/scenarios" icon={FileSpreadsheet} title="Load a scenario" text="Upload CSV, pair two roads, or generate synthetic input" />
              <QuickAction to="/signal" icon={TrafficLightIcon} title="Run adaptive control" text="Compare against fixed-time signals" />
              <QuickAction
                to={runs[0] ? `/simulation/${runs[0].run_id}` : '/simulation'}
                icon={Box}
                title="Open 3D simulation"
                text={runs[0] ? 'Replay the latest signal run' : 'Replay a saved signal run'}
              />
            </div>
          </Panel>
          <Panel title="Vehicles by class" subtitle="All analysed video sessions">
            {loadingInitial ? <Skeleton className="h-[180px] w-full" /> : <ClassDistributionChart byClass={classTotals} height={180} />}
          </Panel>
        </div>
      </div>

      <div className="grid gap-6 xl:grid-cols-12">
        <Panel
          className="xl:col-span-7"
          title="Recent signal-control runs"
          actions={
            <Button size="sm" variant="ghost" to="/signal-history">
              Signal history
            </Button>
          }
          bodyClassName="px-5 py-1"
        >
          {loadingInitial ? (
            <SkeletonRows rows={3} className="px-1" />
          ) : runs.length ? (
            <ul className="divide-y divide-line">
              {runs.map((r) => (
                <RunRow key={r.run_id} r={r} />
              ))}
            </ul>
          ) : (
            <EmptyState
              icon={Layers}
              title="No signal runs yet"
              action={
                <Button variant="secondary" icon={TrafficLightIcon} to="/signal">
                  Run signal control
                </Button>
              }
            >
              Run the adaptive controller on a video session or a scenario file to see its decisions here.
            </EmptyState>
          )}
        </Panel>

        <Panel className="xl:col-span-5" title="Recent alerts" bodyClassName="px-5 py-1">
          {loadingInitial ? (
            <SkeletonRows rows={3} avatar={false} className="px-1" />
          ) : alerts.length ? (
            <ul className="divide-y divide-line">
              {alerts.map((a, i) => (
                <li key={a.alert_id ?? i} className="flex items-start gap-3 py-2.5">
                  <SeverityBadge severity={a.severity} />
                  <div className="min-w-0 flex-1">
                    <div className="text-[0.86rem] leading-snug text-slate-200">{a.message || humanize(a.alert_type)}</div>
                    <div className="mt-0.5 flex flex-wrap gap-x-3 text-[0.76rem] text-muted">
                      <span className="tnum">{fmtTime(a.timestamp)}</span>
                      {a.direction && <span style={{ color: DIRECTION_COLORS[a.direction] }}>{directionLabel(a.direction)}</span>}
                      {a.session_id && (
                        <Link to={`/sessions/${a.session_id}`} className="text-faint hover:text-ink hover:underline">
                          {a.session_id}
                        </Link>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={AlertTriangle} title="No alerts">
              High density, congestion and stopped-vehicle alerts from analysed videos appear here.
            </EmptyState>
          )}
        </Panel>
      </div>
    </div>
  )
}
