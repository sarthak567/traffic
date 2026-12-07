import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import clsx from 'clsx'
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { Box, ChartGantt, ChevronLeft, ChevronRight, Pause, Play, RotateCcw, SkipBack, SkipForward } from 'lucide-react'
import { getSignalDefaults, getSignalRun, listScenarios, listSessions, runSignalControl } from '../lib/api'
import { useApi, useDocumentTitle, useInterval } from '../lib/hooks'
import { DIRECTIONS, DIRECTION_COLORS, DIRECTION_LABELS, UI } from '../lib/theme'
import { fmtAuto, fmtDateTime, fmtPct, fmtTime, humanize, toDate } from '../lib/format'
import { downsample, normalizeRun } from '../lib/data'
import { ChartFrame, ChartTooltip, LegendChips, axisProps, barCursor, cursorProps, gridProps } from '../components/charts'
import DecisionsTable, { DecisionTypeBadge, DirectionChip } from '../components/DecisionsTable'
import IntersectionView from '../components/IntersectionView'
import SignalGantt from '../components/SignalGantt'
import { MetricsComparison, RunStats, SafetyChecks } from '../components/SignalMetrics'
import SourcePicker, { usableScenarios, usableSessions } from '../components/SourcePicker'
import { useToast } from '../components/Toast'
import { TrafficLightIcon } from '../components/icons'
import {
  Button,
  DataTable,
  EmptyState,
  ErrorNotice,
  Field,
  Input,
  PageHeader,
  Panel,
  Segmented,
  Skeleton,
  SkeletonRows,
  Td,
  Th,
} from '../components/ui'

// Built-in copy of the controller defaults (spec §7), used only if the API is unreachable.
const FALLBACK_CONFIG = {
  mode: 'adaptive',
  phase_plan: 'four_phase',
  min_green: 10,
  max_green: 60,
  yellow: 3,
  all_red: 2,
  seconds_per_vehicle: 2.0,
  lanes: 2,
  saturation_flow: 0.5,
  w_count: 1.0,
  w_density: 8.0,
  w_occupancy: 20.0,
  w_wait: 0.4,
  max_wait: 120,
  preempt_ratio: 2.0,
  fixed_green: 30,
  step: 1,
}

const GROUPS = [
  {
    title: 'Signal timing',
    fields: [
      ['min_green', 'Min green', 's'],
      ['max_green', 'Max green', 's'],
      ['yellow', 'Yellow', 's'],
      ['all_red', 'All-red', 's'],
    ],
  },
  {
    title: 'Demand model',
    fields: [
      ['seconds_per_vehicle', 'Seconds per vehicle', 's'],
      ['lanes', 'Lanes per approach', ''],
      ['saturation_flow', 'Discharge rate', 'veh/s/lane'],
    ],
  },
  {
    title: 'Priority weights',
    fields: [
      ['w_count', 'Queue weight', ''],
      ['w_density', 'Density weight', ''],
      ['w_occupancy', 'Occupancy weight', ''],
      ['w_wait', 'Waiting weight', ''],
    ],
  },
  {
    title: 'Guards and baseline',
    fields: [
      ['max_wait', 'Max wait', 's'],
      ['preempt_ratio', 'Pre-empt ratio', '×'],
      ['fixed_green', 'Fixed-time green', 's'],
    ],
  },
]
const KNOWN = new Set(['mode', 'phase_plan', 'step', ...GROUPS.flatMap((g) => g.fields.map((f) => f[0]))])
// Phase plans the controller understands; a link can preselect one (?phase_plan=two_phase).
const PHASE_PLANS = ['four_phase', 'two_phase']

function parseDefaults(d) {
  if (!d || typeof d !== 'object') return null
  let config = d.config || d.defaults || d.default_config || d.DEFAULT_CONFIG || null
  let descriptions = d.descriptions || d.help || d.docs || null
  if (Array.isArray(d.parameters)) {
    config = config || {}
    descriptions = descriptions || {}
    for (const p of d.parameters) {
      if (!p?.name) continue
      if (!(p.name in config)) config[p.name] = p.default ?? p.value
      if (p.description) descriptions[p.name] = p.description
    }
  } else if (d.parameters && typeof d.parameters === 'object') {
    descriptions = descriptions || d.parameters
  }
  if (!config) {
    config = {}
    for (const [k, v] of Object.entries(d)) if (v === null || typeof v !== 'object') config[k] = v
  }
  const desc = {}
  for (const [k, v] of Object.entries(descriptions || {})) desc[k] = typeof v === 'string' ? v : v?.description || v?.help || ''
  return { config: { ...FALLBACK_CONFIG, ...config }, descriptions: desc }
}

function sourceKindOf(run) {
  const t = run?.source_type
  if (t === 'video_generated' || t === 'session') return 'session'
  return 'scenario'
}

// ---------------------------------------------------------------------------
// Results sub-views
// ---------------------------------------------------------------------------

function StepControls({ index, count, onChange, playing, setPlaying }) {
  return (
    <div className="flex items-center gap-2">
      <Button size="icon" variant="ghost" icon={SkipBack} onClick={() => onChange(0)} disabled={index <= 0} aria-label="First decision" />
      <Button size="icon" variant="ghost" icon={ChevronLeft} onClick={() => onChange(index - 1)} disabled={index <= 0} aria-label="Previous decision" />
      <Button
        size="icon"
        variant="secondary"
        icon={playing ? Pause : Play}
        onClick={() => {
          if (!playing && index >= count - 1) onChange(0)
          setPlaying(!playing)
        }}
        aria-label={playing ? 'Pause' : 'Play through decisions'}
      />
      <Button size="icon" variant="ghost" icon={ChevronRight} onClick={() => onChange(index + 1)} disabled={index >= count - 1} aria-label="Next decision" />
      <Button size="icon" variant="ghost" icon={SkipForward} onClick={() => onChange(count - 1)} disabled={index >= count - 1} aria-label="Last decision" />
      <input
        type="range"
        className="range mx-1 min-w-0 flex-1"
        min={0}
        max={Math.max(0, count - 1)}
        value={index}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-label="Decision"
      />
      <span className="w-[72px] shrink-0 text-right text-[0.8rem] text-muted tnum">
        {count ? index + 1 : 0} / {count}
      </span>
    </div>
  )
}

function TimelineChart({ timeline, decisions, t0, currentT }) {
  const [metric, setMetric] = useState('queues')
  const [hidden, setHidden] = useState({})
  const rows = useMemo(() => {
    if (metric === 'priorities') {
      return decisions.map((d, i) => {
        const t = Number.isFinite(Number(d.sim_offset))
          ? Number(d.sim_offset)
          : t0 !== null
            ? ((toDate(d.timestamp)?.getTime() ?? t0) - t0) / 1000
            : i
        const row = { t }
        for (const dir of DIRECTIONS) row[dir] = d.priorities?.[dir] ?? null
        return row
      })
    }
    const src = downsample(timeline, 900)
    return src.map((s, i) => {
      const row = { t: Number(s.t ?? i) }
      const m = s[metric] || {}
      for (const dir of DIRECTIONS) row[dir] = m[dir] !== undefined ? +Number(m[dir]).toFixed(2) : null
      return row
    })
  }, [metric, timeline, decisions, t0])

  const label = (t) => (t0 !== null ? fmtTime(new Date(t0 + t * 1000)) : `${Math.round(t)} s`)
  const unit = metric === 'queues' ? 'veh' : metric === 'waiting' ? 's' : ''
  const hasTimeline = timeline.length > 0
  return (
    <Panel
      title="Per-approach state over time"
      subtitle={
        metric === 'queues'
          ? 'Estimated queue (vehicles) from the controller simulation, per second'
          : metric === 'waiting'
            ? 'Seconds each approach has waited on red with vehicles queued'
            : 'Priority score of each approach at every decision'
      }
      actions={
        <Segmented
          size="sm"
          ariaLabel="Plotted value"
          value={metric}
          onChange={setMetric}
          options={[
            { value: 'queues', label: 'Queue' },
            { value: 'waiting', label: 'Waiting' },
            { value: 'priorities', label: 'Priority' },
          ]}
        />
      }
    >
      <LegendChips
        className="mb-3"
        items={DIRECTIONS.map((d) => ({ key: d, label: DIRECTION_LABELS[d], color: DIRECTION_COLORS[d] }))}
        hidden={hidden}
        onToggle={(k) => setHidden((h) => ({ ...h, [k]: !h[k] }))}
      />
      {!hasTimeline && metric !== 'priorities' ? (
        <p className="py-8 text-center text-[0.88rem] text-muted">This run has no per-second timeline.</p>
      ) : (
        <ChartFrame height={280} label="Per-approach state over time">
          <LineChart data={rows} margin={{ top: 6, right: 12, bottom: 0, left: -12 }}>
            <CartesianGrid {...gridProps} />
            <XAxis {...axisProps} dataKey="t" type="number" domain={['dataMin', 'dataMax']} tickFormatter={label} minTickGap={36} />
            <YAxis {...axisProps} />
            <Tooltip content={<ChartTooltip unit={unit} labelFormatter={label} />} cursor={cursorProps} />
            {currentT !== null && Number.isFinite(currentT) && (
              <ReferenceLine x={currentT} stroke={UI.marking} strokeDasharray="3 3" strokeOpacity={0.7} />
            )}
            {DIRECTIONS.map((d) => (
              <Line
                key={d}
                type={metric === 'priorities' ? 'stepAfter' : 'linear'}
                dataKey={d}
                name={DIRECTION_LABELS[d]}
                stroke={DIRECTION_COLORS[d]}
                strokeWidth={2}
                dot={metric === 'priorities' && rows.length < 60 ? { r: 2.5, strokeWidth: 0, fill: DIRECTION_COLORS[d] } : false}
                hide={!!hidden[d]}
                isAnimationActive={false}
                connectNulls
              />
            ))}
          </LineChart>
        </ChartFrame>
      )}
    </Panel>
  )
}

function GreenAllocation({ metrics, baseline }) {
  const per = metrics?.per_direction || {}
  const basePer = baseline?.per_direction || {}
  const rows = DIRECTIONS.map((d) => ({
    dir: d,
    name: DIRECTION_LABELS[d],
    adaptive: Number(per[d]?.green_time_s) || 0,
    fixed: basePer[d] ? Number(basePer[d]?.green_time_s) || 0 : null,
  }))
  if (!Object.keys(per).length) return <p className="py-6 text-center text-[0.88rem] text-muted">No per-direction metrics in this run.</p>
  return (
    <div className="space-y-4">
      <ChartFrame height={220}>
        <BarChart data={rows} margin={{ top: 6, right: 8, bottom: 0, left: -12 }} barGap={3}>
          <CartesianGrid {...gridProps} />
          <XAxis {...axisProps} dataKey="name" />
          <YAxis {...axisProps} unit=" s" />
          <Tooltip cursor={barCursor} content={<ChartTooltip unit="s" />} />
          <Legend
            verticalAlign="top"
            height={26}
            iconType="circle"
            iconSize={8}
            formatter={(v) => <span className="text-[0.78rem] text-slate-300">{v}</span>}
          />
          <Bar dataKey="adaptive" name="Adaptive green" radius={[4, 4, 0, 0]} isAnimationActive={false} fill="#22c55e">
            {rows.map((r) => (
              <Cell key={r.dir} fill={DIRECTION_COLORS[r.dir]} />
            ))}
          </Bar>
          {baseline && <Bar dataKey="fixed" name="Fixed-time green" radius={[4, 4, 0, 0]} fill="#475569" isAnimationActive={false} />}
        </BarChart>
      </ChartFrame>
      <DataTable>
        <thead>
          <tr>
            <Th>Approach</Th>
            <Th align="right">Green share</Th>
            <Th align="right">Greens</Th>
            <Th align="right">Avg green</Th>
            <Th align="right">Served</Th>
            <Th align="right">Max wait</Th>
          </tr>
        </thead>
        <tbody>
          {DIRECTIONS.map((d) => {
            const p = per[d] || {}
            return (
              <tr key={d}>
                <Td>
                  <span className="font-medium" style={{ color: DIRECTION_COLORS[d] }}>
                    {DIRECTION_LABELS[d]}
                  </span>
                </Td>
                <Td align="right">{fmtPct(p.green_share)}</Td>
                <Td align="right">{fmtAuto(p.green_count)}</Td>
                <Td align="right">{p.avg_green_s !== undefined ? `${fmtAuto(p.avg_green_s)} s` : '—'}</Td>
                <Td align="right">{fmtAuto(p.served)}</Td>
                <Td align="right">{p.max_wait_s !== undefined ? `${fmtAuto(p.max_wait_s)} s` : '—'}</Td>
              </tr>
            )
          })}
        </tbody>
      </DataTable>
    </div>
  )
}

export function SignalResults({ result, compact = false }) {
  const { decisions, history, timeline, metrics, baseline, improvement, run } = result
  const [step, setStep] = useState(0)
  const [playing, setPlaying] = useState(false)
  const count = decisions.length
  const i = Math.min(step, Math.max(0, count - 1))
  const dec = decisions[i]

  useEffect(() => {
    setStep(0)
    setPlaying(false)
  }, [result])

  useInterval(
    () => {
      if (i >= count - 1) setPlaying(false)
      else setStep(i + 1)
    },
    playing ? 1300 : null,
  )

  const t0 = useMemo(() => {
    const first = timeline[0]?.timestamp || result.start || decisions[0]?.timestamp
    return toDate(first)?.getTime() ?? null
  }, [timeline, result.start, decisions])
  const currentT = dec
    ? Number.isFinite(Number(dec.sim_offset))
      ? Number(dec.sim_offset)
      : t0 !== null
        ? ((toDate(dec.timestamp)?.getTime() ?? t0) - t0) / 1000
        : null
    : null

  const seekTo = (date) => {
    const t = date.getTime()
    let idx = 0
    decisions.forEach((d, k) => {
      if ((toDate(d.timestamp)?.getTime() ?? Infinity) <= t) idx = k
    })
    setPlaying(false)
    setStep(idx)
  }

  return (
    <div className="space-y-6">
      <div className="grid gap-6 xl:grid-cols-12">
        <Panel
          className="xl:col-span-5"
          title="Intersection status"
          subtitle="Signals, queues and priorities at each controller decision"
          actions={dec ? <DecisionTypeBadge type={dec.decision_type} /> : null}
        >
          {!count ? (
            <EmptyState title="No decisions">The controller made no decisions for this source.</EmptyState>
          ) : (
            <div className="space-y-4">
              <div className="mx-auto max-w-[420px]">
                <IntersectionView
                  className="w-full"
                  signals={dec?.signals}
                  counts={dec?.counts}
                  priorities={dec?.priorities}
                  waiting={dec?.waiting}
                  densities={dec?.densities}
                  selected={dec?.selected_direction}
                />
              </div>
              <StepControls
                index={i}
                count={count}
                onChange={(n) => {
                  setPlaying(false)
                  setStep(Math.max(0, Math.min(count - 1, n)))
                }}
                playing={playing}
                setPlaying={setPlaying}
              />
              <div className="rounded-lg border border-line bg-slate-950/40 p-3.5">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[0.84rem]">
                  <span className="text-ink tnum">{fmtTime(dec?.timestamp)}</span>
                  <span className="text-muted">
                    Green to <DirectionChip dir={dec?.selected_direction} />
                  </span>
                  {dec?.green_duration !== undefined && dec?.green_duration !== null && (
                    <span className="text-muted">
                      for <span className="font-semibold text-ink tnum">{fmtAuto(dec.green_duration)} s</span>
                    </span>
                  )}
                </div>
                <p className="mt-2 text-[0.85rem] leading-relaxed text-slate-300">{dec?.reason || dec?.decision_reason || 'No reason recorded.'}</p>
              </div>
            </div>
          )}
        </Panel>

        <div className="min-w-0 space-y-6 xl:col-span-7">
          <Panel
            title="Adaptive vs fixed-time"
            subtitle={`Same demand, fixed-time cycle of ${fmtAuto(run?.config?.fixed_green ?? result.config?.fixed_green ?? 30)} s greens. Lower is better.`}
          >
            <MetricsComparison metrics={metrics} baseline={baseline} improvement={improvement} />
            <div className="mt-5">
              <RunStats metrics={metrics} baseline={baseline} />
            </div>
          </Panel>
          <Panel title="Safety checks" subtitle="Invariants verified over every simulated second">
            <SafetyChecks metrics={metrics} />
          </Panel>
        </div>
      </div>

      <TimelineChart timeline={timeline} decisions={decisions} t0={t0} currentT={currentT} />

      <div className="grid gap-6 xl:grid-cols-12">
        <Panel className="xl:col-span-6" title="Green time per approach" subtitle="Total green seconds given to each approach">
          <GreenAllocation metrics={metrics} baseline={baseline} />
        </Panel>
        <Panel className="xl:col-span-6" title="Signal timeline" subtitle="Click the chart to jump to the decision in force at that time">
          <SignalGantt history={history} timeline={timeline} markerTime={dec?.timestamp} onSeek={seekTo} />
        </Panel>
      </div>

      {!compact && (
        <Panel title="Decision log" subtitle={`${count} decisions with the controller's reasoning. Select a row to show it on the intersection.`}>
          <DecisionsTable decisions={decisions} selected={i} onSelect={(n) => { setPlaying(false); setStep(n) }} />
        </Panel>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
export default function SignalPage() {
  useDocumentTitle('Adaptive signal control')
  const [params, setParams] = useSearchParams()
  const runParam = params.get('run')
  const phasePlanParam = params.get('phase_plan')
  const phasePlanFromUrl = PHASE_PLANS.includes(phasePlanParam) ? phasePlanParam : null
  const toast = useToast()

  const sessionsState = useApi(() => listSessions(), [])
  const scenariosState = useApi(() => listScenarios(), [])
  const defaultsState = useApi(() => getSignalDefaults(), [])
  const parsed = useMemo(() => parseDefaults(defaultsState.data), [defaultsState.data])
  const defaults = parsed?.config || FALLBACK_CONFIG
  const descriptions = parsed?.descriptions || {}

  const [source, setSource] = useState(() => {
    const kind = params.get('source_type')
    const id = params.get('source_id')
    return kind && id ? { kind: kind === 'session' ? 'session' : 'scenario', id } : { kind: 'scenario', id: '' }
  })
  const [config, setConfig] = useState(null)
  // ?phase_plan= preselects the plan (the paired EW/NS scenario links to the two-phase plan)
  // until the user edits a field or a saved run supplies its own config.
  const cfg = useMemo(() => {
    if (config) return config
    return phasePlanFromUrl ? { ...defaults, phase_plan: phasePlanFromUrl } : defaults
  }, [config, defaults, phasePlanFromUrl])

  const [result, setResult] = useState(null)
  const [running, setRunning] = useState(false)
  const [runError, setRunError] = useState(null)

  // Load a saved run from ?run=
  const savedRun = useApi(() => getSignalRun(runParam), [runParam], { enabled: !!runParam && result?.runId !== runParam })
  useEffect(() => {
    if (!savedRun.data) return
    const r = normalizeRun(savedRun.data)
    setResult(r)
    if (r.run?.source_id) setSource({ kind: sourceKindOf(r.run), id: r.run.source_id })
    if (r.config && Object.keys(r.config).length) setConfig({ ...FALLBACK_CONFIG, ...defaults, ...r.config })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedRun.data])

  // Default source once lists arrive.
  useEffect(() => {
    if (source.id || runParam) return
    const sc = usableScenarios(scenariosState.data || [])
    const se = usableSessions(sessionsState.data || [])
    if (sc.length) setSource({ kind: 'scenario', id: sc[0].scenario_id })
    else if (se.length) setSource({ kind: 'session', id: se[0].session_id })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scenariosState.data, sessionsState.data])

  const setField = (k, v) => setConfig({ ...cfg, [k]: v })
  const numericErrors = useMemo(() => {
    const e = {}
    for (const g of GROUPS)
      for (const [k] of g.fields) {
        if (cfg[k] === undefined) continue
        const n = Number(cfg[k])
        if (cfg[k] === '' || !Number.isFinite(n) || n < 0) e[k] = 'Enter a number ≥ 0'
      }
    if (!e.min_green && !e.max_green && Number(cfg.min_green) > Number(cfg.max_green)) e.max_green = 'Must be ≥ min green'
    if (!e.lanes && Number(cfg.lanes) < 1) e.lanes = 'At least 1'
    if (!e.min_green && Number(cfg.min_green) <= 0) e.min_green = 'Must be > 0'
    return e
  }, [cfg])

  const run = async () => {
    if (running || !source.id || Object.keys(numericErrors).length) return
    setRunning(true)
    setRunError(null)
    try {
      const body = { ...cfg, mode: 'adaptive' }
      for (const k of Object.keys(body)) if (typeof defaults[k] === 'number' && body[k] !== '') body[k] = Number(body[k])
      const res = normalizeRun(
        await runSignalControl({ source_type: source.kind, source_id: source.id, config: body, compare_baseline: true, save: true }),
      )
      setResult(res)
      // Keep the settings that were used, so dropping ?phase_plan from the URL keeps the plan shown.
      setConfig(cfg)
      if (res.runId) setParams({ run: res.runId }, { replace: true })
      toast.success(
        `${fmtAuto(res.decisions?.length ?? 0)} decisions saved${res.runId ? ` as run ${res.runId}` : ''}. Results are below.`,
        { title: 'Signal run saved' },
      )
    } catch (err) {
      setRunError(err)
    } finally {
      setRunning(false)
    }
  }

  const extraKeys = Object.keys(defaults).filter((k) => !KNOWN.has(k) && typeof defaults[k] === 'number' && cfg[k] !== undefined)
  const runInfo = result?.run || {}
  const listsLoading = (sessionsState.loading && !sessionsState.data) || (scenariosState.loading && !scenariosState.data)

  return (
    <div className="space-y-6">
      <PageHeader
        title="Adaptive signal control"
        description="The controller gives green time by priority: queue length, density, occupancy and waiting time. Every run is compared with a fixed-time plan on the same demand."
        actions={
          <Button variant="ghost" icon={ChartGantt} to="/signal-history">
            Saved runs
          </Button>
        }
      />

      <Panel title="Set up a run" bodyClassName="p-0">
        <div className="grid xl:grid-cols-12">
          <div className="space-y-5 border-line p-5 xl:col-span-4 xl:border-r">
            {listsLoading ? (
              <SkeletonRows rows={2} avatar={false} />
            ) : sessionsState.error && scenariosState.error ? (
              <ErrorNotice error={scenariosState.error} onRetry={() => { sessionsState.reload(); scenariosState.reload() }} />
            ) : (
              <SourcePicker
                sessions={sessionsState.data || []}
                scenarios={scenariosState.data || []}
                value={source}
                onChange={setSource}
                label="Traffic data"
                idPrefix="signal-src"
              />
            )}
            <Field label="Phase plan" hint={cfg.phase_plan === 'two_phase' ? 'North+South share one green, then East+West.' : 'Each approach gets its own exclusive green.'}>
              <Segmented
                ariaLabel="Phase plan"
                value={cfg.phase_plan || 'four_phase'}
                onChange={(v) => setField('phase_plan', v)}
                options={[
                  { value: 'four_phase', label: 'Four-phase' },
                  { value: 'two_phase', label: 'Two-phase' },
                ]}
              />
            </Field>
            {runError && <ErrorNotice error={runError} title="Run failed" />}
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="go" size="lg" icon={Play} onClick={run} loading={running} disabled={!source.id || Object.keys(numericErrors).length > 0}>
                {running ? 'Running controller' : 'Run controller'}
              </Button>
              <Button
                variant="ghost"
                icon={RotateCcw}
                onClick={() => {
                  setConfig(null)
                  if (phasePlanFromUrl) {
                    const next = new URLSearchParams(params)
                    next.delete('phase_plan')
                    setParams(next, { replace: true })
                  }
                }}
                disabled={!config}
              >
                Reset to defaults
              </Button>
            </div>
            <p className="text-[0.78rem] text-faint">
              {defaultsState.error ? 'Defaults could not be loaded from the server; using the built-in values. ' : ''}
              Runs are saved and also simulated with a fixed-time plan for comparison.
            </p>
          </div>

          <div className="p-5 xl:col-span-8">
            <div className="grid gap-x-6 gap-y-5 md:grid-cols-2">
              {GROUPS.map((g) => (
                <fieldset key={g.title} className="min-w-0">
                  <legend className="mb-2.5 text-[0.84rem] font-semibold text-slate-200">{g.title}</legend>
                  <div className="grid grid-cols-2 gap-3">
                    {g.fields
                      .filter(([k]) => cfg[k] !== undefined)
                      .map(([k, label, unit]) => (
                        <label key={k} className="min-w-0" title={descriptions[k] || undefined}>
                          <span className="mb-1 flex items-baseline justify-between gap-2 text-[0.78rem] text-muted">
                            <span className="truncate">{label}</span>
                            {unit && <span className="shrink-0 text-faint">{unit}</span>}
                          </span>
                          <Input
                            type="number"
                            step="any"
                            min="0"
                            value={cfg[k]}
                            onChange={(e) => setField(k, e.target.value)}
                            className={clsx('py-1.5', numericErrors[k] && 'border-red-500/60')}
                            aria-invalid={!!numericErrors[k]}
                          />
                          {numericErrors[k] ? (
                            <span className="mt-0.5 block text-[0.72rem] text-red-300">{numericErrors[k]}</span>
                          ) : descriptions[k] ? (
                            <span className="mt-0.5 line-clamp-2 block text-[0.72rem] leading-snug text-faint">{descriptions[k]}</span>
                          ) : null}
                        </label>
                      ))}
                  </div>
                </fieldset>
              ))}
              {extraKeys.length > 0 && (
                <fieldset className="min-w-0">
                  <legend className="mb-2.5 text-[0.84rem] font-semibold text-slate-200">Other</legend>
                  <div className="grid grid-cols-2 gap-3">
                    {extraKeys.map((k) => (
                      <label key={k} className="min-w-0" title={descriptions[k] || undefined}>
                        <span className="mb-1 block truncate text-[0.78rem] text-muted">{humanize(k)}</span>
                        <Input type="number" step="any" value={cfg[k]} onChange={(e) => setField(k, e.target.value)} className="py-1.5" />
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
            </div>
          </div>
        </div>
      </Panel>

      {savedRun.loading && !result && (
        <div className="panel space-y-3 px-5 py-4" role="status" aria-live="polite">
          <span className="sr-only">Loading saved run…</span>
          <Skeleton className="h-5 w-56" />
          <Skeleton className="h-3 w-80 max-w-full" />
        </div>
      )}
      {savedRun.error && !result && (
        <ErrorNotice
          error={savedRun.error.status === 404 ? `Run ${runParam} was not found. It may have been deleted.` : savedRun.error}
          onRetry={savedRun.error.status === 404 ? undefined : savedRun.reload}
        />
      )}

      {result ? (
        <>
          <div className="panel flex flex-wrap items-center gap-x-6 gap-y-3 px-5 py-3.5">
            <div className="flex items-center gap-3">
              <span className="grid h-9 w-9 place-items-center rounded-md bg-go/15 text-green-400">
                <TrafficLightIcon size={18} />
              </span>
              <div>
                <div className="font-display text-[1.05rem] font-semibold text-ink">{runInfo.source_name || runInfo.source_id || 'Signal run'}</div>
                <div className="text-[0.78rem] text-muted">
                  {result.runId || 'unsaved'}
                  {runInfo.created_at ? `, ${fmtDateTime(runInfo.created_at)}` : ''}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap gap-x-5 gap-y-1 text-[0.8rem] text-muted">
              <span>
                {humanize(result.config?.phase_plan || runInfo.config?.phase_plan || 'four_phase')} plan
              </span>
              <span>
                {fmtTime(result.start || runInfo.start_ts)} to {fmtTime(result.end || runInfo.end_ts)}
              </span>
              <span>{result.records.length ? `${result.records.length} input records` : null}</span>
              {(runInfo.decision_hash || result.decision_hash) && (
                <span title="SHA-256 of the decision list: identical inputs give an identical hash">
                  Hash {(runInfo.decision_hash || result.decision_hash).slice(0, 12)}
                </span>
              )}
            </div>
            <div className="ml-auto flex gap-2">
              <Button variant="ghost" size="sm" icon={ChartGantt} to={result.runId ? `/signal-history?run=${result.runId}` : '/signal-history'}>
                In history
              </Button>
              <Button variant="primary" icon={Box} to={result.runId ? `/simulation/${result.runId}` : '/simulation'} disabled={!result.runId}>
                Open in 3D simulation
              </Button>
            </div>
          </div>
          <SignalResults result={result} />
        </>
      ) : (
        !runParam && (
          <Panel>
            <EmptyState icon={TrafficLightIcon} title="No run yet" className="py-14">
              Choose traffic data and run the controller. You will see each green decision with its reason, queues over time, green time per
              approach and the improvement over fixed-time signals.
            </EmptyState>
          </Panel>
        )
      )}
    </div>
  )
}
