import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import clsx from 'clsx'
import { CartesianGrid, Line, LineChart, Tooltip, XAxis, YAxis } from 'recharts'
import { Cctv, ChartLine, Download, FileSpreadsheet, GitCompareArrows, Search, Upload, X } from 'lucide-react'
import { getSourceMeasurements, listScenarios, listSessions, sourceCsvUrl } from '../lib/api'
import { useApi, useDocumentTitle } from '../lib/hooks'
import { COMPARE_COLORS, DIRECTIONS, DIRECTION_COLORS, DIRECTION_LABELS } from '../lib/theme'
import { fmtAuto, fmtClock, fmtDateTime, fmtShortDateTime, fmtTime } from '../lib/format'
import { activeDirections, downsample, normalizeRecords, scenarioName, scenarioSourceLabel, sessionName } from '../lib/data'
import { ChartFrame, ChartTooltip, axisProps, cursorProps, gridProps } from '../components/charts'
import MeasurementsTable from '../components/MeasurementsTable'
import { DensityStrip, DirectionCountsChart } from '../components/TrafficCharts'
import { usableScenarios, usableSessions } from '../components/SourcePicker'
import {
  Badge,
  Button,
  EmptyState,
  ErrorNotice,
  Input,
  Kpi,
  PageHeader,
  Panel,
  Segmented,
  Skeleton,
  SkeletonRows,
  SkeletonTable,
  StatusBadge,
} from '../components/ui'

const parseRef = (s) => {
  if (!s) return null
  const [kind, ...rest] = s.split(':')
  const id = rest.join(':')
  return kind && id ? { kind, id } : null
}
const refKey = (r) => (r ? `${r.kind}:${r.id}` : '')

function useSourceRecords(ref) {
  return useApi(() => getSourceMeasurements(ref.kind, ref.id), [refKey(ref)], { enabled: !!ref })
}

function SourceRow({ item, kind, isA, isB, onPickA, onPickB }) {
  const name = kind === 'session' ? sessionName(item) : scenarioName(item)
  const Icon = kind === 'session' ? Cctv : FileSpreadsheet
  return (
    <li
      className={clsx(
        'group flex items-center gap-2 rounded-lg px-2 py-2 transition-colors duration-100',
        isA ? 'bg-slate-700/40' : 'hover:bg-slate-800/40',
      )}
    >
      <button type="button" onClick={onPickA} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-md border border-line bg-slate-950/40 text-muted">
          <Icon size={15} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[0.88rem] font-medium text-ink" title={name}>
            {name}
          </span>
          <span className="block truncate text-[0.74rem] text-muted">
            {kind === 'session'
              ? `${item.mode === 'single_approach' ? `Single approach, ${item.direction}` : 'Intersection'}, ${fmtShortDateTime(item.created_at)}`
              : `${scenarioSourceLabel(item)}${item.record_count !== undefined ? `, ${item.record_count} records` : ''}`}
          </span>
        </span>
      </button>
      {isA && <Badge color={COMPARE_COLORS[0]}>A</Badge>}
      {isB && <Badge color={COMPARE_COLORS[1]}>B</Badge>}
      {!isA && (
        <button
          type="button"
          onClick={onPickB}
          className={clsx(
            'rounded-md px-1.5 py-1 text-[0.74rem] font-medium transition',
            isB ? 'text-accent' : 'text-faint opacity-0 hover:text-ink group-hover:opacity-100 focus:opacity-100',
          )}
          title={isB ? 'Remove from comparison' : 'Compare with A'}
        >
          {isB ? 'Remove' : 'Compare'}
        </button>
      )}
    </li>
  )
}

function CompareChart({ a, b, aName, bName, metric }) {
  const rows = useMemo(() => {
    const map = new Map()
    const add = (recs, key) => {
      for (const r of recs) {
        const off = Math.round(r.offset ?? r.index)
        const row = map.get(off) || { offset: off }
        row[key] = metric === 'total' ? r.total : r.counts[metric]
        map.set(off, row)
      }
    }
    add(a, 'a')
    add(b, 'b')
    return downsample([...map.values()].sort((x, y) => x.offset - y.offset), 900)
  }, [a, b, metric])
  return (
    <ChartFrame height={300} label={`Vehicle counts of ${aName} compared with ${bName}`}>
      <LineChart data={rows} margin={{ top: 6, right: 12, bottom: 0, left: -12 }}>
        <CartesianGrid {...gridProps} />
        <XAxis {...axisProps} dataKey="offset" type="number" domain={['dataMin', 'dataMax']} tickFormatter={fmtClock} minTickGap={30} />
        <YAxis {...axisProps} allowDecimals={false} />
        <Tooltip content={<ChartTooltip unit="veh" labelFormatter={(l) => `+${fmtClock(l)} from start`} />} cursor={cursorProps} />
        <Line type="monotone" dataKey="a" name={`A: ${aName}`} stroke={COMPARE_COLORS[0]} strokeWidth={2} dot={false} connectNulls isAnimationActive={false} />
        <Line type="monotone" dataKey="b" name={`B: ${bName}`} stroke={COMPARE_COLORS[1]} strokeWidth={2} strokeDasharray="6 4" dot={false} connectNulls isAnimationActive={false} />
      </LineChart>
    </ChartFrame>
  )
}

export default function HistoryPage() {
  useDocumentTitle('Traffic history')
  const [params, setParams] = useSearchParams()
  const a = parseRef(params.get('a'))
  const b = parseRef(params.get('b'))
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [metric, setMetric] = useState('total')

  const sessionsState = useApi(() => listSessions(), [])
  const scenariosState = useApi(() => listScenarios(), [])
  const sessions = usableSessions(sessionsState.data || [])
  const scenarios = usableScenarios(scenariosState.data || [])

  const findItem = (ref) => {
    if (!ref) return null
    return ref.kind === 'session'
      ? sessions.find((s) => s.session_id === ref.id)
      : scenarios.find((s) => s.scenario_id === ref.id)
  }
  const nameOf = (ref) => {
    const it = findItem(ref)
    if (!it) return ref?.id || ''
    return ref.kind === 'session' ? sessionName(it) : scenarioName(it)
  }

  const aState = useSourceRecords(a)
  const bState = useSourceRecords(b)
  const aRecs = useMemo(() => normalizeRecords(aState.data || []), [aState.data])
  const bRecs = useMemo(() => normalizeRecords(bState.data || []), [bState.data])
  const dirs = useMemo(() => activeDirections(aRecs), [aRecs])

  const setRefs = (na, nb) => {
    const next = {}
    if (na) next.a = refKey(na)
    if (nb && refKey(nb) !== refKey(na)) next.b = refKey(nb)
    setParams(next, { replace: true })
  }

  const q = query.trim().toLowerCase()
  const match = (name) => !q || name.toLowerCase().includes(q)
  const listSessionsShown = filter === 'scenario' ? [] : sessions.filter((s) => match(sessionName(s)))
  const listScenariosShown = filter === 'session' ? [] : scenarios.filter((s) => match(scenarioName(s)))
  const listsLoading = (sessionsState.loading && !sessionsState.data) || (scenariosState.loading && !scenariosState.data)
  const listError = sessionsState.error || scenariosState.error

  const stats = useMemo(() => {
    if (!aRecs.length) return null
    const totals = aRecs.map((r) => r.total)
    const peakIdx = totals.indexOf(Math.max(...totals))
    return {
      count: aRecs.length,
      start: aRecs[0].timestamp,
      end: aRecs[aRecs.length - 1].timestamp,
      sum: totals.reduce((x, y) => x + y, 0),
      avg: totals.reduce((x, y) => x + y, 0) / totals.length,
      peak: totals[peakIdx],
      peakAt: aRecs[peakIdx]?.timestamp,
    }
  }, [aRecs])

  const aItem = findItem(a)

  return (
    <div className="space-y-6">
      <PageHeader
        title="Traffic history"
        description="Every stored time series: video sessions and scenario files. Session rows are measured from the uploaded video; scenario rows come from the file you uploaded, or are synthetic when generated from a preset."
      />

      <div className="grid gap-6 xl:grid-cols-12">
        <Panel className="xl:col-span-4 xl:self-start" title="Sources" subtitle="Select a source for A. Use Compare to add B." bodyClassName="p-3">
          <div className="mb-3 space-y-2.5 px-1">
            <Segmented
              size="sm"
              ariaLabel="Filter sources"
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: 'All' },
                { value: 'session', label: 'Video sessions' },
                { value: 'scenario', label: 'Scenarios' },
              ]}
            />
            <div className="relative">
              <Search size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
              <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by name" className="pl-8" aria-label="Search sources" />
            </div>
          </div>
          {listsLoading ? (
            <SkeletonRows rows={5} className="px-1" />
          ) : listError ? (
            <ErrorNotice error={listError} onRetry={() => { sessionsState.reload(); scenariosState.reload() }} />
          ) : !listSessionsShown.length && !listScenariosShown.length ? (
            <EmptyState
              icon={ChartLine}
              title={q ? 'No matches' : 'No time series yet'}
              className="py-8"
              action={
                q ? (
                  <Button size="sm" variant="secondary" icon={X} onClick={() => setQuery('')}>
                    Clear search
                  </Button>
                ) : (
                  <Button size="sm" variant="primary" icon={Upload} to="/monitor">
                    Analyse a video
                  </Button>
                )
              }
            >
              {q ? 'Try another name, or clear the search to see every source.' : 'Analyse a video or add a scenario to build traffic history.'}
            </EmptyState>
          ) : (
            <div className="max-h-[640px] space-y-3 overflow-y-auto pr-1">
              {listSessionsShown.length > 0 && (
                <div>
                  <div className="px-2 pb-1 text-[0.74rem] font-medium text-faint">Video sessions</div>
                  <ul>
                    {listSessionsShown.map((s) => {
                      const ref = { kind: 'session', id: s.session_id }
                      return (
                        <SourceRow
                          key={s.session_id}
                          item={s}
                          kind="session"
                          isA={refKey(a) === refKey(ref)}
                          isB={refKey(b) === refKey(ref)}
                          onPickA={() => setRefs(ref, b)}
                          onPickB={() => (refKey(b) === refKey(ref) ? setRefs(a, null) : setRefs(a || ref, a ? ref : null))}
                        />
                      )
                    })}
                  </ul>
                </div>
              )}
              {listScenariosShown.length > 0 && (
                <div>
                  <div className="px-2 pb-1 text-[0.74rem] font-medium text-faint">Scenarios</div>
                  <ul>
                    {listScenariosShown.map((s) => {
                      const ref = { kind: 'scenario', id: s.scenario_id }
                      return (
                        <SourceRow
                          key={s.scenario_id}
                          item={s}
                          kind="scenario"
                          isA={refKey(a) === refKey(ref)}
                          isB={refKey(b) === refKey(ref)}
                          onPickA={() => setRefs(ref, b)}
                          onPickB={() => (refKey(b) === refKey(ref) ? setRefs(a, null) : setRefs(a || ref, a ? ref : null))}
                        />
                      )
                    })}
                  </ul>
                </div>
              )}
            </div>
          )}
        </Panel>

        <div className="min-w-0 space-y-6 xl:col-span-8">
          {!a ? (
            <Panel>
              <EmptyState icon={ChartLine} title="Choose a source" className="py-16">
                Pick a video session or scenario on the left to see its vehicle counts over time.
              </EmptyState>
            </Panel>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Badge color={COMPARE_COLORS[0]}>A</Badge>
                    <h2 className="truncate font-display text-[1.25rem] font-semibold">{nameOf(a)}</h2>
                    {aItem?.status && <StatusBadge status={aItem.status} />}
                  </div>
                  <p className="mt-0.5 text-[0.82rem] text-muted">
                    {a.kind === 'session' ? 'Video session' : 'Scenario'} {a.id}
                    {stats ? `, ${fmtDateTime(stats.start)} to ${fmtTime(stats.end)}` : ''}
                  </p>
                </div>
                <div className="flex gap-2">
                  {a.kind === 'session' && (
                    <Button size="sm" variant="ghost" to={`/sessions/${a.id}`}>
                      Session analytics
                    </Button>
                  )}
                  <Button size="sm" variant="secondary" icon={Download} href={sourceCsvUrl(a.kind, a.id)} download>
                    Download CSV
                  </Button>
                </div>
              </div>

              {aState.error && <ErrorNotice error={aState.error} onRetry={aState.reload} />}

              {stats && (
                <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                  <Kpi label="Records" value={fmtAuto(stats.count)} />
                  <Kpi label="Vehicles (sum of records)" value={fmtAuto(stats.sum)} />
                  <Kpi label="Average per record" value={fmtAuto(Math.round(stats.avg * 10) / 10)} unit="veh" />
                  <Kpi label="Peak record" value={fmtAuto(stats.peak)} unit="veh" hint={`at ${fmtTime(stats.peakAt)}`} />
                </div>
              )}

              {b ? (
                <Panel
                  title="Comparison"
                  subtitle="Aligned by time since each source's first record."
                  actions={
                    <>
                      <Segmented
                        size="sm"
                        ariaLabel="Compared value"
                        value={metric}
                        onChange={setMetric}
                        options={[{ value: 'total', label: 'Total' }, ...DIRECTIONS.map((d) => ({ value: d, label: DIRECTION_LABELS[d] }))]}
                      />
                      <Button size="sm" variant="ghost" icon={X} onClick={() => setRefs(a, null)}>
                        Stop comparing
                      </Button>
                    </>
                  }
                >
                  <div className="mb-3 flex flex-wrap gap-4 text-[0.82rem]">
                    <span className="inline-flex items-center gap-2 text-slate-200">
                      <span className="h-0.5 w-5" style={{ backgroundColor: COMPARE_COLORS[0] }} /> A: {nameOf(a)}
                    </span>
                    <span className="inline-flex items-center gap-2 text-slate-200">
                      <span className="h-0.5 w-5 border-t-2 border-dashed" style={{ borderColor: COMPARE_COLORS[1] }} /> B: {nameOf(b)}
                    </span>
                    {metric !== 'total' && <span style={{ color: DIRECTION_COLORS[metric] }}>{DIRECTION_LABELS[metric]} approach</span>}
                  </div>
                  {aState.loading || bState.loading ? (
                    <Skeleton className="h-[300px] w-full" />
                  ) : bState.error ? (
                    <ErrorNotice error={bState.error} onRetry={bState.reload} />
                  ) : (
                    <CompareChart a={aRecs} b={bRecs} aName={nameOf(a)} bName={nameOf(b)} metric={metric} />
                  )}
                </Panel>
              ) : (
                <div className="flex items-center gap-2 rounded-lg border border-dashed border-line px-4 py-2.5 text-[0.84rem] text-muted">
                  <GitCompareArrows size={16} className="text-faint" />
                  To compare, hover another source in the list and choose Compare.
                </div>
              )}

              <Panel title="Vehicles per approach over time" subtitle="A's records, one line per approach">
                {aState.loading ? (
                  <Skeleton className="h-[290px] w-full" />
                ) : aRecs.length ? (
                  <DirectionCountsChart records={aRecs} directions={dirs} showTotal height={290} />
                ) : (
                  <EmptyState title="No records">This source has no stored measurements.</EmptyState>
                )}
              </Panel>

              {aRecs.length > 0 && (
                <Panel title="Density level per record">
                  <DensityStrip records={aRecs} directions={dirs} />
                </Panel>
              )}

              <Panel title="Records" subtitle="As stored in the database">
                {aState.loading ? (
                  <SkeletonTable rows={6} cols={6} />
                ) : aState.error ? (
                  <ErrorNotice error={aState.error} onRetry={aState.reload} />
                ) : (
                  <MeasurementsTable records={aRecs} pageSize={50} />
                )}
              </Panel>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
