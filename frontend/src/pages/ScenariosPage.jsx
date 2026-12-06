import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import clsx from 'clsx'
import {
  AlertTriangle,
  ChartLine,
  ChevronDown,
  CircleCheck,
  CircleX,
  Combine,
  Download,
  Eye,
  FileSpreadsheet,
  Trash2,
  Upload,
  WandSparkles,
} from 'lucide-react'
import {
  combineScenarios,
  deleteScenario,
  generateScenario,
  getScenario,
  getScenarioMeasurements,
  getScenarioPresets,
  listScenarios,
  listSessions,
  runSignalControl,
  scenarioCsvUrl,
  uploadScenario,
} from '../lib/api'
import { useApi, useDocumentTitle } from '../lib/hooks'
import { DIRECTIONS, DIRECTION_COLORS, DIRECTION_LABELS } from '../lib/theme'
import { fmtAuto, fmtDate, fmtShortDateTime, fmtTime, fromLocalInput, humanize } from '../lib/format'
import { activeDirections, normalizeRecords, normalizeRun, scenarioName, sessionName } from '../lib/data'
import { TrafficLightIcon } from '../components/icons'
import DropZone from '../components/DropZone'
import MeasurementsTable from '../components/MeasurementsTable'
import { useToast } from '../components/Toast'
import { DirectionCountsChart } from '../components/TrafficCharts'
import {
  Badge,
  Button,
  DataTable,
  EmptyState,
  ErrorNotice,
  Field,
  Input,
  PageHeader,
  Panel,
  ProgressBar,
  Select,
  Skeleton,
  SkeletonRows,
  SkeletonTable,
  StatusBadge,
  Td,
  Th,
} from '../components/ui'

const SOURCE_COLORS = { manual: '#94a3b8', generated: '#8ea2ff', combined: '#2dd4bf', api: '#f472b6' }

// ---------------------------------------------------------------------------
// Validation report
// ---------------------------------------------------------------------------
function issueText(it) {
  if (typeof it === 'string') return { row: null, column: null, message: it }
  return { row: it.row ?? it.line ?? null, column: it.column ?? it.field ?? null, message: it.message ?? it.msg ?? JSON.stringify(it) }
}

function IssueList({ items, tone }) {
  const color = tone === 'error' ? 'text-red-300' : 'text-yellow-200'
  return (
    <ul className="max-h-[260px] space-y-1 overflow-y-auto pr-1">
      {items.map((raw, i) => {
        const it = issueText(raw)
        return (
          <li key={i} className="flex gap-2.5 rounded-md bg-slate-950/40 px-2.5 py-1.5 text-[0.82rem]">
            <span className={clsx('w-[64px] shrink-0 font-medium tnum', color)}>{it.row !== null && it.row !== undefined ? `Row ${it.row}` : 'File'}</span>
            <span className="min-w-0 text-slate-300">
              {it.column && <span className="mr-1.5 rounded bg-slate-800 px-1 py-px text-[0.75rem] text-slate-300">{it.column}</span>}
              {it.message}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

export function ValidationReport({ scenario, validation }) {
  const v = validation || scenario?.validation || {}
  const errors = Array.isArray(v.errors) ? v.errors : []
  const warnings = Array.isArray(v.warnings) ? v.warnings : []
  const status = scenario?.status || (errors.length ? 'invalid' : warnings.length ? 'valid_with_warnings' : 'valid')
  const valid = status !== 'invalid'
  return (
    <div className="space-y-4">
      <div
        className={clsx(
          'flex items-start gap-3 rounded-lg border px-3.5 py-3',
          valid ? (warnings.length ? 'border-yellow-500/30 bg-yellow-500/[0.06]' : 'border-go/30 bg-go/[0.06]') : 'border-red-500/30 bg-red-500/[0.07]',
        )}
      >
        {valid ? <CircleCheck size={20} className={warnings.length ? 'text-yellow-400' : 'text-green-400'} /> : <CircleX size={20} className="text-red-400" />}
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-display text-[1.02rem] font-semibold text-ink">{valid ? 'File accepted' : 'File rejected'}</span>
            <StatusBadge status={status} />
          </div>
          <div className="mt-0.5 text-[0.82rem] text-muted">
            {valid
              ? `${fmtAuto(scenario?.record_count ?? 0)} records stored${scenario?.start_ts ? ` from ${fmtShortDateTime(scenario.start_ts)} to ${fmtTime(scenario.end_ts)}` : ''}.`
              : 'No records were stored. Fix the errors below and upload again.'}
          </div>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3 text-center">
        <div className="rounded-lg border border-line px-3 py-2">
          <div className={clsx('font-display text-[1.4rem] font-semibold tnum', errors.length ? 'text-red-300' : 'text-ink')}>{errors.length}</div>
          <div className="text-[0.75rem] text-faint">errors</div>
        </div>
        <div className="rounded-lg border border-line px-3 py-2">
          <div className={clsx('font-display text-[1.4rem] font-semibold tnum', warnings.length ? 'text-yellow-200' : 'text-ink')}>{warnings.length}</div>
          <div className="text-[0.75rem] text-faint">warnings</div>
        </div>
      </div>
      {errors.length > 0 && (
        <div>
          <div className="mb-1.5 text-[0.82rem] font-medium text-red-300">Errors</div>
          <IssueList items={errors} tone="error" />
        </div>
      )}
      {warnings.length > 0 && (
        <div>
          <div className="mb-1.5 text-[0.82rem] font-medium text-yellow-200">Warnings</div>
          <IssueList items={warnings} tone="warning" />
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Inspector: validation + chart + preview for one scenario
// ---------------------------------------------------------------------------
function ScenarioInspector({ item, onRunSignal, runningId, onClose }) {
  const id = item?.scenario?.scenario_id
  const detail = useApi(() => getScenario(id), [id], { enabled: !!id && !item.validation })
  const scenario = { ...(item.scenario || {}), ...(detail.data?.scenario || detail.data || {}) }
  const valid = scenario.status !== 'invalid'
  const meas = useApi(() => getScenarioMeasurements(id), [id, scenario.status], { enabled: !!id && valid })
  const records = useMemo(() => normalizeRecords(meas.data?.length ? meas.data : item.preview || []), [meas.data, item.preview])
  const preview = useMemo(() => normalizeRecords(item.preview || []), [item.preview])
  const dirs = useMemo(() => activeDirections(records), [records])

  return (
    <Panel
      title={scenarioName(scenario) || 'Scenario'}
      subtitle={
        <span className="flex flex-wrap items-center gap-2">
          <span>{scenario.scenario_id}</span>
          {scenario.source_type && <Badge color={SOURCE_COLORS[scenario.source_type]}>{humanize(scenario.source_type)}</Badge>}
          {scenario.description && <span className="text-faint">{scenario.description}</span>}
        </span>
      }
      actions={
        <>
          {valid && (
            <>
              <Button size="sm" variant="secondary" icon={Download} href={scenarioCsvUrl(id)} download>
                CSV
              </Button>
              <Button size="sm" variant="ghost" icon={ChartLine} to={`/history?a=scenario:${id}`}>
                History
              </Button>
              <Button size="sm" variant="primary" icon={TrafficLightIcon} loading={runningId === id} onClick={() => onRunSignal(id)}>
                Run signal control
              </Button>
            </>
          )}
          <Button size="sm" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      <div className="grid gap-6 xl:grid-cols-12">
        <div className="xl:col-span-4">
          {detail.error && (
            <ErrorNotice
              compact
              className="mb-3"
              error={detail.error}
              onRetry={detail.reload}
              title="Scenario details could not be refreshed"
            />
          )}
          <ValidationReport scenario={scenario} validation={item.validation || scenario.validation} />
        </div>
        <div className="min-w-0 space-y-5 xl:col-span-8">
          {!valid ? (
            <EmptyState icon={AlertTriangle} title="Nothing to chart">
              Invalid files are kept for reference but store no records.
            </EmptyState>
          ) : meas.loading && !item.preview ? (
            <Skeleton className="h-[240px] w-full" />
          ) : (
            <>
              {meas.error && <ErrorNotice compact error={meas.error} onRetry={meas.reload} />}
              {records.length > 0 && <DirectionCountsChart records={records} directions={dirs} showTotal height={240} />}
              <div>
                <div className="mb-2 text-[0.84rem] font-medium text-slate-300">
                  {preview.length ? `Preview, first ${preview.length} records` : 'Records'}
                </div>
                <MeasurementsTable records={preview.length ? preview : records} pageSize={20} maxHeight={320} />
              </div>
            </>
          )}
        </div>
      </div>
    </Panel>
  )
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
export default function ScenariosPage() {
  useDocumentTitle('Scenarios')
  const navigate = useNavigate()
  const toast = useToast()
  const scenariosState = useApi(() => listScenarios(), [])
  const scenarios = scenariosState.data || []
  const presetsState = useApi(() => getScenarioPresets(), [])
  const presets = presetsState.data || []
  const sessionsState = useApi(() => listSessions(), [])
  const singleSessions = (sessionsState.data || []).filter((s) => s.mode === 'single_approach' && s.status === 'completed')

  const [inspect, setInspect] = useState(null) // {scenario, validation?, preview?}
  const [runningId, setRunningId] = useState(null)
  const [actionError, setActionError] = useState(null)

  // Upload
  const [file, setFile] = useState(null)
  const [upName, setUpName] = useState('')
  const [baseTime, setBaseTime] = useState('')
  const [uploading, setUploading] = useState(false)
  const [upPct, setUpPct] = useState(0)
  const [upError, setUpError] = useState(null)
  const [showFormat, setShowFormat] = useState(false)

  const doUpload = async (e) => {
    e.preventDefault()
    if (!file || uploading) return
    const fd = new FormData()
    fd.append('file', file)
    if (upName.trim()) fd.append('scenario_name', upName.trim())
    if (baseTime) fd.append('base_time', fromLocalInput(baseTime))
    setUploading(true)
    setUpError(null)
    setUpPct(0)
    try {
      const res = await uploadScenario(fd, (f) => setUpPct(f * 100))
      const uploaded = res.scenario || res
      setInspect({ scenario: uploaded, validation: res.validation, preview: res.preview })
      setFile(null)
      setUpName('')
      scenariosState.reload({ silent: true })
      if (uploaded?.status === 'invalid') {
        toast.error('The file was rejected and no records were stored. Fix the listed errors and upload again.', {
          title: 'Validation failed',
        })
      } else {
        toast.success(`${fmtAuto(uploaded?.record_count ?? 0)} records stored and ready for the controller.`, {
          title: 'Scenario accepted',
        })
      }
    } catch (err) {
      setUpError(err)
    } finally {
      setUploading(false)
    }
  }

  // Generator
  const [gen, setGen] = useState({ preset: '', duration_seconds: 300, interval_seconds: 5, seed: 42, scenario_name: '', start_time: '' })
  const [generating, setGenerating] = useState(false)
  const [genError, setGenError] = useState(null)
  useEffect(() => {
    if (!gen.preset && presets.length) setGen((g) => ({ ...g, preset: presets[0].id }))
  }, [presets, gen.preset])
  const preset = presets.find((p) => p.id === gen.preset)

  const doGenerate = async (e) => {
    e.preventDefault()
    if (!gen.preset || generating) return
    setGenerating(true)
    setGenError(null)
    try {
      const body = {
        preset: gen.preset,
        duration_seconds: Number(gen.duration_seconds),
        interval_seconds: Number(gen.interval_seconds),
        seed: Number(gen.seed),
      }
      if (gen.scenario_name.trim()) body.scenario_name = gen.scenario_name.trim()
      if (gen.start_time) body.start_time = fromLocalInput(gen.start_time)
      const res = await generateScenario(body)
      const generated = res.scenario || res
      setInspect({ scenario: generated, validation: res.validation, preview: res.preview })
      scenariosState.reload({ silent: true })
      toast.success(`Preset ${humanize(gen.preset)} generated with ${fmtAuto(generated?.record_count ?? 0)} records.`, {
        title: 'Scenario generated',
      })
    } catch (err) {
      setGenError(err)
    } finally {
      setGenerating(false)
    }
  }

  // Combine
  const [combo, setCombo] = useState({ scenario_name: '', north: '', south: '', east: '', west: '' })
  const [combining, setCombining] = useState(false)
  const [comboError, setComboError] = useState(null)
  const [comboTouched, setComboTouched] = useState(false)
  useEffect(() => {
    // Pre-fill each direction with the newest single-approach session filmed for it.
    if (comboTouched || !singleSessions.length) return
    setCombo((c) => {
      const next = { ...c }
      for (const d of DIRECTIONS) if (!next[d]) next[d] = singleSessions.find((s) => s.direction === d)?.session_id || ''
      return next
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionsState.data])
  const comboCount = DIRECTIONS.filter((d) => combo[d]).length

  const doCombine = async (e) => {
    e.preventDefault()
    if (!comboCount || combining) return
    setCombining(true)
    setComboError(null)
    try {
      const body = { scenario_name: combo.scenario_name.trim() || `Combined junction ${fmtDate(new Date())}` }
      for (const d of DIRECTIONS) if (combo[d]) body[`${d}_session_id`] = combo[d]
      const res = await combineScenarios(body)
      setInspect({ scenario: res.scenario || res, validation: res.validation || res.scenario?.validation, preview: res.preview })
      scenariosState.reload({ silent: true })
      toast.success(`Merged ${comboCount} approach${comboCount > 1 ? 'es' : ''} into one junction scenario.`, {
        title: 'Scenarios combined',
      })
    } catch (err) {
      setComboError(err)
    } finally {
      setCombining(false)
    }
  }

  const runSignal = async (id) => {
    if (runningId) return
    setRunningId(id)
    setActionError(null)
    try {
      const res = normalizeRun(await runSignalControl({ source_type: 'scenario', source_id: id }))
      toast.success('Adaptive run saved. Opening its decisions.', { title: 'Signal control finished' })
      if (res.runId) navigate(`/signal?run=${res.runId}`)
      else navigate(`/signal?source_type=scenario&source_id=${id}`)
    } catch (err) {
      setActionError(err)
    } finally {
      setRunningId(null)
    }
  }

  const remove = async (s) => {
    if (!window.confirm(`Delete scenario "${scenarioName(s)}" and its records?`)) return
    try {
      await deleteScenario(s.scenario_id)
      if (inspect?.scenario?.scenario_id === s.scenario_id) setInspect(null)
      scenariosState.reload({ silent: true })
      toast.success(`Scenario ${scenarioName(s)} deleted.`)
    } catch (err) {
      toast.error(err.message || 'The scenario could not be deleted.', { title: 'Delete failed' })
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Scenarios"
        description="Traffic test data for the signal controller: upload TXT/CSV files, generate synthetic traffic, or merge single-approach videos into one junction."
      />

      {actionError && <ErrorNotice error={actionError} title="Action failed" onDismiss={() => setActionError(null)} />}

      <div className="grid gap-6 xl:grid-cols-3">
        {/* Upload */}
        <Panel title="Upload a TXT or CSV file" subtitle="Checked row by row before anything is stored.">
          <form onSubmit={doUpload} className="space-y-4">
            <DropZone
              file={file}
              onFile={setFile}
              accept=".csv,.txt,text/csv,text/plain"
              extensions={['.csv', '.txt']}
              disabled={uploading}
              icon={FileSpreadsheet}
              compact
              title="Drop a .csv or .txt file"
              hint="Comma, semicolon, tab, pipe or space separated"
            />
            <Field label="Scenario name (optional)" htmlFor="up-name">
              <Input id="up-name" value={upName} onChange={(e) => setUpName(e.target.value)} placeholder="Defaults to the file name" />
            </Field>
            <Field label="Base time (optional)" htmlFor="up-base" hint="Only used when timestamps are plain second offsets (0, 5, 10…).">
              <Input id="up-base" type="datetime-local" step="1" value={baseTime} onChange={(e) => setBaseTime(e.target.value)} />
            </Field>
            {uploading && <ProgressBar value={upPct} color="#8ea2ff" label="Upload progress" />}
            {upError && <ErrorNotice compact error={upError} />}
            <div className="flex items-center gap-3">
              <Button type="submit" variant="primary" icon={Upload} loading={uploading} disabled={!file}>
                Upload and validate
              </Button>
              <button type="button" onClick={() => setShowFormat((s) => !s)} className="inline-flex items-center gap-1 text-[0.82rem] text-muted hover:text-ink" aria-expanded={showFormat}>
                <ChevronDown size={14} className={clsx('transition-transform', showFormat && 'rotate-180')} />
                File format
              </button>
            </div>
            {showFormat && (
              <div className="space-y-2 text-[0.8rem] text-muted">
                <pre className="overflow-x-auto rounded-lg border border-line bg-slate-950/60 p-3 text-[0.75rem] leading-relaxed text-slate-300">
{`timestamp,north,south,east,west,north_density,south_density,east_density,west_density
2026-12-05T10:00:00,60,10,20,5,high,low,medium,low
2026-12-05T10:00:05,65,12,15,3,high,low,medium,low`}
                </pre>
                <p>
                  Density columns are optional (derived from counts when missing). Long format <code className="text-slate-300">timestamp,direction,count</code> also works.
                  Timestamps may be ISO date-times, times of day or second offsets. Lines starting with # are ignored.
                </p>
              </div>
            )}
          </form>
        </Panel>

        {/* Generator */}
        <Panel title="Generate test traffic" subtitle="Deterministic: the same preset and seed always give the same data.">
          <form onSubmit={doGenerate} className="space-y-4">
            <Field label="Preset" htmlFor="gen-preset" hint={preset?.description}>
              {presetsState.error ? (
                <ErrorNotice compact error={presetsState.error} onRetry={presetsState.reload} />
              ) : (
                <Select id="gen-preset" value={gen.preset} onChange={(e) => setGen({ ...gen, preset: e.target.value })} disabled={!presets.length}>
                  {!presets.length && <option value="">{presetsState.loading ? 'Loading presets…' : 'No presets available'}</option>}
                  {presets.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name || humanize(p.id)}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <div className="grid grid-cols-3 gap-3">
              <Field label="Duration (s)" htmlFor="gen-dur">
                <Input id="gen-dur" type="number" min="10" step="5" value={gen.duration_seconds} onChange={(e) => setGen({ ...gen, duration_seconds: e.target.value })} />
              </Field>
              <Field label="Interval (s)" htmlFor="gen-int">
                <Input id="gen-int" type="number" min="1" step="1" value={gen.interval_seconds} onChange={(e) => setGen({ ...gen, interval_seconds: e.target.value })} />
              </Field>
              <Field label="Seed" htmlFor="gen-seed">
                <Input id="gen-seed" type="number" step="1" value={gen.seed} onChange={(e) => setGen({ ...gen, seed: e.target.value })} />
              </Field>
            </div>
            <Field label="Scenario name (optional)" htmlFor="gen-name">
              <Input id="gen-name" value={gen.scenario_name} onChange={(e) => setGen({ ...gen, scenario_name: e.target.value })} placeholder={preset ? `${preset.name || preset.id}, seed ${gen.seed}` : ''} />
            </Field>
            <Field label="Start time (optional)" htmlFor="gen-start" hint="Defaults to 2026-12-05 10:00:00.">
              <Input id="gen-start" type="datetime-local" step="1" value={gen.start_time} onChange={(e) => setGen({ ...gen, start_time: e.target.value })} />
            </Field>
            {genError && <ErrorNotice compact error={genError} />}
            <Button type="submit" variant="primary" icon={WandSparkles} loading={generating} disabled={!gen.preset}>
              Generate scenario
            </Button>
          </form>
        </Panel>

        {/* Combine */}
        <Panel title="Combine approach videos" subtitle="Four single-approach cameras become one four-way junction, aligned by interval.">
          <form onSubmit={doCombine} className="space-y-4">
            {sessionsState.loading && !sessionsState.data ? (
              <SkeletonRows rows={2} avatar={false} />
            ) : sessionsState.error ? (
              <ErrorNotice compact error={sessionsState.error} onRetry={sessionsState.reload} />
            ) : !singleSessions.length ? (
              <EmptyState icon={Combine} title="No single-approach sessions" className="py-6">
                Analyse videos with the Single approach camera view on the Video monitoring page first.
              </EmptyState>
            ) : (
              <>
                {DIRECTIONS.map((d) => (
                  <Field key={d} label={<span style={{ color: DIRECTION_COLORS[d] }}>{DIRECTION_LABELS[d]} approach</span>} htmlFor={`combo-${d}`}>
                    <Select
                      id={`combo-${d}`}
                      value={combo[d]}
                      onChange={(e) => {
                        setComboTouched(true)
                        setCombo({ ...combo, [d]: e.target.value })
                      }}
                    >
                      <option value="">None (counts as 0)</option>
                      {singleSessions.map((s) => (
                        <option key={s.session_id} value={s.session_id}>
                          {sessionName(s)} ({s.direction}, {fmtShortDateTime(s.created_at)})
                        </option>
                      ))}
                    </Select>
                  </Field>
                ))}
                <Field label="Scenario name" htmlFor="combo-name">
                  <Input id="combo-name" value={combo.scenario_name} onChange={(e) => setCombo({ ...combo, scenario_name: e.target.value })} placeholder={`Combined junction ${fmtDate(new Date())}`} />
                </Field>
                {comboError && <ErrorNotice compact error={comboError} />}
                <Button type="submit" variant="primary" icon={Combine} loading={combining} disabled={!comboCount}>
                  Combine {comboCount ? `${comboCount} approach${comboCount > 1 ? 'es' : ''}` : ''}
                </Button>
              </>
            )}
          </form>
        </Panel>
      </div>

      {inspect ? (
        <ScenarioInspector
          key={inspect.scenario?.scenario_id}
          item={inspect}
          runningId={runningId}
          onRunSignal={runSignal}
          onClose={() => setInspect(null)}
        />
      ) : null}

      <Panel title="Saved scenarios" subtitle="Newest first" bodyClassName="p-0">
        {scenariosState.loading && !scenariosState.data ? (
          <div className="p-5">
            <SkeletonTable rows={6} cols={7} />
          </div>
        ) : scenariosState.error ? (
          <div className="p-5">
            <ErrorNotice error={scenariosState.error} onRetry={scenariosState.reload} />
          </div>
        ) : !scenarios.length ? (
          <div className="p-4">
            <EmptyState icon={FileSpreadsheet} title="No scenarios yet">
              Upload a file, generate a preset, or combine approach videos above. Valid files appear here with their records.
            </EmptyState>
          </div>
        ) : (
          <DataTable className="rounded-none border-0" maxHeight={560}>
            <thead>
              <tr>
                <Th>Name</Th>
                <Th>Type</Th>
                <Th>Status</Th>
                <Th align="right">Records</Th>
                <Th>Time range</Th>
                <Th>Created</Th>
                <Th align="right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {scenarios.map((s) => {
                const valid = s.status !== 'invalid'
                const selected = inspect?.scenario?.scenario_id === s.scenario_id
                return (
                  <tr key={s.scenario_id} className={clsx('transition-colors duration-100', selected ? 'bg-slate-700/30' : 'hover:bg-slate-800/30')}>
                    <Td className="max-w-[280px]">
                      <button type="button" className="block max-w-full truncate text-left font-medium text-ink hover:underline" onClick={() => setInspect({ scenario: s })} title={scenarioName(s)}>
                        {scenarioName(s)}
                      </button>
                      <div className="truncate text-[0.74rem] text-faint">{s.file_name && s.file_name !== s.scenario_name ? s.file_name : s.scenario_id}</div>
                    </Td>
                    <Td>
                      <Badge color={SOURCE_COLORS[s.source_type]}>{humanize(s.source_type || 'manual')}</Badge>
                    </Td>
                    <Td>
                      <StatusBadge status={s.status} />
                    </Td>
                    <Td align="right">{fmtAuto(s.record_count)}</Td>
                    <Td className="whitespace-nowrap text-[0.82rem] tnum">
                      {s.start_ts ? `${fmtShortDateTime(s.start_ts)} – ${fmtTime(s.end_ts)}` : '—'}
                    </Td>
                    <Td className="whitespace-nowrap text-[0.82rem] text-muted">{fmtShortDateTime(s.created_at)}</Td>
                    <Td align="right" className="whitespace-nowrap">
                      <div className="inline-flex items-center gap-1">
                        <Button size="icon" variant="ghost" icon={Eye} onClick={() => setInspect({ scenario: s })} aria-label="View" title="View validation and records" />
                        <Button size="icon" variant="ghost" icon={Download} href={scenarioCsvUrl(s.scenario_id)} download disabled={!valid} aria-label="Download CSV" title="Download CSV" />
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={TrafficLightIcon}
                          loading={runningId === s.scenario_id}
                          disabled={!valid || (runningId && runningId !== s.scenario_id)}
                          onClick={() => runSignal(s.scenario_id)}
                        >
                          Run signal
                        </Button>
                        <Button size="icon" variant="ghost" icon={Trash2} onClick={() => remove(s)} aria-label="Delete" title="Delete scenario" className="hover:text-red-300" />
                      </div>
                    </Td>
                  </tr>
                )
              })}
            </tbody>
          </DataTable>
        )}
      </Panel>
    </div>
  )
}
