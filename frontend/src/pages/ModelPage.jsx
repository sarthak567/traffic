import { useCallback, useEffect, useMemo, useState } from 'react'
import { Bar, BarChart, CartesianGrid, Cell, Tooltip, XAxis, YAxis } from 'recharts'
import { BrainCircuit, ChevronLeft, ChevronRight, Gauge, Hourglass, ImageOff, Images, Target, X } from 'lucide-react'
import { apiUrl, getModel } from '../lib/api'
import { useApi, useDocumentTitle } from '../lib/hooks'
import { CLASS_COLORS, CLASS_LABELS } from '../lib/theme'
import { fmtAuto, fmtDateTime, humanize } from '../lib/format'
import { useHealth } from '../components/Layout'
import { ChartFrame, ChartTooltip, axisProps, barCursor, gridProps } from '../components/charts'
import { DataTable, EmptyState, ErrorNotice, KeyValues, Kpi, PageHeader, PageSkeleton, Panel, Td, Th } from '../components/ui'

// ---------------------------------------------------------------------------
// Value formatting helpers for an unknown-but-JSON model card
// ---------------------------------------------------------------------------
const RATIO_KEY = /(precision|recall|map|accuracy|f1|iou|share|ratio|_pct_frac)/i
const isScalar = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v)
const isPlainObject = (v) => v && typeof v === 'object' && !Array.isArray(v)

function fmtValue(key, v) {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  if (typeof v === 'number') {
    if (RATIO_KEY.test(String(key)) && v >= 0 && v <= 1) return `${(v * 100).toFixed(1)}%`
    if (/(_ms|ms$|latency)/i.test(String(key))) return `${fmtAuto(v)} ms`
    return fmtAuto(v)
  }
  const s = String(v)
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return fmtDateTime(s)
  return s
}

function labelOf(key) {
  const k = String(key)
  const map = {
    map50: 'mAP@0.5',
    'map50-95': 'mAP@0.5:0.95',
    map50_95: 'mAP@0.5:0.95',
    map: 'mAP@0.5:0.95',
    mp: 'Precision',
    mr: 'Recall',
    imgsz: 'Image size',
    lr0: 'Initial learning rate',
    fps: 'FPS',
    gt: 'Ground truth',
    mae: 'MAE',
    mape: 'MAPE',
  }
  if (map[k.toLowerCase()]) return map[k.toLowerCase()]
  if (/^metrics\//i.test(k)) return labelOf(k.replace(/^metrics\//i, '').replace(/\(B\)$/, ''))
  return humanize(k)
}

/** Find the first numeric value under any of the given key patterns. */
function pick(obj, patterns) {
  if (!isPlainObject(obj)) return undefined
  for (const p of patterns) {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'number' && p.test(k)) return v
    }
  }
  return undefined
}

const P_PREC = [/^precision$/i, /^metrics\/precision/i, /^mp$/i, /^p$/i]
const P_REC = [/^recall$/i, /^metrics\/recall/i, /^mr$/i, /^r$/i]
const P_M50 = [/^map_?50$/i, /^map@0\.5$/i, /^metrics\/mAP50\(B\)$/i, /^map50$/i, /^mAP50$/i]
const P_M5095 = [/^map_?50[-_:]?95$/i, /^map@0\.5:0\.95$/i, /^metrics\/mAP50-95\(B\)$/i, /^map$/i]

function asPct(v) {
  if (v === undefined || v === null) return '—'
  return v <= 1 ? `${(v * 100).toFixed(1)}` : fmtAuto(v)
}

/** Generic renderer: object -> key/values + nested tables; array of objects -> table. */
function AutoValue({ value, depth = 0 }) {
  if (isScalar(value)) return <span className="text-slate-200">{fmtValue('', value)}</span>
  if (Array.isArray(value)) {
    if (!value.length) return <span className="text-faint">—</span>
    if (value.every(isScalar)) return <span className="text-slate-200">{value.map((v) => fmtValue('', v)).join(', ')}</span>
    if (value.every(isPlainObject)) return <AutoTable rows={value} />
    return <pre className="overflow-x-auto text-[0.75rem] text-slate-300">{JSON.stringify(value, null, 2)}</pre>
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value)
    const scalars = entries.filter(([, v]) => isScalar(v) || (Array.isArray(v) && v.every(isScalar)))
    const nested = entries.filter(([, v]) => !(isScalar(v) || (Array.isArray(v) && v.every(isScalar))))
    const objOfObjs = entries.length > 0 && entries.every(([, v]) => isPlainObject(v) && Object.values(v).every(isScalar))
    if (objOfObjs) return <AutoTable rows={entries.map(([k, v]) => ({ name: k, ...v }))} />
    return (
      <div className="space-y-4">
        {scalars.length > 0 && (
          <KeyValues
            cols={depth === 0 ? 3 : 2}
            items={scalars.map(([k, v]) => [labelOf(k), Array.isArray(v) ? v.map((x) => fmtValue(k, x)).join(', ') : fmtValue(k, v)])}
          />
        )}
        {nested.map(([k, v]) => (
          <div key={k}>
            <div className="mb-2 text-[0.84rem] font-semibold text-slate-300">{labelOf(k)}</div>
            <AutoValue value={v} depth={depth + 1} />
          </div>
        ))}
      </div>
    )
  }
  return null
}

function AutoTable({ rows }) {
  const cols = []
  for (const r of rows) for (const k of Object.keys(r)) if (!cols.includes(k)) cols.push(k)
  return (
    <DataTable maxHeight={420}>
      <thead>
        <tr>
          {cols.map((c) => (
            <Th key={c} align={rows.some((r) => typeof r[c] === 'number') ? 'right' : 'left'}>
              {labelOf(c)}
            </Th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i} className="hover:bg-slate-800/30">
            {cols.map((c) => {
              const v = r[c]
              const isClass = (c === 'name' || c === 'class') && CLASS_COLORS[v]
              return (
                <Td key={c} align={typeof v === 'number' ? 'right' : 'left'}>
                  {isClass ? (
                    <span className="inline-flex items-center gap-2 font-medium" style={{ color: CLASS_COLORS[v] }}>
                      <span className="h-2 w-2 rounded-full" style={{ backgroundColor: CLASS_COLORS[v] }} />
                      {CLASS_LABELS[v] || v}
                    </span>
                  ) : isScalar(v) ? (
                    fmtValue(c, v)
                  ) : (
                    <span className="text-[0.78rem] text-muted">{JSON.stringify(v)}</span>
                  )}
                </Td>
              )
            })}
          </tr>
        ))}
      </tbody>
    </DataTable>
  )
}

// ---------------------------------------------------------------------------
// Per-class metrics + dataset composition
// ---------------------------------------------------------------------------
function perClassRows(card) {
  const src = card.per_class || card.class_metrics || card.metrics?.per_class || card.test?.per_class || card.val?.per_class
  if (!src) return null
  if (Array.isArray(src)) return src.map((r) => ({ name: r.name ?? r.class ?? r.label, ...r }))
  if (isPlainObject(src)) return Object.entries(src).map(([k, v]) => ({ name: k, ...(isPlainObject(v) ? v : { value: v }) }))
  return null
}

function PerClassChart({ rows }) {
  const data = rows.map((r) => ({
    name: CLASS_LABELS[r.name] || r.name,
    key: r.name,
    map50: pick(r, P_M50),
    map5095: pick(r, P_M5095),
  }))
  if (!data.some((d) => d.map50 !== undefined)) return null
  return (
    <ChartFrame height={220}>
      <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -12 }} barGap={3}>
        <CartesianGrid {...gridProps} />
        <XAxis {...axisProps} dataKey="name" />
        <YAxis {...axisProps} domain={[0, 1]} tickFormatter={(v) => `${Math.round(v * 100)}%`} />
        <Tooltip cursor={barCursor} content={<ChartTooltip formatter={(v) => `${(v * 100).toFixed(1)}%`} />} />
        <Bar dataKey="map50" name="mAP@0.5" radius={[4, 4, 0, 0]} isAnimationActive={false}>
          {data.map((d) => (
            <Cell key={d.key} fill={CLASS_COLORS[d.key] || '#94a3b8'} />
          ))}
        </Bar>
        <Bar dataKey="map5095" name="mAP@0.5:0.95" radius={[4, 4, 0, 0]} isAnimationActive={false}>
          {data.map((d) => (
            <Cell key={d.key} fill={CLASS_COLORS[d.key] || '#94a3b8'} fillOpacity={0.45} />
          ))}
        </Bar>
      </BarChart>
    </ChartFrame>
  )
}

function DatasetSection({ dataset }) {
  if (!isPlainObject(dataset)) return <AutoValue value={dataset} />
  const splits = dataset.splits || dataset.split || null
  const rest = Object.fromEntries(Object.entries(dataset).filter(([k]) => k !== 'splits' && k !== 'split'))
  let splitRows = null
  let classKeys = []
  if (isPlainObject(splits)) {
    splitRows = Object.entries(splits).map(([name, v]) => ({ split: name, ...(isPlainObject(v) ? v : { images: v }) }))
    classKeys = Object.keys(CLASS_COLORS).filter((c) => splitRows.some((r) => typeof r[c] === 'number' || typeof r[`${c}_instances`] === 'number'))
  }
  const chartData = splitRows
    ? splitRows.map((r) => {
        const row = { split: humanize(r.split) }
        for (const c of classKeys) row[c] = r[c] ?? r[`${c}_instances`] ?? 0
        return row
      })
    : null
  return (
    <div className="space-y-5">
      {chartData && classKeys.length > 0 && (
        <ChartFrame height={220}>
          <BarChart data={chartData} margin={{ top: 8, right: 8, bottom: 0, left: -6 }}>
            <CartesianGrid {...gridProps} />
            <XAxis {...axisProps} dataKey="split" />
            <YAxis {...axisProps} />
            <Tooltip cursor={barCursor} content={<ChartTooltip unit="boxes" />} />
            {classKeys.map((c, i) => (
              <Bar key={c} dataKey={c} name={CLASS_LABELS[c]} stackId="cls" fill={CLASS_COLORS[c]} radius={i === classKeys.length - 1 ? [4, 4, 0, 0] : 0} isAnimationActive={false} />
            ))}
          </BarChart>
        </ChartFrame>
      )}
      {splitRows && <AutoTable rows={splitRows} />}
      {Object.keys(rest).length > 0 && <AutoValue value={rest} depth={1} />}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Lightbox gallery
// ---------------------------------------------------------------------------
function Gallery({ plots }) {
  const [open, setOpen] = useState(null)
  const [broken, setBroken] = useState({})
  const close = useCallback(() => setOpen(null), [])
  const move = useCallback((d) => setOpen((o) => (o === null ? o : (o + d + plots.length) % plots.length)), [plots.length])

  useEffect(() => {
    if (open === null) return undefined
    const onKey = (e) => {
      if (e.key === 'Escape') close()
      if (e.key === 'ArrowRight') move(1)
      if (e.key === 'ArrowLeft') move(-1)
    }
    window.addEventListener('keydown', onKey)
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = prev
    }
  }, [open, close, move])

  const cap = (p) => humanize(String(p.name || '').replace(/\.(png|jpe?g|webp|svg)$/i, ''))

  return (
    <>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
        {plots.map((p, i) => (
          <button
            key={p.url || p.name}
            type="button"
            onClick={() => setOpen(i)}
            className="group overflow-hidden rounded-lg border border-line bg-slate-950/50 text-left transition-colors hover:border-line-strong"
          >
            <div className="grid aspect-[4/3] place-items-center overflow-hidden bg-white/[0.03]">
              {broken[i] ? (
                <ImageOff size={22} className="text-faint" />
              ) : (
                <img
                  src={apiUrl(p.url)}
                  alt={cap(p)}
                  loading="lazy"
                  onError={() => setBroken((b) => ({ ...b, [i]: true }))}
                  className="h-full w-full object-contain transition-transform duration-200 group-hover:scale-[1.02]"
                />
              )}
            </div>
            <div className="truncate px-3 py-2 text-[0.8rem] text-slate-300">{cap(p)}</div>
          </button>
        ))}
      </div>
      {open !== null && plots[open] && (
        <div className="fixed inset-0 z-50 flex flex-col bg-black/90 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label={cap(plots[open])} onClick={close}>
          <div className="flex items-center justify-between px-5 py-3 text-[0.9rem] text-slate-200" onClick={(e) => e.stopPropagation()}>
            <span className="truncate">
              {cap(plots[open])} <span className="ml-2 text-faint tnum">{open + 1} / {plots.length}</span>
            </span>
            <button type="button" className="rounded-md p-1.5 text-slate-300 hover:bg-white/10 hover:text-white" onClick={close} aria-label="Close">
              <X size={20} />
            </button>
          </div>
          <div className="relative flex min-h-0 flex-1 items-center justify-center px-14 pb-6">
            <img src={apiUrl(plots[open].url)} alt={cap(plots[open])} className="max-h-full max-w-full rounded-md bg-white object-contain" onClick={(e) => e.stopPropagation()} />
            {plots.length > 1 && (
              <>
                <button type="button" className="absolute left-3 rounded-full bg-white/10 p-2 text-white hover:bg-white/20" onClick={(e) => { e.stopPropagation(); move(-1) }} aria-label="Previous plot">
                  <ChevronLeft size={22} />
                </button>
                <button type="button" className="absolute right-3 rounded-full bg-white/10 p-2 text-white hover:bg-white/20" onClick={(e) => { e.stopPropagation(); move(1) }} aria-label="Next plot">
                  <ChevronRight size={22} />
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </>
  )
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
const CONSUMED = new Set([
  'trained', 'plots', 'metrics', 'per_class', 'class_metrics', 'dataset', 'training', 'train_config', 'train_args', 'config',
  'speed', 'counting_benchmark', 'counting', 'benchmark', 'classes', 'model_name', 'name', 'model', 'base_model', 'test', 'val',
])

export default function ModelPage() {
  useDocumentTitle('Model & dataset')
  const { data, error, loading, reload } = useApi(() => getModel(), [])
  const { health } = useHealth()
  const card = useMemo(() => (isPlainObject(data) ? data : {}), [data])
  const trained = data ? card.trained !== false : null
  const plots = Array.isArray(card.plots) ? card.plots.filter((p) => p && p.url) : []

  const metricsSrc = isPlainObject(card.metrics) ? (isPlainObject(card.metrics.overall) ? card.metrics.overall : card.metrics) : isPlainObject(card.test) ? card.test : card.val
  const overall = {
    precision: pick(metricsSrc, P_PREC),
    recall: pick(metricsSrc, P_REC),
    map50: pick(metricsSrc, P_M50),
    map5095: pick(metricsSrc, P_M5095),
  }
  const classRows = perClassRows(card)
  const speed = card.speed || card.metrics?.speed
  const inferenceMs = isPlainObject(speed) ? pick(speed, [/^inference(_ms)?$/i, /infer/i]) : typeof speed === 'number' ? speed : pick(card.metrics, [/inference_ms/i])
  const training = card.training || card.train_config || card.train_args || card.config
  const counting = card.counting_benchmark || card.counting || card.benchmark
  const classes = card.classes
  const modelName = card.model_name || card.name || card.model || health?.model?.name
  const extra = Object.fromEntries(Object.entries(card).filter(([k]) => !CONSUMED.has(k)))
  const metricsExtra = isPlainObject(card.metrics)
    ? Object.fromEntries(Object.entries(card.metrics).filter(([k, v]) => k !== 'per_class' && k !== 'overall' && k !== 'speed' && !(typeof v === 'number' && [P_PREC, P_REC, P_M50, P_M5095].some((ps) => ps.some((p) => p.test(k))))))
    : null

  return (
    <div className="space-y-6">
      <PageHeader
        title="Model and dataset"
        description="The YOLOv8 CNN behind vehicle detection: what it was trained on, how it was trained, and how well it performs on held-out data."
      />

      {loading && !data ? (
        <PageSkeleton label="Loading model card…" />
      ) : error ? (
        <ErrorNotice error={error} onRetry={reload} title="Model information unavailable" />
      ) : trained === false ? (
        <>
          <Panel>
            <EmptyState icon={Hourglass} title="The traffic detector is not trained yet" className="py-12">
              Fine-tuning on the four vehicle classes (car, motorcycle, bus, truck) has not finished, so there are no evaluation metrics yet. Until then
              the system uses the COCO-pretrained {health?.model?.name || 'YOLOv8n'} weights, keeping only the car, motorcycle, bus and truck classes.
              This page fills in automatically once training and evaluation finish.
            </EmptyState>
          </Panel>
          {plots.length > 0 && (
            <Panel title="Training plots so far">
              <Gallery plots={plots} />
            </Panel>
          )}
        </>
      ) : (
        <>
          <div className="panel flex flex-wrap items-center gap-x-8 gap-y-3 px-5 py-4">
            <div className="flex items-center gap-3">
              <span className="grid h-10 w-10 place-items-center rounded-lg bg-slate-800 text-slate-200">
                <BrainCircuit size={20} />
              </span>
              <div>
                <div className="font-display text-[1.15rem] font-semibold text-ink">{modelName || 'YOLOv8 traffic detector'}</div>
                <div className="text-[0.8rem] text-muted">
                  {card.base_model ? `Fine-tuned from ${card.base_model}` : 'Fine-tuned YOLOv8'}
                  {card.created_at || card.trained_at ? `, ${fmtDateTime(card.created_at || card.trained_at)}` : ''}
                </div>
              </div>
            </div>
            {classes && (
              <div className="flex flex-wrap gap-1.5">
                {(Array.isArray(classes) ? classes : Object.values(classes)).map((c) => (
                  <span key={c} className="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-0.5 text-[0.8rem]" style={{ color: CLASS_COLORS[c] || '#cbd5e1' }}>
                    <span className="h-2 w-2 rounded-full" style={{ backgroundColor: CLASS_COLORS[c] || '#94a3b8' }} />
                    {CLASS_LABELS[c] || c}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <Kpi label="Precision" icon={Target} value={asPct(overall.precision)} unit={overall.precision !== undefined && overall.precision <= 1 ? '%' : undefined} />
            <Kpi label="Recall" icon={Target} value={asPct(overall.recall)} unit={overall.recall !== undefined && overall.recall <= 1 ? '%' : undefined} />
            <Kpi label="mAP@0.5" value={asPct(overall.map50)} unit={overall.map50 !== undefined && overall.map50 <= 1 ? '%' : undefined} />
            <Kpi label="mAP@0.5:0.95" value={asPct(overall.map5095)} unit={overall.map5095 !== undefined && overall.map5095 <= 1 ? '%' : undefined} />
            <Kpi label="Inference" icon={Gauge} value={inferenceMs !== undefined ? fmtAuto(inferenceMs) : '—'} unit={inferenceMs !== undefined ? 'ms/img' : undefined} />
          </div>

          {classRows && classRows.length > 0 && (
            <Panel title="Per-class performance" subtitle="Evaluated on the held-out test split">
              <div className="grid gap-6 xl:grid-cols-12">
                <div className="xl:col-span-5">
                  <PerClassChart rows={classRows} />
                </div>
                <div className="min-w-0 xl:col-span-7">
                  <AutoTable rows={classRows} />
                </div>
              </div>
            </Panel>
          )}

          <div className="grid gap-6 xl:grid-cols-2">
            {card.dataset && (
              <Panel title="Dataset composition" subtitle="Images and labelled boxes per split">
                <DatasetSection dataset={card.dataset} />
              </Panel>
            )}
            {training && (
              <Panel title="Training configuration">
                <AutoValue value={training} depth={1} />
              </Panel>
            )}
          </div>

          {counting && (
            <Panel title="Counting benchmark" subtitle="Vehicles counted by the full pipeline versus ground truth on held-out test videos">
              <AutoValue value={counting} />
            </Panel>
          )}

          {(isPlainObject(speed) || (metricsExtra && Object.keys(metricsExtra).length > 0)) && (
            <div className="grid gap-6 xl:grid-cols-2">
              {isPlainObject(speed) && (
                <Panel title="Speed" subtitle="Milliseconds per image">
                  <AutoValue value={speed} depth={1} />
                </Panel>
              )}
              {metricsExtra && Object.keys(metricsExtra).length > 0 && (
                <Panel title="Other metrics">
                  <AutoValue value={metricsExtra} depth={1} />
                </Panel>
              )}
            </div>
          )}

          {Object.keys(extra).length > 0 && (
            <Panel title="More details">
              <AutoValue value={extra} />
            </Panel>
          )}

          <Panel title="Training and evaluation plots" subtitle="Select a plot to enlarge it. Arrow keys move between plots.">
            {plots.length ? (
              <Gallery plots={plots} />
            ) : (
              <EmptyState icon={Images} title="No plots available">
                Plots appear here after evaluation writes them to models/plots.
              </EmptyState>
            )}
          </Panel>
        </>
      )}
    </div>
  )
}
