import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import {
  AlertTriangle,
  ArrowLeft,
  Box,
  Car,
  Clock,
  Cpu,
  Download,
  Film,
  Gauge,
  Hash,
  ScanLine,
  Timer,
  Trash2,
  TrendingUp,
  VideoOff,
} from 'lucide-react'
import {
  apiUrl,
  deleteSession,
  getSession,
  getSessionAlerts,
  getSessionMeasurements,
  listSignalRuns,
  runSignalControl,
  sessionCsvUrl,
} from '../lib/api'
import { useApi, useDocumentTitle, useInterval } from '../lib/hooks'
import { DIRECTIONS, DIRECTION_COLORS, directionLabel } from '../lib/theme'
import { fmtAuto, fmtDateTime, fmtDuration, fmtPct, fmtTime, humanize } from '../lib/format'
import { activeDirections, hasOccupancy, normalizeRecords, normalizeRun, sessionName } from '../lib/data'
import { TrafficLightIcon } from '../components/icons'
import MeasurementsTable from '../components/MeasurementsTable'
import { MetricsComparison } from '../components/SignalMetrics'
import { useToast } from '../components/Toast'
import {
  ClassDistributionChart,
  DensityStrip,
  DirectionCountsChart,
  DirectionTotals,
  OccupancyChart,
} from '../components/TrafficCharts'
import {
  Badge,
  Button,
  EmptyState,
  ErrorNotice,
  KeyValues,
  Kpi,
  PageHeader,
  PageSkeleton,
  Panel,
  ProgressBar,
  SeverityBadge,
  Skeleton,
  SkeletonRows,
  SkeletonTable,
  StatusBadge,
} from '../components/ui'

function VideoCard({ title, src, videoRef, onEvent, note }) {
  const [failed, setFailed] = useState(false)
  return (
    <div className="min-w-0">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-[0.88rem] font-medium text-slate-200">{title}</span>
        {note && <span className="text-[0.75rem] text-faint">{note}</span>}
      </div>
      <div className="aspect-video overflow-hidden rounded-lg border border-line bg-black">
        {src && !failed ? (
          <video
            ref={videoRef}
            src={apiUrl(src)}
            controls
            preload="metadata"
            playsInline
            muted
            className="h-full w-full object-contain"
            onError={() => setFailed(true)}
            onPlay={() => onEvent?.('play')}
            onPause={() => onEvent?.('pause')}
            onSeeked={() => onEvent?.('seeked')}
            onRateChange={() => onEvent?.('rate')}
          />
        ) : (
          <div className="grid h-full place-items-center text-center text-[0.85rem] text-muted">
            <div>
              <VideoOff size={22} className="mx-auto mb-2 text-faint" />
              {src ? 'This video could not be played in the browser.' : 'Not available yet.'}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export default function SessionPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const toast = useToast()
  const sessionState = useApi(() => getSession(id), [id])
  const session = sessionState.data
  useDocumentTitle(session ? sessionName(session) : 'Session analytics')
  const done = session?.status === 'completed'
  const processing = session && (session.status === 'queued' || session.status === 'processing')
  useInterval(() => sessionState.reload({ silent: true }), processing ? 1500 : null)

  const measState = useApi(() => getSessionMeasurements(id), [id, done], { enabled: !!done })
  const alertState = useApi(() => getSessionAlerts(id), [id, done], { enabled: !!done })
  const runsState = useApi(() => listSignalRuns(), [id])

  const records = useMemo(() => normalizeRecords(measState.data || []), [measState.data])
  const dirs = useMemo(() => {
    if (session?.mode === 'single_approach' && session?.direction) return [session.direction]
    return activeDirections(records)
  }, [records, session])
  const alerts = alertState.data || []

  // Latest saved run for this session (so the 3D button works without re-running).
  const latestRun = useMemo(
    () => (runsState.data || []).find((r) => r.source_id === id && (r.mode || 'adaptive') === 'adaptive'),
    [runsState.data, id],
  )
  const [runResult, setRunResult] = useState(null)
  const [running, setRunning] = useState(false)
  const [runError, setRunError] = useState(null)
  const runId = runResult?.runId || latestRun?.run_id || null

  const runControl = async (thenGo) => {
    if (running) return null
    setRunning(true)
    setRunError(null)
    try {
      const res = normalizeRun(await runSignalControl({ source_type: 'session', source_id: id }))
      setRunResult(res)
      runsState.reload({ silent: true })
      if (res.runId) toast.success('Adaptive run saved with its decisions and signal history.', { title: 'Signal control finished' })
      if (thenGo === '3d' && res.runId) navigate(`/simulation/${res.runId}`)
      return res
    } catch (err) {
      setRunError(err)
      return null
    } finally {
      setRunning(false)
    }
  }

  const open3d = () => {
    if (runId) navigate(`/simulation/${runId}`)
    else runControl('3d')
  }

  const remove = async () => {
    if (!window.confirm('Delete this session, its videos, records and alerts?')) return
    try {
      await deleteSession(id)
      toast.success(`Session ${sessionName(session)} deleted.`)
      navigate('/monitor')
    } catch (err) {
      toast.error(err.message || 'The session could not be deleted.', { title: 'Delete failed' })
    }
  }

  // Optional synchronised playback of original + annotated video.
  const origRef = useRef(null)
  const annRef = useRef(null)
  const [sync, setSync] = useState(true)
  const syncing = useRef(false)
  const mirror = (from, to) => (evt) => {
    if (!sync || syncing.current || !from.current || !to.current) return
    syncing.current = true
    const a = from.current
    const b = to.current
    if (evt === 'play') {
      b.currentTime = a.currentTime
      b.play().catch(() => {})
    } else if (evt === 'pause') b.pause()
    else if (evt === 'seeked') b.currentTime = a.currentTime
    else if (evt === 'rate') b.playbackRate = a.playbackRate
    setTimeout(() => {
      syncing.current = false
    }, 60)
  }

  useEffect(() => {
    setRunResult(null)
    setRunError(null)
  }, [id])

  if (sessionState.loading && !session) return <PageSkeleton label="Loading session…" />
  if (sessionState.error && !session) {
    return (
      <div className="space-y-4">
        <Button variant="ghost" icon={ArrowLeft} to="/monitor">
          Back to sessions
        </Button>
        <ErrorNotice
          error={sessionState.error.status === 404 ? `Session ${id} was not found. It may have been deleted.` : sessionState.error}
          onRetry={sessionState.error.status === 404 ? undefined : sessionState.reload}
        />
      </div>
    )
  }
  if (!session) {
    return (
      <div className="space-y-4">
        <Button variant="ghost" icon={ArrowLeft} to="/monitor">
          Back to sessions
        </Button>
        <Panel>
          <EmptyState icon={Film} title="Session unavailable" action={<Button variant="primary" to="/monitor">Analyse a video</Button>}>
            This session has no data to show. It may still be starting; reload in a moment or pick another session.
          </EmptyState>
        </Panel>
      </div>
    )
  }

  const summary = session.summary || {}
  const byClass = summary.by_class || {}
  const byDir = summary.by_direction || {}
  const peak = summary.peak_interval
  const originalSrc = session.video_url || session.original_video_url
  const shownRun = runResult

  return (
    <div className="space-y-6">
      <PageHeader
        title={sessionName(session)}
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-faint">{session.session_id}</span>
            <span>
              {session.mode === 'single_approach' ? (
                <>
                  Single approach, <span style={{ color: DIRECTION_COLORS[session.direction] }}>{directionLabel(session.direction)}</span>
                </>
              ) : (
                'Whole intersection'
              )}
            </span>
            <span>{session.interval_seconds ? `${session.interval_seconds} s intervals` : null}</span>
            <span>Recorded {fmtDateTime(session.recording_start || session.start_time)}</span>
            <StatusBadge status={session.status} progress={session.progress} />
          </span>
        }
        actions={
          <>
            <Button variant="secondary" icon={Download} href={sessionCsvUrl(id)} download disabled={!done}>
              Download CSV
            </Button>
            <Button variant="secondary" icon={TrafficLightIcon} onClick={() => runControl()} loading={running} disabled={!done}>
              Run adaptive signal control
            </Button>
            <Button variant="primary" icon={Box} onClick={open3d} disabled={!done || running}>
              Open 3D simulation
            </Button>
            <Button variant="ghost" size="icon" icon={Trash2} onClick={remove} aria-label="Delete session" title="Delete session" />
          </>
        }
      />

      {processing && (
        <Panel title="Still processing" subtitle="This page updates automatically when the analysis finishes.">
          <ProgressBar value={session.progress} striped label="Processing progress" />
          <div className="mt-2 text-[0.84rem] text-muted tnum">{fmtAuto(Number(session.progress) || 0)}% complete</div>
        </Panel>
      )}
      {session.status === 'failed' && <ErrorNotice title="Analysis failed" error={session.error || 'No error details were recorded.'} />}
      {runError && <ErrorNotice title="Signal control failed" error={runError} />}

      {shownRun && (
        <Panel
          title="Adaptive signal control result"
          subtitle={`Run ${shownRun.runId || ''} on this session's records, compared with fixed-time signals.`}
          actions={
            <>
              <Button size="sm" variant="secondary" to={`/signal?run=${shownRun.runId}`}>
                View decisions
              </Button>
              <Button size="sm" variant="primary" icon={Box} to={`/simulation/${shownRun.runId}`}>
                Open 3D simulation
              </Button>
            </>
          }
        >
          <div className="max-w-2xl">
            <MetricsComparison metrics={shownRun.metrics} baseline={shownRun.baseline} improvement={shownRun.improvement} />
          </div>
        </Panel>
      )}

      <Panel
        title="Original and annotated video"
        subtitle="Annotated: boxes with track ID, class and confidence, N/S/E/W zones, counting line and live counts."
        actions={
          <label className="inline-flex cursor-pointer items-center gap-2 text-[0.82rem] text-muted">
            <input type="checkbox" checked={sync} onChange={(e) => setSync(e.target.checked)} className="accent-[#8ea2ff]" />
            Sync playback
          </label>
        }
      >
        <div className="grid gap-5 lg:grid-cols-2">
          <VideoCard title="Original" src={originalSrc} videoRef={origRef} onEvent={mirror(origRef, annRef)} />
          <VideoCard
            title="Annotated (CNN detections and tracking)"
            src={session.annotated_video_url}
            videoRef={annRef}
            onEvent={mirror(annRef, origRef)}
          />
        </div>
      </Panel>

      {done && (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Kpi
              label="Unique vehicles"
              icon={Car}
              value={fmtAuto(summary.total_unique_vehicles)}
              hint={
                summary.moving_vehicles != null
                  ? `${fmtAuto(summary.moving_vehicles)} moving · ${fmtAuto(summary.stationary_vehicles)} static`
                  : 'Distinct track IDs'
              }
            />
            <Kpi label="Line crossings" icon={ScanLine} value={fmtAuto(summary.line_crossings)} hint="Crossed the virtual counting line" />
            <Kpi
              label="Peak interval"
              icon={TrendingUp}
              value={peak ? fmtAuto(peak.total) : '—'}
              unit={peak ? 'veh' : undefined}
              hint={peak ? `at ${fmtTime(peak.timestamp)}` : 'No intervals'}
            />
            <Kpi label="Alerts" icon={AlertTriangle} value={fmtAuto(summary.alerts_count ?? alerts.length)} hint="Density, congestion, stopped" color={(summary.alerts_count ?? alerts.length) > 0 ? '#eab308' : undefined} />
            <Kpi label="Processing speed" icon={Gauge} value={fmtAuto(summary.processing_fps)} unit="fps" hint={summary.processing_seconds !== undefined ? `${fmtDuration(summary.processing_seconds)} total` : undefined} />
            <Kpi label="Avg inference" icon={Cpu} value={fmtAuto(summary.avg_inference_ms)} unit="ms" hint={summary.device !== undefined ? `per frame on ${String(summary.device) === 'cpu' ? 'CPU' : `GPU ${summary.device}`}` : 'per frame'} />
            <Kpi label="Video duration" icon={Clock} value={fmtDuration(summary.duration_s)} hint={summary.video_fps ? `${fmtAuto(summary.video_fps)} fps source` : undefined} />
            <Kpi label="Frames processed" icon={Hash} value={fmtAuto(summary.frames_processed)} hint={summary.avg_occupancy !== undefined ? `Avg occupancy ${fmtPct(summary.avg_occupancy)}` : undefined} />
          </div>

          <div className="grid gap-6 xl:grid-cols-12">
            <Panel className="xl:col-span-5" title="Vehicle classes" subtitle="Unique vehicles per class across the video">
              <ClassDistributionChart byClass={byClass} height={190} />
            </Panel>
            <Panel className="xl:col-span-4" title="Vehicles per approach" subtitle="Unique vehicles seen in each zone">
              {Object.keys(byDir).length ? (
                <DirectionTotals totals={byDir} directions={DIRECTIONS.filter((d) => d in byDir && (dirs.includes(d) || byDir[d] > 0))} />
              ) : (
                <p className="text-[0.88rem] text-muted">No per-approach totals in the summary.</p>
              )}
            </Panel>
            <Panel className="xl:col-span-3" title="Processing details">
              <KeyValues
                cols={1}
                items={[
                  ['Model', summary.model_name || session.model_name],
                  ['Resolution', summary.width ? `${summary.width} × ${summary.height}` : undefined],
                  ['Interval', session.interval_seconds ? `${session.interval_seconds} s` : undefined],
                  [
                    'Moving / static',
                    summary.moving_vehicles != null
                      ? `${fmtAuto(summary.moving_vehicles)} / ${fmtAuto(summary.stationary_vehicles)}`
                      : undefined,
                  ],
                  ['Processed', fmtDateTime(session.end_time || session.start_time)],
                ]}
              />
            </Panel>
          </div>

          <Panel
            title="Vehicles per approach over time"
            subtitle={`Unique vehicles in each zone per ${session.interval_seconds || ''} s interval. Select a legend chip to hide a line.`}
          >
            {measState.loading ? (
              <Skeleton className="h-[300px] w-full" />
            ) : measState.error ? (
              <ErrorNotice error={measState.error} onRetry={measState.reload} />
            ) : records.length ? (
              <DirectionCountsChart records={records} directions={dirs} showTotal={dirs.length > 1} height={300} />
            ) : (
              <EmptyState icon={Film} title="No measurements">This session produced no interval records.</EmptyState>
            )}
          </Panel>

          {records.length > 0 && (
            <div className="grid gap-6 xl:grid-cols-2">
              <Panel title="Occupancy" subtitle="Share of each zone's area covered by vehicles, averaged per interval">
                {hasOccupancy(records) ? (
                  <OccupancyChart records={records} directions={dirs} height={230} />
                ) : (
                  <p className="py-6 text-center text-[0.88rem] text-muted">No occupancy values in these records.</p>
                )}
              </Panel>
              <Panel title="Density level per interval" subtitle="Low under 15 vehicles, high at 40 or more (or by occupancy)">
                <DensityStrip records={records} directions={dirs} />
              </Panel>
            </div>
          )}

          <div className="grid gap-6 xl:grid-cols-12">
            <Panel className="xl:col-span-4" title="Alerts" subtitle={`${alerts.length} raised`} bodyClassName="px-5 py-2">
              {alertState.loading ? (
                <SkeletonRows rows={3} avatar={false} />
              ) : alertState.error ? (
                <ErrorNotice error={alertState.error} onRetry={alertState.reload} />
              ) : alerts.length ? (
                <ul className="max-h-[520px] divide-y divide-line overflow-y-auto pr-1">
                  {alerts.map((a, i) => (
                    <li key={a.alert_id ?? i} className="py-2.5">
                      <div className="flex items-center gap-2">
                        <SeverityBadge severity={a.severity} />
                        <span className="text-[0.82rem] font-medium text-slate-300">{humanize(a.alert_type)}</span>
                        {a.direction && <Badge color={DIRECTION_COLORS[a.direction]}>{directionLabel(a.direction)}</Badge>}
                      </div>
                      <div className="mt-1 text-[0.84rem] leading-snug text-slate-200">{a.message}</div>
                      <div className="mt-0.5 text-[0.75rem] text-faint tnum">
                        {fmtTime(a.timestamp)}
                        {a.offset_seconds !== undefined && a.offset_seconds !== null ? `, ${fmtAuto(a.offset_seconds)} s into the video` : ''}
                        {a.track_id !== undefined && a.track_id !== null ? `, track #${a.track_id}` : ''}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState icon={AlertTriangle} title="No alerts" className="py-6">
                  No approach reached high density and no vehicle stopped for 10 s or more.
                </EmptyState>
              )}
            </Panel>

            <Panel
              className="xl:col-span-8"
              title="Measurements"
              subtitle={`${records.length} interval records stored in the database`}
              actions={
                <Button size="sm" variant="ghost" icon={Download} href={sessionCsvUrl(id)} download>
                  CSV
                </Button>
              }
            >
              {measState.loading ? (
                <SkeletonTable rows={6} cols={6} />
              ) : measState.error ? (
                <ErrorNotice error={measState.error} onRetry={measState.reload} />
              ) : (
                <MeasurementsTable records={records} directions={dirs} pageSize={40} />
              )}
            </Panel>
          </div>

          {!shownRun && (
            <Panel title="Adaptive signal control" subtitle="Use these records as demand for the signal controller.">
              <div className="flex flex-wrap items-center gap-3">
                <Button variant="secondary" icon={TrafficLightIcon} onClick={() => runControl()} loading={running}>
                  Run adaptive signal control
                </Button>
                {latestRun && (
                  <span className="text-[0.84rem] text-muted">
                    Last run <Link className="text-slate-200 underline-offset-2 hover:underline" to={`/signal?run=${latestRun.run_id}`}>{latestRun.run_id}</Link>{' '}
                    on {fmtDateTime(latestRun.created_at)}.
                  </span>
                )}
                {session.mode === 'single_approach' && (
                  <span className="text-[0.82rem] text-faint">
                    <Timer size={13} className="mr-1 inline" />
                    This camera covers one approach. To control a full junction, combine four single-approach sessions on the{' '}
                    <Link to="/scenarios" className="text-slate-300 hover:underline">Scenarios</Link> page.
                  </span>
                )}
              </div>
            </Panel>
          )}
        </>
      )}
    </div>
  )
}
