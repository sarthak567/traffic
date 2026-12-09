// 3D simulation page (docs/SPEC.md §11).
//
// The page only orchestrates the simulation module:
//   * it loads a saved signal run (simApi.getRun) and normalises it with
//     buildRunModel(), which is the deterministic input of the engine,
//   * it owns a Playback clock (r3f drives the frame loop inside the Canvas),
//   * React state follows playback.subscribe() through useSyncExternalStore,
//     so the HUD updates ~10×/s while the 3D scene reads the engine per frame.
// No signal is decided here: lamps and demand come from the stored run.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import clsx from 'clsx'
import {
  Box,
  Camera,
  ChartGantt,
  ChevronLeft,
  ChevronRight,
  Cctv,
  FileSpreadsheet,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ServerOff,
  Tags,
  TriangleAlert,
} from 'lucide-react'
import { useAction, useApi, useDocumentTitle } from '../lib/hooks'
import { fmtAuto, fmtDateTime, fmtRelative, fmtShortDateTime, fmtSignedPct, humanize } from '../lib/format'
import { scenarioName, sessionName } from '../lib/data'
import { usableScenarios, usableSessions } from '../components/SourcePicker'
import { TrafficLightIcon } from '../components/icons'
import {
  Button,
  EmptyState,
  ErrorNotice,
  Field,
  Loading,
  PageHeader,
  Panel,
  Segmented,
  Select,
  Spinner,
} from '../components/ui'
import { buildRunModel, formatDuration, formatTs, parseTs } from '../simulation/runModel'
import { Playback, SPEEDS } from '../simulation/playback'
import { deriveHud } from '../simulation/hud'
import { simApi } from '../simulation/simApi'
import { compareWithScene, normalizeRunState } from '../simulation/authoritative'
import { SIGNAL_COLORS } from '../simulation/colors'
import IntersectionScene, { CAMERA_PRESETS } from '../simulation/IntersectionScene'
import SourceVideoPanel from '../simulation/SourceVideoPanel'
import { ApproachStatePanel, AuthoritativeStatePanel, DecisionCard, PhaseCard, SyncPanel } from '../simulation/HudPanels'
import { Button as SimButton, DirName, Panel as SimPanel, PhaseStatePill, phaseLabel } from '../simulation/ui'

// ---------------------------------------------------------------------------
// Constants / small helpers
// ---------------------------------------------------------------------------

// Stable fallbacks for useSyncExternalStore while no run is loaded (a changing
// subscribe/getSnapshot identity would make React loop).
const EMPTY_SNAPSHOT = Object.freeze({
  version: 0,
  time: 0,
  engineTime: 0,
  playing: false,
  speed: 1,
  atStart: true,
  ended: false,
})
const NOOP_SUBSCRIBE = () => () => {}
const getEmptySnapshot = () => EMPTY_SNAPSHOT

const SYNC_BADGE = {
  ok: ['IN SYNC', 'text-emerald-300 border-emerald-500/40 bg-emerald-500/10'],
  adjusting: ['SYNC · FILLING', 'text-amber-200 border-amber-500/40 bg-amber-500/10'],
  mismatch: ['SYNC MISMATCH', 'text-red-300 border-red-500/40 bg-red-500/10'],
}

// Compact camera labels for narrow viewports (CAMERA_PRESETS keeps the long ones).
const CAMERA_SHORT = { iso: 'Iso', top: 'Top', street: 'Street', overview: 'Wide' }

const SOURCE_LABELS = {
  video_generated: 'Video session',
  session: 'Video session',
  scenario: 'Scenario file',
  generated: 'Synthetic scenario',
  manual: 'Uploaded scenario',
  combined: 'Combined videos',
  api: 'API records',
}

const isOffline = (err) => !!err && (err.offline === true || err.status === 0)

const sourceLabel = (value) => SOURCE_LABELS[value] || (value ? humanize(value) : '—')

function runOptionLabel(r) {
  if (!r) return ''
  const name = r.source_name || r.source_id || r.run_id
  const when = r.created_at ? fmtShortDateTime(r.created_at) : ''
  return [name, when].filter(Boolean).join(' · ')
}

function avgWaitOf(r) {
  const v = r?.metrics?.avg_wait_s
  return Number.isFinite(Number(v)) ? Number(v) : null
}

function Fact({ label, value, mono = false, title }) {
  return (
    <div className="min-w-0">
      <dt className="text-[0.7rem] font-medium uppercase tracking-[0.08em] text-faint">{label}</dt>
      <dd className={clsx('truncate text-[0.86rem] text-slate-200', mono && 'font-mono text-[0.8rem]')} title={title || (typeof value === 'string' ? value : undefined)}>
        {value ?? '—'}
      </dd>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Backend offline card
// ---------------------------------------------------------------------------

function OfflinePanel({ error, onRetry, className }) {
  return (
    <section className={clsx('panel px-5 py-4', className)} role="alert">
      <div className="flex flex-wrap items-start gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-red-500/30 bg-red-500/10 text-red-300">
          <ServerOff size={17} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="font-display text-[1.05rem] font-semibold text-ink">Backend offline</h2>
          <p className="mt-0.5 text-[0.9rem] text-muted">
            {error?.message || 'The simulation page reads every measurement and decision from the API server.'}
          </p>
          <p className="mt-2 text-[0.82rem] text-faint">Start it from the repository root, then retry:</p>
          <code className="mt-1 block w-fit max-w-full overflow-x-auto rounded-md border border-line bg-slate-950/60 px-2.5 py-1.5 font-mono text-[0.78rem] text-slate-300">
            .venv\Scripts\python -m uvicorn backend.app.main:app --port 8000
          </code>
        </div>
        <Button size="sm" variant="secondary" icon={RefreshCw} onClick={onRetry} className="ml-auto">
          Retry
        </Button>
      </div>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Run picker (header)
// ---------------------------------------------------------------------------

function RunPicker({ runs, value, onChange, onReload, loading, error, showReload = true }) {
  const list = runs || []
  const missing = !!value && !list.some((r) => r.run_id === value)
  return (
    <div className="flex items-center gap-1.5">
      <Select
        aria-label="Saved signal run"
        className="h-9 w-[270px] max-w-[60vw] py-1.5 text-[0.86rem]"
        value={value || ''}
        onChange={(e) => e.target.value && onChange(e.target.value)}
        disabled={!list.length && !missing}
        title={error ? `Runs could not be loaded: ${error.message}` : 'Saved signal runs, newest first'}
      >
        {!value && <option value="">Select a run…</option>}
        {missing && <option value={value}>{value} (current)</option>}
        {list.map((r) => (
          <option key={r.run_id} value={r.run_id}>
            {runOptionLabel(r)}
          </option>
        ))}
      </Select>
      {showReload && (
        <Button
          size="icon"
          variant="ghost"
          icon={RefreshCw}
          onClick={onReload}
          loading={loading}
          aria-label="Refresh run list"
          title="Refresh run list"
          className="h-9 w-9"
        />
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 3D viewport with HUD overlay + camera controls
// ---------------------------------------------------------------------------

function Viewport({ playback, snapshot, hud, model, cameraPreset, onCameraPreset, showLabels, onToggleLabels }) {
  const sync = hud.sync
  const [syncLabel, syncClass] = SYNC_BADGE[sync.status] || SYNC_BADGE.ok
  const maxScale = hud.perDir.reduce((m, d) => Math.max(m, d.scale || 1), 1)
  const clock = model.startMs ? formatTs(model.timestampAt(hud.t)) : '—'
  const phase = hud.timeline?.phase
    ? phaseLabel(hud.timeline.phase)
    : hud.timeline?.phaseState === 'all_red'
      ? 'All-red clearance'
      : 'No phase'

  return (
    <div className="relative overflow-hidden rounded-xl border border-slate-700/50 bg-[#0b1220] shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]">
      <div className="relative h-[58vh] min-h-[400px] max-h-[760px] w-full">
        <IntersectionScene playback={playback} perDir={hud.perDir} cameraPreset={cameraPreset} showLabels={showLabels} />

        {/* clock + run identity */}
        <div className="pointer-events-none absolute left-3 top-3 z-10 flex max-w-[calc(100%-1.5rem)] flex-col gap-1.5">
          <div className="rounded-lg border border-slate-700/60 bg-slate-950/80 px-3 py-2 shadow-lg backdrop-blur-sm">
            <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-400">
              <span
                className={clsx('h-1.5 w-1.5 rounded-full', snapshot.playing ? 'bg-emerald-400' : snapshot.ended ? 'bg-sky-400' : 'bg-slate-500')}
                style={snapshot.playing ? { boxShadow: '0 0 8px #34d399' } : undefined}
              />
              {snapshot.playing ? 'Playing' : snapshot.ended ? 'Finished' : 'Paused'}
              <span className="hidden text-slate-600 sm:inline">·</span>
              <span className="hidden max-w-[150px] truncate font-mono normal-case tracking-normal text-slate-500 sm:inline" title={model.runId || 'run'}>
                {model.runId || 'run'}
              </span>
            </div>
            <div className="mt-1 font-mono text-[15px] font-semibold tabular-nums text-white">{clock}</div>
            <div className="text-[11px] tabular-nums text-slate-400">
              t = {hud.t.toFixed(1)} s · {formatDuration(hud.t)} / {formatDuration(model.duration)}
            </div>
          </div>
        </div>

        {/* camera presets + label toggle */}
        <div className="absolute right-3 top-3 z-10 flex max-w-[calc(100%-1.5rem)] flex-col items-end gap-1.5">
          <div className="pointer-events-auto flex flex-wrap items-center justify-end gap-0.5 rounded-lg border border-slate-700/60 bg-slate-950/80 p-1 shadow-lg backdrop-blur-sm">
            <Camera size={13} className="ml-1 mr-0.5 text-slate-500" aria-hidden />
            {Object.entries(CAMERA_PRESETS).map(([key, preset]) => (
              <SimButton
                key={key}
                variant="ghost"
                active={cameraPreset.name === key}
                onClick={() => onCameraPreset(key)}
                className="px-2 py-1 text-[11px]"
                title={`${preset.label} camera`}
                aria-label={`${preset.label} camera`}
              >
                <span className="hidden md:inline">{preset.label}</span>
                <span className="md:hidden">{CAMERA_SHORT[key] || preset.label}</span>
              </SimButton>
            ))}
          </div>
          <div className="pointer-events-auto">
            <SimButton
              variant="default"
              active={showLabels}
              onClick={onToggleLabels}
              className="bg-slate-950/80 px-2 py-1 text-[11px] backdrop-blur-sm"
              title="Show the per-approach labels in the scene"
            >
              <Tags size={12} aria-hidden />
              Labels {showLabels ? 'on' : 'off'}
            </SimButton>
          </div>
        </div>

        {/* HUD strip: phase + per-approach lamp/count + visualisation scale */}
        <div className="pointer-events-none absolute inset-x-3 bottom-3 z-10 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-lg border border-slate-700/50 bg-slate-950/80 px-2.5 py-1.5 text-[11px] text-slate-300 backdrop-blur-sm">
          <span className="flex items-center gap-1.5">
            <span className="font-semibold text-slate-100">{phase}</span>
            <PhaseStatePill state={hud.timeline?.phaseState} />
          </span>
          {hud.timeline?.remaining != null && (
            <span className="tabular-nums text-slate-400">{Math.max(0, Math.round(hud.timeline.remaining))} s left</span>
          )}
          <span className="h-3.5 w-px bg-slate-700" />
          {hud.perDir.map((d) => (
            <span
              key={d.dir}
              className="inline-flex items-center gap-1 rounded bg-slate-900/80 px-1.5 py-0.5"
              title={`${d.dir}: ${d.signal} · backend queue ${d.queueOrRecord != null ? d.queueOrRecord : 'unknown'} vehicle(s) · ${d.rendered} three.js model(s)${d.scale > 1 ? ` (1 model = ${d.scale} vehicles)` : ''}`}
            >
              <DirName dir={d.dir} short className="text-[10px]" />
              <span className="font-semibold tabular-nums text-slate-100">{d.queueOrRecord != null ? Math.round(d.queueOrRecord) : '—'}</span>
              <span className="tabular-nums text-[9px] text-slate-500">{d.rendered} mdl</span>
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{ background: SIGNAL_COLORS[d.signal] || '#94a3b8', boxShadow: `0 0 6px ${SIGNAL_COLORS[d.signal] || '#94a3b8'}` }}
                title={`${d.dir}: ${d.signal}`}
              />
            </span>
          ))}
          <span className="ml-auto flex items-center gap-2">
            <span className="text-slate-500">{maxScale > 1 ? `1 model = ${maxScale} vehicles` : '1 model = 1 vehicle'}</span>
            <span className={clsx('rounded border px-1.5 py-0.5 text-[10px] font-bold tracking-wide', syncClass)}>{syncLabel}</span>
          </span>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Playback controls
// ---------------------------------------------------------------------------

function PlaybackBar({ playback, snapshot, model, hud, onProbe }) {
  const decisions = model.decisions
  const index = hud.decisionIndex
  const playLabel = snapshot.playing ? 'Pause' : snapshot.ended ? 'Replay' : snapshot.atStart ? 'Start' : 'Resume'

  // Every transport action that changes the instant also asks the backend for
  // the authoritative state of that instant (scrub is debounced).
  const jumpPrev = () => {
    const t = playback.time
    let prev = 0
    for (const d of decisions) {
      if (d.t < t - 0.3) prev = d.t
      else break
    }
    playback.seek(prev)
    onProbe?.()
  }
  const jumpNext = () => {
    const t = playback.time
    const next = decisions.find((d) => d.t > t + 0.3)
    if (next) playback.seek(next.t)
    onProbe?.()
  }

  return (
    <SimPanel bodyClassName="px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
        <SimButton
          variant="primary"
          onClick={() => {
            playback.toggle()
            if (!playback.playing) onProbe?.()
          }}
          className="min-w-[94px]"
        >
          {snapshot.playing ? <Pause size={14} aria-hidden /> : <Play size={14} aria-hidden />}
          {playLabel}
        </SimButton>
        <SimButton
          onClick={() => {
            playback.reset()
            onProbe?.()
          }}
          disabled={snapshot.atStart && !snapshot.playing}
          title="Stop and return to t = 0"
        >
          <RotateCcw size={14} aria-hidden />
          Reset
        </SimButton>

        <div className="flex items-center gap-0.5 rounded-lg border border-slate-700/60 bg-slate-950/40 px-0.5">
          <SimButton
            variant="ghost"
            onClick={jumpPrev}
            disabled={!decisions.length || snapshot.time <= 0}
            title="Jump to the previous controller decision"
            aria-label="Previous controller decision"
            className="px-1.5"
          >
            <ChevronLeft size={15} aria-hidden />
          </SimButton>
          <span className="min-w-[68px] px-1 text-center text-[11px] tabular-nums text-slate-400" title="Current decision index">
            {index >= 0 ? index + 1 : 0} / {decisions.length}
          </span>
          <SimButton
            variant="ghost"
            onClick={jumpNext}
            disabled={!decisions.length || snapshot.ended}
            title="Jump to the next controller decision"
            aria-label="Next controller decision"
            className="px-1.5"
          >
            <ChevronRight size={15} aria-hidden />
          </SimButton>
        </div>

        <div className="ml-1 flex items-baseline gap-1 tabular-nums">
          <span className="font-mono text-[15px] font-semibold text-white">{formatDuration(snapshot.time)}</span>
          <span className="text-[11px] text-slate-500">/ {formatDuration(model.duration)}</span>
        </div>

        <div className="ml-auto flex items-center gap-0.5">
          <span className="mr-1 text-[10px] font-medium uppercase tracking-[0.08em] text-slate-500">Speed</span>
          {SPEEDS.map((s) => (
            <SimButton key={s} variant="ghost" active={snapshot.speed === s} onClick={() => playback.setSpeed(s)} className="px-1.5 py-0.5 text-[11px] tabular-nums" title={`Play at ${s}× speed`}>
              {s}×
            </SimButton>
          ))}
        </div>
      </div>

      <div className="mt-1.5">
        <input
          type="range"
          className="range"
          min={0}
          max={model.duration}
          step={0.1}
          value={Math.min(snapshot.time, model.duration)}
          onChange={(e) => {
            playback.seek(Number(e.target.value))
            onProbe?.(220)
          }}
          onPointerUp={() => onProbe?.()}
          aria-label="Seek through the simulation"
        />
      </div>

      <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500">
        <span>Space: play/pause · ←/→: seek 5 s · Home: start</span>
        <span className="tabular-nums">
          {hud.timeline ? `controller sample t = ${Math.round(hud.timeline.t)} s` : 'no controller timeline in this run'}
        </span>
      </div>
    </SimPanel>
  )
}

// ---------------------------------------------------------------------------
// Landing: choose an existing run or run the controller on a new source
// ---------------------------------------------------------------------------

function NewRunPanel({ sessions, scenarios, loading, error, onRetry, onOpenRun }) {
  const [kind, setKind] = useState('scenario')
  const [picked, setPicked] = useState('')
  const action = useAction((type, id) => simApi.runController(type, id))

  const sessionList = useMemo(() => usableSessions(sessions || []), [sessions])
  const scenarioList = useMemo(() => usableScenarios(scenarios || []), [scenarios])
  const list = kind === 'session' ? sessionList : scenarioList
  const idKey = kind === 'session' ? 'session_id' : 'scenario_id'
  const value = list.some((it) => it[idKey] === picked) ? picked : list[0]?.[idKey] || ''

  const submit = async () => {
    if (!value) return
    const res = await action.run(kind, value)
    if (!res) return
    const runId = res?.run?.run_id ?? res?.run_id ?? (typeof res?.run === 'string' ? res.run : null)
    if (!runId) {
      action.setError(new Error('The controller response did not contain a run id.'))
      return
    }
    onOpenRun(runId)
  }

  return (
    <Panel
      title="Start a new simulation"
      subtitle="Run the adaptive controller on a recorded source, save the run, then replay it in 3D."
      actions={<Button size="sm" variant="ghost" icon={TrafficLightIcon} to="/signal">Adaptive control</Button>}
    >
      <div className="space-y-4">
        <Segmented
          ariaLabel="Source type"
          value={kind}
          onChange={(k) => {
            setKind(k)
            setPicked('')
            action.setError(null)
          }}
          options={[
            { value: 'session', label: 'Video session', icon: Cctv },
            { value: 'scenario', label: 'Scenario file', icon: FileSpreadsheet },
          ]}
        />

        {loading ? (
          <Loading label="Loading sources…" className="py-2" />
        ) : error ? (
          <ErrorNotice error={error} onRetry={onRetry} compact />
        ) : (
          <Field
            label={kind === 'session' ? 'Completed video session' : 'Scenario'}
            htmlFor="sim-source"
            hint={
              kind === 'session'
                ? 'Only sessions that finished processing can drive the controller.'
                : 'Scenarios that passed validation, including generated and combined ones.'
            }
          >
            <Select id="sim-source" value={value} onChange={(e) => setPicked(e.target.value)} disabled={!list.length}>
              {!list.length && <option value="">{kind === 'session' ? 'No completed sessions yet' : 'No valid scenarios yet'}</option>}
              {list.map((it) => (
                <option key={it[idKey]} value={it[idKey]}>
                  {kind === 'session'
                    ? `${sessionName(it)} · ${fmtShortDateTime(it.created_at)}${it.mode === 'single_approach' && it.direction ? ` · ${it.direction}` : ''}`
                    : `${scenarioName(it)} · ${humanize(it.source_type || 'scenario')}${it.record_count != null ? ` · ${fmtAuto(it.record_count)} records` : ''}`}
                </option>
              ))}
            </Select>
          </Field>
        )}

        {!loading && !error && !list.length && (
          <p className="rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2 text-[0.82rem] text-amber-200/90">
            {kind === 'session' ? (
              <>
                No finished video sessions yet — <Link to="/monitor" className="underline underline-offset-2 hover:text-amber-100">analyse a video</Link> first.
              </>
            ) : (
              <>
                No valid scenario files yet — <Link to="/scenarios" className="underline underline-offset-2 hover:text-amber-100">upload or generate one</Link> first.
              </>
            )}
          </p>
        )}

        <div className="flex items-start gap-2 rounded-lg border border-line bg-slate-950/40 px-3 py-2 text-[0.82rem] leading-snug text-muted">
          <TriangleAlert size={14} className="mt-0.5 shrink-0 text-faint" aria-hidden />
          <span>
            The run is computed exactly like on the{' '}
            <Link to="/signal" className="text-slate-300 underline underline-offset-2 hover:text-white">
              Adaptive control
            </Link>{' '}
            page (adaptive controller plus fixed-time baseline) and stored, so this replay is reproducible.
          </span>
        </div>

        <Button variant="go" icon={Play} loading={action.pending} disabled={!value || !!error} onClick={submit}>
          Run controller &amp; open 3D
        </Button>

        {action.error && <ErrorNotice error={action.error} compact />}
      </div>
    </Panel>
  )
}

function SavedRunsPanel({ runs, loading, error, onRetry, onOpen }) {
  const list = runs || []
  return (
    <Panel
      title="Saved runs"
      subtitle={list.length ? `${list.length} run${list.length === 1 ? '' : 's'} · newest first` : 'Every controller run can be replayed in 3D.'}
      actions={<Button size="icon" variant="ghost" icon={RefreshCw} onClick={onRetry} aria-label="Refresh runs" title="Refresh runs" />}
      bodyClassName="p-2"
    >
      {loading && !runs ? (
        <Loading label="Loading runs…" className="px-3" />
      ) : error ? (
        <div className="p-1">
          <ErrorNotice error={error} onRetry={onRetry} />
        </div>
      ) : list.length ? (
        <ul className="max-h-[460px] space-y-0.5 overflow-y-auto pr-1">
          {list.map((r) => {
            const wait = avgWaitOf(r)
            const imp = r.improvement?.avg_wait_pct
            return (
              <li key={r.run_id}>
                <button
                  type="button"
                  onClick={() => onOpen(r.run_id)}
                  className="flex w-full items-start gap-3 rounded-lg px-2.5 py-2.5 text-left transition-colors hover:bg-slate-800/50"
                >
                  <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-md border border-line bg-slate-950/40 text-muted">
                    {r.source_type === 'video_generated' || r.source_type === 'session' ? <Cctv size={15} /> : <FileSpreadsheet size={15} />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[0.9rem] font-medium text-ink">{r.source_name || r.source_id || r.run_id}</span>
                    <span className="block truncate text-[0.75rem] text-muted">
                      {r.run_id} · {fmtRelative(r.created_at)}
                    </span>
                    <span className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[0.75rem] tabular-nums">
                      <span className="text-faint">{humanize(r.mode || 'adaptive')}</span>
                      {r.num_decisions != null && <span className="text-faint">{fmtAuto(r.num_decisions)} decisions</span>}
                      {wait != null && <span className="text-slate-300">{fmtAuto(wait)} s avg wait</span>}
                      {imp != null && (
                        <span className={imp > 0 ? 'text-green-400' : imp < 0 ? 'text-red-400' : 'text-slate-400'}>{fmtSignedPct(imp)}</span>
                      )}
                    </span>
                  </span>
                  <Play size={13} className="mt-1.5 shrink-0 text-faint" aria-hidden />
                </button>
              </li>
            )
          })}
        </ul>
      ) : (
        <EmptyState
          icon={Box}
          title="No signal runs yet"
          action={
            <Button variant="primary" icon={TrafficLightIcon} to="/signal">
              Run adaptive control
            </Button>
          }
        >
          A run is created by the adaptive controller (or by the panel on the left). Once saved, its signal timeline drives the 3D replay here.
        </EmptyState>
      )}
    </Panel>
  )
}

function LandingView() {
  useDocumentTitle('3D simulation')
  const navigate = useNavigate()
  const runsState = useApi(() => simApi.listRuns(), [])
  const sessionsState = useApi(() => simApi.listSessions(), [])
  const scenariosState = useApi(() => simApi.listScenarios(), [])
  const sourcesError = sessionsState.error || scenariosState.error
  const offline = isOffline(runsState.error) || isOffline(sourcesError)

  const openRun = useCallback((id) => navigate(`/simulation/${encodeURIComponent(id)}`), [navigate])
  const reloadAll = useCallback(() => {
    runsState.reload()
    sessionsState.reload()
    scenariosState.reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runsState.reload, sessionsState.reload, scenariosState.reload])

  return (
    <div className="space-y-4">
      <PageHeader
        title="3D intersection simulation"
        description="Replay a saved adaptive-control run on a four-way junction, or run the controller on a video session or scenario and open its simulation straight away."
        actions={
          <Button variant="secondary" icon={ChartGantt} to="/signal-history">
            Signal history
          </Button>
        }
      />

      {offline ? (
        <OfflinePanel error={isOffline(runsState.error) ? runsState.error : sourcesError} onRetry={reloadAll} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]">
          <NewRunPanel
            sessions={sessionsState.data}
            scenarios={scenariosState.data}
            loading={sessionsState.loading || scenariosState.loading}
            error={sourcesError}
            onRetry={reloadAll}
            onOpenRun={openRun}
          />
          <SavedRunsPanel
            runs={runsState.data}
            loading={runsState.loading}
            error={runsState.error}
            onRetry={reloadAll}
            onOpen={openRun}
          />
        </div>
      )}

      <Panel title="How the replay works" subtitle="SPEC §11 — the simulation never decides signals">
        <div className="grid gap-4 text-[0.86rem] leading-relaxed text-muted sm:grid-cols-2 lg:grid-cols-4">
          <p>
            <span className="mb-1 block text-[0.78rem] font-medium uppercase tracking-[0.06em] text-slate-400">Signals</span>
            Every lamp follows the run&apos;s stored signal history at the current sim time; the controller is the only decision maker.
          </p>
          <p>
            <span className="mb-1 block text-[0.78rem] font-medium uppercase tracking-[0.06em] text-slate-400">Backend state</span>
            Queue, waiting time, priority, phase and remaining are read from the run&apos;s stored per-second timeline, per approach, and the
            total is their sum — no queue, priority or schedule is recomputed. The page can also query the backend for one instant to
            cross-check.
          </p>
          <p>
            <span className="mb-1 block text-[0.78rem] font-medium uppercase tracking-[0.06em] text-slate-400">Models vs queue</span>
            Each approach card prints <span className="font-mono text-slate-300">rendered N of M</span>: N three.js models (hard cap 14) for a
            backend queue of M vehicles, so 14 models is never read as a 14-vehicle queue.
          </p>
          <p>
            <span className="mb-1 block text-[0.78rem] font-medium uppercase tracking-[0.06em] text-slate-400">Determinism</span>
            A fixed 0.1 s step with a seeded micro-simulation means the same run always replays identically — seeking back and forth changes nothing.
          </p>
        </div>
      </Panel>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Run view: 3D scene + HUD panels + transport controls
// ---------------------------------------------------------------------------

function RunView({ runId }) {
  useDocumentTitle('3D simulation')
  const navigate = useNavigate()
  const runState = useApi(() => simApi.getRun(runId), [runId])
  const runsState = useApi(() => simApi.listRuns(), [runId])

  // ---- run -> deterministic model -> playback clock -----------------------
  const { model, buildError } = useMemo(() => {
    if (!runState.data) return { model: null, buildError: null }
    try {
      return { model: buildRunModel(runState.data), buildError: null }
    } catch (err) {
      return { model: null, buildError: err instanceof Error ? err : new Error(String(err)) }
    }
  }, [runState.data])

  const playback = useMemo(() => (model ? new Playback(model) : null), [model])
  useEffect(() => () => playback?.dispose(), [playback])

  const snapshot = useSyncExternalStore(
    playback ? playback.subscribe : NOOP_SUBSCRIBE,
    playback ? playback.getSnapshot : getEmptySnapshot,
    playback ? playback.getSnapshot : getEmptySnapshot,
  )
  const hud = useMemo(() => (model && playback ? deriveHud(model, playback.engine) : null), [model, playback, snapshot])

  // ---- source video (only for runs computed from a recorded session) ------
  const isVideoRun = model?.sourceType === 'video_generated'
  const sessionState = useApi(() => simApi.getSession(model?.sourceId), [model?.sourceId], {
    enabled: isVideoRun && !!model?.sourceId,
  })
  const [showVideo, setShowVideo] = useState(true)
  const toggleVideo = useCallback(() => setShowVideo((v) => !v), [])

  // Offset of the run's t = 0 (first record) inside the footage, so the player
  // can follow the simulation clock instead of its own timeline.
  const videoOffsetSeconds = useMemo(() => {
    const session = sessionState.data
    if (!model || !session) return 0
    const started = parseTs(session.recording_start ?? session.start_time)
    if (started == null || !Number.isFinite(model.startMs)) return 0
    return (model.startMs - started) / 1000
  }, [model, sessionState.data])

  // ---- authoritative state probes (GET /api/signal-runs/{id}/state?t=…) ----
  // A probe captures the instant AND what the scene draws at that instant, so
  // the comparison can never mix two different times. Probes are clamped to the
  // run's own stored timeline: the endpoint answers from that timeline and
  // rejects anything outside it (422).
  const timelineRange = useMemo(() => {
    const tl = model?.timeline
    if (!tl || !tl.length) return null
    return { first: tl[0].t, last: tl[tl.length - 1].t }
  }, [model])
  const [probe, setProbe] = useState(() => ({ t: 0, seq: 0, scene: null }))
  const probeTimer = useRef(null)
  const takeProbe = useCallback(() => {
    if (!playback || !model) return
    const scene = deriveHud(model, playback.engine)
    const rounded = Math.round(scene.t * 100) / 100
    const t = timelineRange ? Math.min(Math.max(rounded, timelineRange.first), timelineRange.last) : rounded
    const sameInstant = Math.abs(scene.t - t) < 0.05
    setProbe((prev) => ({
      t,
      seq: prev.seq + 1,
      // Only compare when the scene really is at the probed instant.
      scene: sameInstant
        ? {
            t: scene.t,
            perDir: scene.perDir.map((d) => ({ dir: d.dir, rendered: d.rendered, scale: d.scale, signal: d.signal, count: d.count })),
          }
        : null,
    }))
  }, [playback, model, timelineRange])
  const requestProbe = useCallback(
    (delay = 0) => {
      if (probeTimer.current) {
        clearTimeout(probeTimer.current)
        probeTimer.current = null
      }
      if (delay > 0) probeTimer.current = setTimeout(() => {
        probeTimer.current = null
        takeProbe()
      }, delay)
      else takeProbe()
    },
    [takeProbe],
  )
  useEffect(
    () => () => {
      if (probeTimer.current) clearTimeout(probeTimer.current)
    },
    [],
  )

  const [authState, setAuthState] = useState({ status: 'idle', probe: null, data: null, error: null })
  useEffect(() => {
    if (!probe.seq) return undefined
    const controller = new AbortController()
    let alive = true
    setAuthState({ status: 'loading', probe, data: null, error: null })
    simApi
      .getRunState(runId, probe.t, controller.signal)
      .then((data) => {
        if (alive) setAuthState({ status: 'ok', probe, data, error: null })
      })
      .catch((err) => {
        if (alive && err?.name !== 'AbortError') setAuthState({ status: 'error', probe, data: null, error: err })
      })
    return () => {
      alive = false
      controller.abort()
    }
  }, [runId, probe])

  const backendState = useMemo(
    () => (authState.status === 'ok' && authState.data ? normalizeRunState(authState.data, { t: authState.probe.t }) : null),
    [authState],
  )
  const comparison = useMemo(
    () => (backendState && authState.probe?.scene ? compareWithScene(backendState, authState.probe.scene) : null),
    [backendState, authState],
  )
  const authError = authState.status === 'error' ? authState.error : null
  const probedT = backendState?.t ?? authState.probe?.t ?? null

  const [cameraPreset, setCameraPreset] = useState(() => ({ name: 'iso', nonce: 0 }))
  const [showLabels, setShowLabels] = useState(true)

  const seek = useCallback(
    (t) => {
      playback?.seek(t)
      requestProbe()
    },
    [playback, requestProbe],
  )
  const pickCamera = useCallback((name) => setCameraPreset((p) => ({ name, nonce: p.nonce + 1 })), [])
  const toggleLabels = useCallback(() => setShowLabels((v) => !v), [])

  // Keyboard transport (ignored while a form control has focus).
  useEffect(() => {
    if (!playback) return undefined
    const onKey = (e) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
      const tag = e.target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return
      if (e.code === 'Space') {
        e.preventDefault()
        playback.toggle()
        if (!playback.playing) requestProbe()
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        playback.seek(playback.time - 5)
        requestProbe()
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        playback.seek(playback.time + 5)
        requestProbe()
      } else if (e.key === 'Home') {
        e.preventDefault()
        playback.seek(0)
        requestProbe()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [playback, requestProbe])

  const openRun = useCallback((id) => navigate(`/simulation/${encodeURIComponent(id)}`), [navigate])
  const reloadRuns = useCallback(() => runsState.reload({ silent: true }), [runsState.reload])
  const reloadAll = useCallback(() => {
    runState.reload()
    runsState.reload({ silent: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runState.reload, runsState.reload])

  const runs = runsState.data || []
  const error = runState.error

  // ---- states ------------------------------------------------------------
  if (runState.loading && !runState.data) {
    return (
      <div className="space-y-4">
        <PageHeader title="3D intersection simulation" description={`Loading signal run ${runId}…`} />
        <div className="panel flex min-h-[420px] flex-col items-center justify-center gap-3 text-center">
          <Spinner size={26} />
          <div className="text-[0.95rem] text-slate-200">
            Loading signal run <span className="font-mono text-[0.9rem]">{runId}</span>
          </div>
          <div className="max-w-sm text-[0.84rem] text-muted">
            Reading measurements, decisions and the signal history, then building the deterministic replay.
          </div>
        </div>
      </div>
    )
  }

  if (error && !runState.data) {
    if (isOffline(error)) {
      return (
        <div className="space-y-4">
          <PageHeader title="3D intersection simulation" description="The replay needs the API server that stores signal runs." />
          <OfflinePanel error={error} onRetry={reloadAll} />
        </div>
      )
    }
    if (error.status === 404) {
      return (
        <div className="space-y-4">
          <PageHeader title="3D intersection simulation" description="Saved signal run replay." />
          <Panel>
            <EmptyState
              icon={Box}
              title="Run not found"
              action={
                <>
                  <Button variant="secondary" to="/simulation">
                    Choose another run
                  </Button>
                  <Button variant="primary" icon={TrafficLightIcon} to="/signal">
                    Create a run
                  </Button>
                </>
              }
            >
              No saved signal run has the id <span className="font-mono text-slate-200">{runId}</span>. It may have been deleted.
            </EmptyState>
          </Panel>
        </div>
      )
    }
    return (
      <div className="space-y-4">
        <PageHeader title="3D intersection simulation" description={`Signal run ${runId}`} />
        <ErrorNotice error={error} onRetry={runState.reload} title={`Could not load run ${runId}`} />
      </div>
    )
  }

  if (buildError) {
    return (
      <div className="space-y-4">
        <PageHeader title="3D intersection simulation" description={`Signal run ${runId}`} />
        <ErrorNotice error={buildError} onRetry={runState.reload} title="This run could not be interpreted" />
      </div>
    )
  }

  if (!model || !playback || !hud) {
    return (
      <div className="space-y-4">
        <PageHeader title="3D intersection simulation" description={`Signal run ${runId}`} />
        <Panel>
          <EmptyState icon={Box} title="Nothing to replay" action={<Button variant="secondary" to="/simulation">Choose another run</Button>}>
            The API returned no usable timeline or measurements for this run.
          </EmptyState>
        </Panel>
      </div>
    )
  }

  const run = model.run || {}
  const source = sourceLabel(model.sourceType)
  const startText = model.startMs ? formatTs(model.startMs) : '—'
  const sparseRun = !model.timeline.length || !model.records.length
  const videoVisible = isVideoRun && showVideo
  const totals = hud.totals

  return (
    <div className="space-y-4">
      <PageHeader
        title="3D intersection simulation"
        description="Lamps follow the run's signal history, vehicles follow its measurements, and the junction is driven by a fixed-step deterministic engine."
        actions={
          <>
            <RunPicker
              runs={runs}
              value={runId}
              onChange={openRun}
              onReload={reloadRuns}
              loading={runsState.loading}
              error={runsState.error}
            />
            <Button variant="secondary" icon={Plus} to="/simulation">
              New run
            </Button>
          </>
        }
      >
        <dl className="mt-4 flex flex-wrap gap-x-7 gap-y-3">
          <Fact label="Source" value={model.sourceName || run.source_name || run.source_id || '—'} title={model.sourceId || run.source_id} />
          <Fact label="Kind" value={source} />
          <Fact label="Mode" value={humanize(model.mode || 'adaptive')} />
          <Fact label="Phase plan" value={humanize(model.phasePlan || 'four_phase')} />
          <Fact label="Window" value={startText} mono />
          <Fact label="Duration" value={formatDuration(model.duration)} />
          <Fact label="Decisions" value={fmtAuto(model.decisions.length)} />
          <Fact label="Records" value={fmtAuto(model.records.length)} />
          {run.created_at && <Fact label="Saved" value={fmtDateTime(run.created_at)} />}
        </dl>
      </PageHeader>

      {sparseRun && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-4 py-2.5 text-[0.85rem] text-amber-200/90">
          <TriangleAlert size={15} className="mt-0.5 shrink-0" aria-hidden />
          <div>
            This run is missing {!model.timeline.length && 'controller timeline samples'}
            {!model.timeline.length && !model.records.length && ' and '}
            {!model.records.length && 'measurements'}, so parts of the HUD (phase, counts, sync check) stay empty.
          </div>
        </div>
      )}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_400px] 2xl:grid-cols-[minmax(0,1fr)_450px]">
        <div className="min-w-0 space-y-4">
          {/* source bar: what the two columns are, and the video toggle */}
          {isVideoRun ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-700/50 bg-slate-900/70 px-3 py-2">
              <p className="text-[0.82rem] leading-snug text-slate-400">
                <span className="font-medium text-slate-200">Left: recorded footage with detections.</span>{' '}
                <span className="font-medium text-slate-200">Right: modelled 3D positions</span> — an abstract model of the same demand, not
                a reconstruction of the footage.
              </p>
              <SimButton variant="default" active={showVideo} onClick={toggleVideo} title="Show or hide the recorded footage next to the 3D scene">
                <Cctv size={13} aria-hidden />
                Source video {showVideo ? 'on' : 'off'}
              </SimButton>
            </div>
          ) : (
            <div className="flex items-start gap-2 rounded-xl border border-slate-700/50 bg-slate-900/70 px-3 py-2 text-[0.82rem] leading-snug text-slate-400">
              <FileSpreadsheet size={14} className="mt-0.5 shrink-0 text-slate-500" aria-hidden />
              <span>
                <span className="font-medium text-slate-200">The source is a data file</span> (
                {model.sourceName || model.sourceId || '—'} · {source}), so there is no footage to show next to the 3D scene.
              </span>
            </div>
          )}

          <div className={clsx('grid gap-4', videoVisible && '2xl:grid-cols-2 2xl:items-start')}>
            {videoVisible ? (
              <SourceVideoPanel
                session={sessionState.data}
                sessionId={model.sourceId}
                loading={sessionState.loading && !sessionState.data}
                error={sessionState.error}
                offsetSeconds={videoOffsetSeconds}
                time={snapshot.time}
                playing={snapshot.playing}
                speed={snapshot.speed}
              />
            ) : null}

            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-0.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-slate-400">
                <Box size={12} className="text-slate-500" aria-hidden />
                Modelled 3D positions
                <span className="rounded border border-slate-700/60 bg-slate-800/60 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-slate-300">
                  not a reconstruction
                </span>
                <span className="ml-auto font-normal normal-case tracking-normal text-slate-500">
                  backend queue Σ {totals.queue != null ? Math.round(totals.queue) : '—'} · {totals.rendered} model
                  {totals.rendered === 1 ? '' : 's'}
                </span>
              </div>
              <Viewport
                playback={playback}
                snapshot={snapshot}
                hud={hud}
                model={model}
                cameraPreset={cameraPreset}
                onCameraPreset={pickCamera}
                showLabels={showLabels}
                onToggleLabels={toggleLabels}
              />
            </div>
          </div>

          <PlaybackBar playback={playback} snapshot={snapshot} model={model} hud={hud} onProbe={requestProbe} />
        </div>

        <aside className="min-w-0 space-y-4">
          <PhaseCard hud={hud} />
          <ApproachStatePanel hud={hud} />
          <AuthoritativeStatePanel
            runId={model.runId || runId}
            probedT={probedT}
            simT={hud.t}
            state={backendState}
            comparison={comparison}
            loading={authState.status === 'loading'}
            error={authError}
            onProbe={() => requestProbe()}
          />
          <DecisionCard hud={hud} model={model} onSeek={seek} />
          <SyncPanel hud={hud} />
        </aside>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Route entry: /simulation and /simulation/:runId
// ---------------------------------------------------------------------------

export default function SimulationPage() {
  const { runId } = useParams()
  return runId ? <RunView key={runId} runId={runId} /> : <LandingView />
}
