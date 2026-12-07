import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import clsx from 'clsx'
import { Cctv, ExternalLink, Play, Radio, Square, Video } from 'lucide-react'
import { livePreviewUrl, liveStatus, startLive, stopLive } from '../lib/api'
import { useDocumentTitle, useInterval } from '../lib/hooks'
import { DIRECTIONS, DIRECTION_COLORS, DIRECTION_LABELS } from '../lib/theme'
import { useToast } from '../components/Toast'
import {
  Badge,
  Button,
  CongestionBadge,
  DataTable,
  Dot,
  EmptyState,
  ErrorNotice,
  Field,
  Input,
  PageHeader,
  Panel,
  Select,
  Spinner,
  Td,
  Th,
} from '../components/ui'

const INTERVALS = [
  { value: 1, label: '1 s — one row per second' },
  { value: 2, label: '2 s' },
  { value: 5, label: '5 s' },
]

const CLASS_COLORS = { car: 'text-north', bus: 'text-go', truck: 'text-warn', motorcycle: 'text-pink-400' }

function Count({ label, value, color }) {
  return (
    <div className="rounded-lg border border-line bg-surface-2/60 px-3 py-2">
      <div className="flex items-center gap-1.5 text-[0.68rem] uppercase tracking-wide text-faint">
        <span className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />
        {label}
      </div>
      <div className="mt-0.5 font-mono text-xl tabular-nums text-ink">{value ?? '—'}</div>
    </div>
  )
}

export default function LivePage() {
  useDocumentTitle('Live camera')
  const toast = useToast()
  const [source, setSource] = useState('0')
  const [interval, setIntervalSeconds] = useState(1)
  const [sessionId, setSessionId] = useState(null)
  const [status, setStatus] = useState(null)
  const [starting, setStarting] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState(null)
  const [stopped, setStopped] = useState(null)
  const [frameKey, setFrameKey] = useState(0)
  const busy = useRef(false)

  const refresh = useCallback(async () => {
    if (!sessionId) return
    try {
      const data = await liveStatus(sessionId)
      setStatus(data)
      setFrameKey((k) => k + 1)
      if (!data.running) {
        setStatus((prev) => ({ ...prev, running: false }))
      }
    } catch (err) {
      if (err?.status === 404) {
        setStatus((prev) => (prev ? { ...prev, running: false } : prev))
      } else {
        setError(err)
      }
    }
  }, [sessionId])

  useInterval(refresh, sessionId && status?.running !== false ? 900 : null)

  useEffect(() => {
    if (sessionId) refresh()
  }, [sessionId, refresh])

  async function handleStart(event) {
    event.preventDefault()
    if (busy.current) return
    busy.current = true
    setStarting(true)
    setError(null)
    setStopped(null)
    try {
      const data = await startLive({
        source: source.trim() || '0',
        interval_seconds: Number(interval),
        conf: 0.3,
        mode: 'intersection',
      })
      setSessionId(data.session_id)
      setStatus(data)
      toast.success(`Camera running — ${data.source === '0' ? 'webcam 0' : data.source}`)
    } catch (err) {
      setError(err)
      toast.error(err?.message || 'Could not open the camera')
    } finally {
      setStarting(false)
      busy.current = false
    }
  }

  async function handleStop() {
    if (!sessionId || busy.current) return
    busy.current = true
    setStopping(true)
    try {
      const data = await stopLive(sessionId)
      setStatus((prev) => ({ ...prev, running: false }))
      setStopped(data)
      toast.success(`Stopped — ${data.summary?.total_unique_vehicles ?? 0} unique vehicles recorded`)
    } catch (err) {
      setError(err)
      toast.error(err?.message || 'Could not stop the camera')
    } finally {
      setStopping(false)
      busy.current = false
    }
  }

  const running = Boolean(status?.running)
  const rows = [...(status?.recent || [])].reverse()

  return (
    <div className="space-y-6">
      <PageHeader
        title="Live camera"
        description="Analyse a camera instead of a file: local webcam, phone camera (RTSP/HTTP) or a clip replayed as a fake camera. One row per second is written to the database while it runs."
        actions={
          running ? (
            <div className="flex items-center gap-3">
              <span className="flex items-center gap-2 text-sm text-muted">
                <Dot color="var(--color-go)" pulse />
                live · {status.fps} fps
              </span>
              <Button variant="danger" onClick={handleStop} loading={stopping}>
                <Square size={15} /> Stop camera
              </Button>
            </div>
          ) : null
        }
      />

      {error ? <ErrorNotice error={error} onDismiss={() => setError(null)} /> : null}

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
        <Panel
          title="Preview"
          subtitle={running ? `${status.model_name} · ${status.width}×${status.height} · ${status.frames} frames` : 'Not running'}
          actions={status?.session_id ? <Badge>{status.session_id}</Badge> : null}
          bodyClassName="space-y-4"
        >
          {running && sessionId ? (
            <img
              key={frameKey}
              src={`${livePreviewUrl(sessionId)}?t=${frameKey}`}
              alt="Live camera with detected vehicles"
              className="w-full rounded-lg border border-line bg-black/40"
            />
          ) : (
            <EmptyState
              icon={Cctv}
              title={stopped ? 'Camera stopped' : 'No camera running'}
              action={
                stopped?.session_id ? (
                  <Link
                    className="inline-flex items-center gap-2 text-sm text-north hover:underline"
                    to={`/sessions/${stopped.session_id}`}
                  >
                    Open the recorded session <ExternalLink size={14} />
                  </Link>
                ) : (
                  <span className="text-sm text-faint">Start the camera to see the live annotated feed.</span>
                )
              }
            >
              {stopped
                ? `${stopped.summary?.total_unique_vehicles ?? 0} unique vehicles, ${stopped.summary?.frames_processed ?? 0} frames, ${stopped.summary?.duration_s ?? 0} s. The per-second rows are stored like any other session.`
                : 'The preview shows boxes, track IDs, the four approach zones and the live counters drawn on each frame.'}
            </EmptyState>
          )}

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {DIRECTIONS.map((d) => (
              <Count key={d} label={DIRECTION_LABELS[d]} value={running ? status?.counts?.[d] : null} color={DIRECTION_COLORS[d]} />
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-lg border border-line bg-surface-2/40 px-3 py-2 text-sm">
            <span className="text-muted">
              In view <b className="font-mono tabular-nums text-ink">{running ? status?.total ?? 0 : '—'}</b>
            </span>
            {['car', 'bus', 'truck', 'motorcycle'].map((c) => (
              <span key={c} className={clsx('text-muted', CLASS_COLORS[c])}>
                {c} <b className="font-mono tabular-nums">{running ? status?.class_counts?.[c] ?? 0 : '—'}</b>
              </span>
            ))}
            <span className="text-muted">
              unique <b className="font-mono tabular-nums text-ink">{running ? status?.unique_vehicles ?? 0 : '—'}</b>
            </span>
            <span className="text-muted">
              crossed <b className="font-mono tabular-nums text-ink">{running ? status?.line_crossings ?? 0 : '—'}</b>
            </span>
            {running ? <CongestionBadge status={status?.congestion_status} /> : null}
          </div>
        </Panel>

        <div className="space-y-6">
          <Panel title="Camera source" bodyClassName="space-y-4">
            <form className="space-y-4" onSubmit={handleStart}>
              <Field
                label="Camera"
                hint="0 = this computer's webcam · rtsp://user:pass@ip:554/stream · or a video file path"
              >
                <Input
                  value={source}
                  onChange={(e) => setSource(e.target.value)}
                  placeholder="0"
                  disabled={running}
                  autoComplete="off"
                />
              </Field>
              <Field label="Measurement interval" hint="1 s stores one database row per second of camera time">
                <Select
                  value={interval}
                  onChange={(e) => setIntervalSeconds(Number(e.target.value))}
                  disabled={running}
                >
                  {INTERVALS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <div className="flex gap-2">
                <Button type="submit" variant="primary" loading={starting} disabled={running}>
                  <Play size={15} /> Start camera
                </Button>
                {running ? (
                  <Button type="button" variant="ghost" onClick={handleStop} loading={stopping}>
                    <Square size={15} /> Stop
                  </Button>
                ) : null}
              </div>
            </form>
            <p className="text-xs leading-relaxed text-faint">
              Phone as a camera: install an IP-camera app, copy its RTSP/HTTP URL and paste it above. The
              detector runs on this machine, so a 640×480 stream is plenty.
            </p>
          </Panel>

          <Panel title="How it is stored" bodyClassName="space-y-2 text-sm text-muted">
            <p>
              A live run is a normal session row with <code className="text-ink">params.live = true</code> and one
              measurement row per interval, in <code className="text-ink">traffic_measurements</code>.
            </p>
            <p>
              So the session page, the CSV download, the signal controller and SQL all work unchanged — and the
              query <code className="text-ink">where offset_seconds = 12</code> answers “how many vehicles at
              second 12”.
            </p>
            <p className="flex items-center gap-2 text-xs text-faint">
              <Video size={13} /> Nothing is uploaded anywhere; frames stay in memory and the counters go to SQLite.
            </p>
          </Panel>
        </div>
      </div>

      <Panel
        title="Per-second records"
        subtitle={running ? `last ${rows.length} seconds of this camera` : 'start the camera to fill this table'}
        actions={running ? <Spinner size={14} /> : null}
        bodyClassName="p-0"
      >
        {rows.length ? (
          <DataTable maxHeight="22rem">
            <thead>
              <tr>
                <Th>Time</Th>
                <Th align="right">s</Th>
                {DIRECTIONS.map((d) => (
                  <Th key={d} align="right">
                    {DIRECTION_LABELS[d]}
                  </Th>
                ))}
                <Th align="right">car</Th>
                <Th align="right">bus</Th>
                <Th align="right">truck</Th>
                <Th align="right">total</Th>
                <Th>State</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.offset_seconds}>
                  <Td className="whitespace-nowrap font-mono text-xs text-muted">
                    {new Date(r.timestamp).toLocaleTimeString()}
                  </Td>
                  <Td align="right" className="font-mono text-xs text-muted">
                    {r.offset_seconds}
                  </Td>
                  {DIRECTIONS.map((d) => (
                    <Td key={d} align="right" className="font-mono tabular-nums">
                      {r.counts?.[d] ?? 0}
                    </Td>
                  ))}
                  <Td align="right" className="font-mono tabular-nums">
                    {r.class_counts?.car ?? 0}
                  </Td>
                  <Td align="right" className="font-mono tabular-nums">
                    {r.class_counts?.bus ?? 0}
                  </Td>
                  <Td align="right" className="font-mono tabular-nums">
                    {r.class_counts?.truck ?? 0}
                  </Td>
                  <Td align="right" className="font-mono tabular-nums text-ink">
                    {r.total}
                  </Td>
                  <Td>
                    <CongestionBadge status={r.congestion_status} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        ) : (
          <EmptyState icon={Radio} title="No records yet">
            Each second the camera runs becomes one row here and in the database.
          </EmptyState>
        )}
      </Panel>
    </div>
  )
}
