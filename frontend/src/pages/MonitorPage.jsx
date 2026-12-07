import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import clsx from 'clsx'
import { Check, ChevronDown, Cctv, FolderOpen, LoaderCircle, RefreshCw, Upload, X } from 'lucide-react'
import { analyzeVideo, deleteSession, getSession, listSessions } from '../lib/api'
import { useApi, useDocumentTitle, useInterval } from '../lib/hooks'
import { DIRECTIONS, DIRECTION_COLORS, DIRECTION_LABELS } from '../lib/theme'
import { fmtDuration, fromLocalInput } from '../lib/format'
import { sessionName } from '../lib/data'
import { useHealth } from '../components/Layout'
import DropZone from '../components/DropZone'
import SessionList from '../components/SessionList'
import { useToast } from '../components/Toast'
import {
  Button,
  EmptyState,
  ErrorNotice,
  Field,
  Input,
  PageHeader,
  Panel,
  ProgressBar,
  Segmented,
  Select,
  SkeletonRows,
  StatusBadge,
} from '../components/ui'

const VIDEO_EXT = ['.mp4', '.avi', '.mov', '.mkv', '.webm']
// One-minute clips are six 10-second intervals: 10 s is the project default.
const INTERVAL_OPTIONS = [
  { value: 1, label: '1 s — one row per second' },
  { value: 2, label: '2 s' },
  { value: 5, label: '5 s' },
  { value: 10, label: '10 s — six rows per minute (default)' },
  { value: 15, label: '15 s — four rows per minute' },
  { value: 30, label: '30 s — two rows per minute' },
  { value: 60, label: '60 s — one row per minute' },
]
const DEFAULTS = {
  mode: 'intersection',
  direction: 'north',
  interval_seconds: 10,
  conf: 0.3,
  frame_stride: 1,
  imgsz: 0,
  count_line: 0.55,
  start_time: '',
}

function Stage({ state, title, detail }) {
  return (
    <li className="flex items-start gap-3">
      <span
        className={clsx(
          'mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full border text-[0.7rem]',
          state === 'done' && 'border-go/40 bg-go/15 text-green-400',
          state === 'active' && 'border-north/50 bg-north/10 text-north',
          state === 'failed' && 'border-stop/50 bg-stop/10 text-red-400',
          state === 'todo' && 'border-line-strong text-faint',
        )}
      >
        {state === 'done' ? (
          <Check size={13} strokeWidth={3} />
        ) : state === 'active' ? (
          <LoaderCircle size={13} className="animate-spin" />
        ) : state === 'failed' ? (
          <X size={13} strokeWidth={3} />
        ) : (
          <span className="h-1.5 w-1.5 rounded-full bg-current" />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <div className={clsx('text-[0.9rem] font-medium', state === 'todo' ? 'text-muted' : 'text-ink')}>{title}</div>
        {detail && <div className="mt-0.5 text-[0.8rem] text-muted">{detail}</div>}
      </div>
    </li>
  )
}

export default function MonitorPage() {
  useDocumentTitle('Video monitoring')
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const { health } = useHealth()
  const toast = useToast()
  const [file, setFile] = useState(null)
  const [form, setForm] = useState(DEFAULTS)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [uploadPct, setUploadPct] = useState(0)
  const [submitError, setSubmitError] = useState(null)
  const [trackId, setTrackId] = useState(params.get('session') || null)
  const [tracked, setTracked] = useState(null)
  const [pollError, setPollError] = useState(null)
  const abortRef = useRef(null)
  const startedAt = useRef(null)
  const [, forceTick] = useState(0)

  const sessionsState = useApi(() => listSessions(), [])
  const sessions = sessionsState.data || []
  const anyActive = sessions.some((s) => s.status === 'queued' || s.status === 'processing')
  useInterval(() => sessionsState.reload({ silent: true }), anyActive ? 5000 : null)

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }))

  // Poll the tracked session every 1.5 s until it finishes.
  const pollActive = !!trackId && tracked?.status !== 'completed' && tracked?.status !== 'failed'
  const poll = async () => {
    if (!trackId) return
    try {
      const s = await getSession(trackId)
      setTracked(s)
      setPollError(null)
      if (s.status === 'completed') {
        sessionsState.reload({ silent: true })
        setTimeout(() => navigate(`/sessions/${trackId}`), 900)
      } else if (s.status === 'failed') {
        sessionsState.reload({ silent: true })
      }
    } catch (err) {
      setPollError(err)
    }
  }
  useInterval(poll, pollActive ? 1500 : null)
  useInterval(() => forceTick((t) => t + 1), pollActive ? 1000 : null)
  useEffect(() => {
    if (trackId) {
      startedAt.current = startedAt.current || Date.now()
      poll()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackId])

  const validation = useMemo(() => {
    const errs = {}
    if (!(Number(form.interval_seconds) > 0)) errs.interval_seconds = 'Must be greater than 0.'
    if (!(Number(form.conf) > 0 && Number(form.conf) < 1)) errs.conf = 'Between 0 and 1.'
    if (!(Number.isInteger(Number(form.frame_stride)) && Number(form.frame_stride) >= 1)) errs.frame_stride = 'Whole number, 1 or more.'
    if (!(Number(form.count_line) > 0 && Number(form.count_line) < 1)) errs.count_line = 'Between 0 and 1.'
    return errs
  }, [form])

  const submit = async (e) => {
    e.preventDefault()
    if (!file || uploading || Object.keys(validation).length) return
    const fd = new FormData()
    fd.append('file', file)
    fd.append('mode', form.mode)
    if (form.mode === 'single_approach') fd.append('direction', form.direction)
    fd.append('interval_seconds', String(form.interval_seconds))
    fd.append('conf', String(form.conf))
    fd.append('frame_stride', String(form.frame_stride))
    fd.append('imgsz', String(form.imgsz))
    fd.append('count_line', String(form.count_line))
    if (form.start_time) fd.append('start_time', fromLocalInput(form.start_time))

    setSubmitError(null)
    setUploading(true)
    setUploadPct(0)
    setTracked(null)
    setTrackId(null)
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      const res = await analyzeVideo(fd, (f) => setUploadPct(f * 100), ctrl.signal)
      const id = res?.session_id || res?.session?.session_id
      if (!id) throw new Error('The backend did not return a session id.')
      startedAt.current = Date.now()
      setTracked({ session_id: id, status: res.status || 'queued', progress: 0, video_name: file.name })
      setTrackId(id)
      setParams({ session: id }, { replace: true })
      setFile(null)
      sessionsState.reload({ silent: true })
      toast.success('Video accepted. Detection has started; progress is shown under Processing.', {
        title: file.name,
      })
    } catch (err) {
      if (err?.name !== 'AbortError') setSubmitError(err)
    } finally {
      setUploading(false)
      abortRef.current = null
    }
  }

  const removeSession = async (s) => {
    if (!window.confirm(`Delete session "${sessionName(s)}" and its stored videos and records?`)) return
    try {
      await deleteSession(s.session_id)
      if (s.session_id === trackId) {
        setTrackId(null)
        setTracked(null)
        setParams({}, { replace: true })
      }
      sessionsState.reload({ silent: true })
      toast.success(`Session ${sessionName(s)} deleted.`)
    } catch (err) {
      toast.error(err.message || 'The session could not be deleted.', { title: 'Delete failed' })
    }
  }

  const status = tracked?.status
  const progress = Number(tracked?.progress) || 0
  const elapsed = startedAt.current ? (Date.now() - startedAt.current) / 1000 : null
  const model = health?.model

  return (
    <div className="space-y-6">
      <PageHeader
        title="Video monitoring"
        description="Upload junction footage. The CNN detects and tracks every vehicle, counts it per approach and interval, and stores the results as time-series records. Every number comes from the uploaded video — nothing is simulated."
      />

      <div className="grid gap-6 xl:grid-cols-12">
        <Panel className="xl:col-span-7" title="Analyse a video" subtitle="MP4, AVI, MOV, MKV or WebM up to the server limit (500 MB by default).">
          <form onSubmit={submit} className="space-y-5">
            <DropZone
              id="video-drop"
              file={file}
              onFile={setFile}
              accept="video/*,.mp4,.avi,.mov,.mkv,.webm"
              extensions={VIDEO_EXT}
              disabled={uploading}
              icon={Cctv}
              title="Drop a traffic video here, or click to browse"
              hint="Fixed camera views of a junction or a single approach work best."
            />

            <div className="grid gap-5 md:grid-cols-2">
              <Field label="Camera view" hint={form.mode === 'intersection' ? 'Frame split into N/S/E/W zones along its diagonals.' : 'The whole frame counts as one approach.'}>
                <Segmented
                  ariaLabel="Camera view"
                  value={form.mode}
                  onChange={(v) => set('mode', v)}
                  options={[
                    { value: 'intersection', label: 'Whole intersection' },
                    { value: 'single_approach', label: 'Single approach' },
                  ]}
                />
              </Field>
              {form.mode === 'single_approach' && (
                <Field label="Approach direction" hint="Which approach this camera watches.">
                  <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Approach direction">
                    {DIRECTIONS.map((d) => (
                      <button
                        key={d}
                        type="button"
                        role="radio"
                        aria-checked={form.direction === d}
                        onClick={() => set('direction', d)}
                        className={clsx(
                          'rounded-lg border px-3 py-1.5 text-[0.86rem] font-medium transition-colors',
                          form.direction === d ? 'bg-slate-800 text-ink' : 'border-line-strong text-muted hover:text-ink',
                        )}
                        style={form.direction === d ? { borderColor: DIRECTION_COLORS[d], color: DIRECTION_COLORS[d] } : undefined}
                      >
                        {DIRECTION_LABELS[d]}
                      </button>
                    ))}
                  </div>
                </Field>
              )}
            </div>

            <div className="grid gap-5 sm:grid-cols-3">
              <Field
                label="Interval (s)"
                htmlFor="interval"
                hint="One record per interval of video time. 10 s gives six rows for a one-minute clip; 1 s gives 60."
                error={validation.interval_seconds}
              >
                <Select id="interval" value={String(form.interval_seconds)} onChange={(e) => set('interval_seconds', e.target.value)} disabled={uploading}>
                  {INTERVAL_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Confidence" htmlFor="conf" hint="Minimum detection score." error={validation.conf}>
                <Input id="conf" type="number" min="0.05" max="0.95" step="0.05" value={form.conf} onChange={(e) => set('conf', e.target.value)} />
              </Field>
              <Field label="Frame stride" htmlFor="stride" hint="Process every Nth frame. 2 is ~2× faster." error={validation.frame_stride}>
                <Input id="stride" type="number" min="1" max="10" step="1" value={form.frame_stride} onChange={(e) => set('frame_stride', e.target.value)} />
              </Field>
            </div>

            <Field label="Recording start time (optional)" htmlFor="start" hint="Record timestamps = start time + video offset. Leave empty to use the upload time.">
              <Input id="start" type="datetime-local" step="1" value={form.start_time} onChange={(e) => set('start_time', e.target.value)} className="max-w-xs" />
            </Field>

            <div>
              <button
                type="button"
                onClick={() => setShowAdvanced((s) => !s)}
                className="inline-flex items-center gap-1.5 text-[0.84rem] font-medium text-muted hover:text-ink"
                aria-expanded={showAdvanced}
              >
                <ChevronDown size={15} className={clsx('transition-transform', showAdvanced && 'rotate-180')} />
                Advanced settings
              </button>
              {showAdvanced && (
                <div className="mt-3 grid gap-5 sm:grid-cols-2">
                  <Field label="Inference size (px)" htmlFor="imgsz" hint="0 = auto: 640 for SD clips, 1280 for HD (needed to see small vehicles).">
                    <Input id="imgsz" type="number" min="0" max="1920" step="32" value={form.imgsz} onChange={(e) => set('imgsz', e.target.value)} />
                  </Field>
                  <Field label="Counting line (0–1 of height)" htmlFor="line" hint="Horizontal virtual line for crossing counts." error={validation.count_line}>
                    <Input id="line" type="number" min="0.05" max="0.95" step="0.05" value={form.count_line} onChange={(e) => set('count_line', e.target.value)} />
                  </Field>
                </div>
              )}
            </div>

            {submitError && <ErrorNotice error={submitError} title="Upload failed" />}

            {uploading && (
              <div className="rounded-lg border border-line bg-slate-950/40 p-3">
                <div className="mb-2 flex justify-between text-[0.84rem]">
                  <span className="text-slate-300">Uploading video…</span>
                  <span className="text-ink tnum">{Math.round(uploadPct)}%</span>
                </div>
                <ProgressBar value={uploadPct} color="#8ea2ff" label="Upload progress" />
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
              <Button type="submit" variant="primary" size="lg" icon={Upload} loading={uploading} disabled={!file || Object.keys(validation).length > 0}>
                {uploading ? 'Uploading' : 'Upload and analyse'}
              </Button>
              {uploading && (
                <Button variant="ghost" onClick={() => abortRef.current?.abort()}>
                  Cancel upload
                </Button>
              )}
              {model && (
                <span className="text-[0.8rem] text-faint">
                  Detector: {model.name || 'YOLOv8'} ({model.fine_tuned ? 'fine-tuned' : 'COCO pretrained'})
                  {model.device !== undefined && model.device !== null ? `, ${String(model.device) === 'cpu' ? 'CPU' : `GPU ${model.device}`}` : ''}
                </span>
              )}
            </div>
          </form>
        </Panel>

        <div className="space-y-6 xl:col-span-5">
          <Panel
            title="Processing"
            subtitle={tracked ? sessionName(tracked) : 'Progress of the current analysis job'}
            actions={tracked ? <StatusBadge status={status} progress={progress} /> : null}
          >
            {!trackId && !uploading ? (
              <EmptyState icon={Cctv} title="No job running" className="py-6">
                Upload a video to start. Jobs run one at a time; others wait in the queue.
              </EmptyState>
            ) : (
              <div className="space-y-5">
                <ol className="space-y-3.5">
                  <Stage state={uploading ? 'active' : 'done'} title="Upload" detail={uploading ? `${Math.round(uploadPct)}% sent` : 'Video stored on the server'} />
                  <Stage
                    state={uploading ? 'todo' : status === 'queued' ? 'active' : status ? 'done' : 'todo'}
                    title="Queue"
                    detail={status === 'queued' ? 'Waiting for the worker to pick up the job' : undefined}
                  />
                  <Stage
                    state={status === 'processing' ? 'active' : status === 'completed' ? 'done' : status === 'failed' ? 'failed' : 'todo'}
                    title="Detection, tracking and counting"
                    detail={status === 'processing' ? `${progress.toFixed(0)}% of frames processed` : status === 'failed' ? 'Stopped with an error' : undefined}
                  />
                  <Stage
                    state={status === 'completed' ? 'done' : 'todo'}
                    title="Annotated video, records and alerts"
                    detail={status === 'completed' ? 'Opening analytics…' : undefined}
                  />
                </ol>

                {(status === 'processing' || status === 'queued') && (
                  <div>
                    <div className="mb-1.5 flex justify-between text-[0.84rem]">
                      <span className="text-muted">Progress</span>
                      <span className="font-semibold text-ink tnum">{progress.toFixed(1)}%</span>
                    </div>
                    <ProgressBar value={progress} striped label="Processing progress" />
                    {elapsed !== null && <div className="mt-1.5 text-[0.78rem] text-faint tnum">Elapsed {fmtDuration(elapsed)}</div>}
                  </div>
                )}

                {status === 'failed' && (
                  <ErrorNotice title="Analysis failed" error={tracked?.error || 'The backend reported a failure without details.'} />
                )}
                {pollError && <ErrorNotice compact error={pollError} onRetry={poll} />}

                {trackId && (
                  <div className="flex flex-wrap gap-2">
                    {status === 'completed' && (
                      <Button variant="primary" to={`/sessions/${trackId}`}>
                        Open analytics
                      </Button>
                    )}
                    <Button variant="ghost" size="sm" onClick={() => { setTrackId(null); setTracked(null); setParams({}, { replace: true }) }}>
                      Clear
                    </Button>
                  </div>
                )}
              </div>
            )}
          </Panel>

          <Panel title="Test videos">
            <div className="flex gap-3 text-[0.86rem] text-muted">
              <FolderOpen size={18} className="mt-0.5 shrink-0 text-faint" aria-hidden />
              <p>
                Held-out UA-DETRAC test sequences are in <code className="text-slate-200">sample_data/videos/</code>, with
                ground-truth vehicle counts in <code className="text-slate-200">ground_truth.json</code>. They were not used for training, so
                counts on them are a fair test.
              </p>
            </div>
          </Panel>
        </div>
      </div>

      <Panel
        title="Video sessions"
        subtitle="Newest first. Counts come from the uploaded video. Select a session to open its analytics."
        actions={<Button size="sm" variant="ghost" icon={RefreshCw} onClick={() => sessionsState.reload()}>Refresh</Button>}
        bodyClassName="px-3 py-2"
      >
        {sessionsState.loading && !sessionsState.data ? (
          <SkeletonRows rows={4} className="px-2" />
        ) : sessionsState.error ? (
          <div className="p-3">
            <ErrorNotice error={sessionsState.error} onRetry={sessionsState.reload} />
          </div>
        ) : sessions.length ? (
          <SessionList
            sessions={sessions}
            onDelete={removeSession}
            onSelect={(s) => {
              if (s.status === 'queued' || s.status === 'processing') {
                startedAt.current = null
                setTracked(s)
                setTrackId(s.session_id)
                setParams({ session: s.session_id }, { replace: true })
                window.scrollTo({ top: 0, behavior: 'smooth' })
              } else {
                navigate(`/sessions/${s.session_id}`)
              }
            }}
          />
        ) : (
          <EmptyState
            icon={Cctv}
            title="No sessions yet"
            action={
              <Button variant="primary" icon={Upload} onClick={() => document.getElementById('video-drop')?.click()}>
                Upload a video
              </Button>
            }
          >
            Your analysed videos will be listed here. Upload junction footage above to create the first one.
          </EmptyState>
        )}
      </Panel>
    </div>
  )
}
