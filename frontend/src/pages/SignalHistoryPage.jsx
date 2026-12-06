import { useMemo } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import clsx from 'clsx'
import { Box, ChartGantt, Cctv, FileSpreadsheet, RefreshCw, Trash2 } from 'lucide-react'
import { deleteSignalRun, getSignalRun, listSignalRuns } from '../lib/api'
import { useApi, useDocumentTitle } from '../lib/hooks'
import { fmtAuto, fmtDateTime, fmtRelative, fmtSignedPct, fmtTime, humanize } from '../lib/format'
import { normalizeRun } from '../lib/data'
import DecisionsTable from '../components/DecisionsTable'
import SignalGantt from '../components/SignalGantt'
import { MetricsComparison, RunStats, SafetyChecks } from '../components/SignalMetrics'
import { useToast } from '../components/Toast'
import { TrafficLightIcon } from '../components/icons'
import { Button, EmptyState, ErrorNotice, KeyValues, PageHeader, Panel, Skeleton, SkeletonRows } from '../components/ui'

function RunListItem({ r, active, onClick }) {
  const m = r.metrics || {}
  const avgWait = m.avg_wait_s ?? r.avg_wait_s
  const imp = r.improvement?.avg_wait_pct ?? m.improvement?.avg_wait_pct ?? r.avg_wait_improvement_pct
  const isVideo = r.source_type === 'video_generated' || r.source_type === 'session'
  const Icon = isVideo ? Cctv : FileSpreadsheet
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        className={clsx(
          'focus-ring flex w-full items-start gap-3 rounded-lg px-2.5 py-2.5 text-left transition-colors duration-100',
          active ? 'bg-slate-700/40' : 'hover:bg-slate-800/40',
        )}
      >
        <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-md border border-line bg-slate-950/40 text-muted">
          <Icon size={15} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[0.88rem] font-medium text-ink">{r.source_name || r.source_id}</span>
          <span className="block text-[0.74rem] text-muted">
            {r.run_id}, {fmtRelative(r.created_at)}
          </span>
          <span className="mt-1 flex flex-wrap gap-x-3 text-[0.74rem] tnum">
            <span className="text-faint">{humanize(r.mode || 'adaptive')}</span>
            {r.num_decisions !== undefined && <span className="text-faint">{fmtAuto(r.num_decisions)} decisions</span>}
            {avgWait !== undefined && avgWait !== null && <span className="text-slate-300">{fmtAuto(avgWait)} s avg wait</span>}
            {imp !== undefined && imp !== null && <span className={imp > 0 ? 'text-green-400' : 'text-red-400'}>{fmtSignedPct(imp)}</span>}
          </span>
        </span>
      </button>
    </li>
  )
}

function RunDetail({ runId, onDeleted }) {
  const navigate = useNavigate()
  const toast = useToast()
  const state = useApi(() => getSignalRun(runId), [runId])
  const result = useMemo(() => normalizeRun(state.data), [state.data])

  const remove = async () => {
    if (!window.confirm(`Delete signal run ${runId} with all its decisions and history?`)) return
    try {
      await deleteSignalRun(runId)
      toast.success(`Run ${runId} deleted with its decisions and signal history.`)
      onDeleted()
    } catch (err) {
      toast.error(err.message || 'The run could not be deleted.', { title: 'Delete failed' })
    }
  }

  if (state.loading) {
    return (
      <div className="space-y-6" role="status" aria-live="polite">
        <span className="sr-only">Loading run…</span>
        <div className="panel space-y-3 px-5 py-4">
          <Skeleton className="h-5 w-64" />
          <Skeleton className="h-3 w-96 max-w-full" />
        </div>
        <div className="grid gap-6 xl:grid-cols-12">
          <div className="panel xl:col-span-7">
            <div className="space-y-3 p-5">
              <Skeleton className="h-3 w-28" />
              <Skeleton className="h-24 w-full" />
            </div>
          </div>
          <div className="panel xl:col-span-5">
            <div className="space-y-3 p-5">
              <Skeleton className="h-3 w-24" />
              <Skeleton className="h-24 w-full" />
            </div>
          </div>
        </div>
      </div>
    )
  }
  if (state.error)
    return (
      <ErrorNotice
        error={state.error.status === 404 ? `Run ${runId} was not found. It may have been deleted.` : state.error}
        onRetry={state.error.status === 404 ? undefined : state.reload}
      />
    )
  if (!result) {
    return (
      <Panel>
        <EmptyState icon={ChartGantt} title="Nothing stored in this run" action={<Button variant="secondary" to="/signal">Run signal control</Button>}>
          The run exists but has no decisions or timeline to display. Run the controller again on its source.
        </EmptyState>
      </Panel>
    )
  }
  const run = result.run || {}
  const cfg = result.config || {}

  return (
    <div className="space-y-6">
      <Panel
        title={run.source_name || run.source_id || runId}
        subtitle={`${runId}, saved ${fmtDateTime(run.created_at)}`}
        actions={
          <>
            <Button size="sm" variant="secondary" icon={TrafficLightIcon} onClick={() => navigate(`/signal?run=${runId}`)}>
              Step through
            </Button>
            <Button size="sm" variant="primary" icon={Box} to={`/simulation/${runId}`}>
              Open in 3D simulation
            </Button>
            <Button size="icon" variant="ghost" icon={Trash2} onClick={remove} aria-label="Delete run" title="Delete run" className="hover:text-red-300" />
          </>
        }
      >
        <KeyValues
          cols={4}
          items={[
            ['Source', run.source_type === 'video_generated' ? 'Video session' : 'Scenario file'],
            ['Mode', humanize(run.mode || cfg.mode || 'adaptive')],
            ['Phase plan', humanize(cfg.phase_plan || 'four_phase')],
            ['Period', `${fmtTime(result.start || run.start_ts)} to ${fmtTime(result.end || run.end_ts)}`],
            ['Green range', cfg.min_green !== undefined ? `${cfg.min_green} to ${cfg.max_green} s` : undefined],
            ['Yellow / all-red', cfg.yellow !== undefined ? `${cfg.yellow} s / ${cfg.all_red} s` : undefined],
            ['Max wait guard', cfg.max_wait !== undefined ? `${cfg.max_wait} s` : undefined],
            ['Decision hash', result.decision_hash ? String(result.decision_hash).slice(0, 16) : undefined],
          ]}
        />
      </Panel>

      <div className="grid gap-6 xl:grid-cols-12">
        <Panel className="xl:col-span-7" title="Performance" subtitle="Adaptive control compared with fixed-time on the same demand">
          <MetricsComparison metrics={result.metrics} baseline={result.baseline} improvement={result.improvement} />
          <div className="mt-5">
            <RunStats metrics={result.metrics} baseline={result.baseline} />
          </div>
        </Panel>
        <Panel className="xl:col-span-5" title="Safety checks">
          <SafetyChecks metrics={result.metrics} />
        </Panel>
      </div>

      <Panel title="Signal states over time" subtitle="Green, yellow and red per approach, from the stored signal history">
        <SignalGantt history={result.history} timeline={result.timeline} />
      </Panel>

      <Panel title="Decision log" subtitle={`${result.decisions.length} decisions`}>
        <DecisionsTable decisions={result.decisions} maxHeight={520} />
      </Panel>
    </div>
  )
}

export default function SignalHistoryPage() {
  useDocumentTitle('Signal history')
  const [params, setParams] = useSearchParams()
  const runsState = useApi(() => listSignalRuns(), [])
  const runs = runsState.data || []
  const selected = params.get('run') || runs[0]?.run_id || null

  return (
    <div className="space-y-6">
      <PageHeader
        title="Signal history"
        description="Every saved controller run, with its decisions, signal timeline and performance against fixed-time control."
        actions={
          <Button variant="secondary" icon={TrafficLightIcon} to="/signal">
            New run
          </Button>
        }
      />
      <div className="grid gap-6 xl:grid-cols-12">
        <Panel
          className="xl:col-span-4 xl:self-start"
          title="Saved runs"
          subtitle={runs.length ? `${runs.length} runs, newest first` : undefined}
          actions={<Button size="icon" variant="ghost" icon={RefreshCw} onClick={() => runsState.reload()} aria-label="Refresh" />}
          bodyClassName="p-2"
        >
          {runsState.loading && !runsState.data ? (
            <SkeletonRows rows={4} />
          ) : runsState.error ? (
            <div className="p-2">
              <ErrorNotice error={runsState.error} onRetry={runsState.reload} />
            </div>
          ) : runs.length ? (
            <ul className="max-h-[720px] space-y-0.5 overflow-y-auto pr-1">
              {runs.map((r) => (
                <RunListItem key={r.run_id} r={r} active={r.run_id === selected} onClick={() => setParams({ run: r.run_id }, { replace: true })} />
              ))}
            </ul>
          ) : (
            <EmptyState icon={ChartGantt} title="No saved runs" action={<Button variant="secondary" to="/signal">Run signal control</Button>}>
              Runs appear here after you run the controller on a session or scenario.
            </EmptyState>
          )}
        </Panel>
        <div className="min-w-0 xl:col-span-8">
          {selected ? (
            <RunDetail
              key={selected}
              runId={selected}
              onDeleted={() => {
                setParams({}, { replace: true })
                runsState.reload()
              }}
            />
          ) : (
            !runsState.loading && (
              <Panel>
                <EmptyState icon={ChartGantt} title="Select a run" className="py-16">
                  Choose a saved run to see its timeline and decisions.
                </EmptyState>
              </Panel>
            )
          )}
        </div>
      </div>
    </div>
  )
}
