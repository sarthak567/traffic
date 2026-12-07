// Data shaping helpers shared by pages. Tolerant of the several record shapes the
// API can return: measurement objects (§9), traffic-records JSON (§8) and raw wide rows (§5).
import { DIRECTIONS } from './theme'
import { toDate, fmtTime, humanize } from './format'

/** Density level from a count (spec §6). */
export function levelFromCount(count) {
  const n = Number(count) || 0
  if (n >= 40) return 'high'
  if (n >= 15) return 'medium'
  return 'low'
}

function num(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** Normalise any record-like object into one predictable shape. */
export function normalizeRecord(r, index = 0) {
  if (!r || typeof r !== 'object') return null
  const countsSrc = r.counts || r.traffic_counts || null
  const densSrc = r.densities || r.traffic_density_by_direction || (typeof r.traffic_density === 'object' ? r.traffic_density : null)
  const occSrc = r.occupancy && typeof r.occupancy === 'object' ? r.occupancy : null

  const counts = {}
  const densities = {}
  const occupancy = {}
  for (const d of DIRECTIONS) {
    counts[d] = num(countsSrc ? countsSrc[d] : r[d] ?? r[`${d}_count`]) ?? 0
    const dv = densSrc ? densSrc[d] : r[`${d}_density`] ?? r[`${d}_level`]
    densities[d] = dv ? String(dv).toLowerCase() : levelFromCount(counts[d])
    occupancy[d] = num(occSrc ? occSrc[d] : r[`${d}_occupancy`])
  }
  const total = num(r.total_vehicles) ?? DIRECTIONS.reduce((a, d) => a + counts[d], 0)
  const overallDensity =
    typeof r.traffic_density === 'string'
      ? r.traffic_density
      : ['high', 'medium', 'low'].find((lv) => DIRECTIONS.some((d) => densities[d] === lv)) || 'low'

  return {
    id: r.measurement_id ?? r.id ?? index,
    index,
    timestamp: r.timestamp ?? r.time ?? r.ts ?? null,
    offset: num(r.offset_seconds),
    counts,
    densities,
    occupancy,
    total,
    density: overallDensity,
    overallOccupancy: num(r.overall_occupancy ?? (typeof r.occupancy === 'number' ? r.occupancy : null)),
    congestion: r.congestion_status ?? null,
    classCounts: r.class_counts && typeof r.class_counts === 'object' ? r.class_counts : null,
    lineCrossings: num(r.line_crossings),
    raw: r,
  }
}

export function normalizeRecords(list) {
  const out = (Array.isArray(list) ? list : []).map((r, i) => normalizeRecord(r, i)).filter(Boolean)
  // Fill offsets from the first timestamp if missing.
  const t0 = toDate(out[0]?.timestamp)?.getTime()
  for (const r of out) {
    if (r.offset === null) {
      const t = toDate(r.timestamp)?.getTime()
      r.offset = t0 !== undefined && t !== undefined ? (t - t0) / 1000 : r.index
    }
  }
  return out
}

/** Directions with any signal in the data (all four if none). */
export function activeDirections(records) {
  const act = DIRECTIONS.filter((d) =>
    records.some((r) => (r.counts[d] ?? 0) > 0 || (r.occupancy[d] ?? 0) > 0),
  )
  return act.length ? act : DIRECTIONS
}

export function hasOccupancy(records) {
  return records.some((r) => DIRECTIONS.some((d) => r.occupancy[d] !== null))
}

/** Rows for recharts: {label, offset, north, south, ...}. */
export function countRows(records) {
  return records.map((r) => ({
    label: fmtTime(r.timestamp),
    timestamp: r.timestamp,
    offset: r.offset,
    total: r.total,
    ...r.counts,
  }))
}

export function occupancyRows(records) {
  return records.map((r) => {
    const row = { label: fmtTime(r.timestamp), timestamp: r.timestamp, offset: r.offset }
    for (const d of DIRECTIONS) row[d] = r.occupancy[d] === null ? null : +(r.occupancy[d] * 100).toFixed(2)
    row.overall = r.overallOccupancy === null ? null : +(r.overallOccupancy * 100).toFixed(2)
    return row
  })
}

/** Evenly thin an array to at most `max` items, always keeping the last. */
export function downsample(arr, max = 600) {
  if (!Array.isArray(arr) || arr.length <= max) return arr || []
  const step = arr.length / max
  const out = []
  for (let i = 0; i < max; i += 1) out.push(arr[Math.floor(i * step)])
  if (out[out.length - 1] !== arr[arr.length - 1]) out.push(arr[arr.length - 1])
  return out
}

/** Sum class counts over records. */
export function sumClassCounts(records) {
  const acc = {}
  for (const r of records) {
    if (!r.classCounts) continue
    for (const [k, v] of Object.entries(r.classCounts)) acc[k] = (acc[k] || 0) + (Number(v) || 0)
  }
  return acc
}

/** Session display name; live camera runs are labelled as such, not as uploads. */
export function sessionName(s) {
  if (!s) return ''
  const name = s.video_name || s.name || s.session_id
  if (isLiveSession(s)) return `Live camera (${String(name).replace(/^live:/, '') || 'camera'})`
  return name
}

/** True for sessions produced by /live (webcam/RTSP), which store no video file. */
export function isLiveSession(s) {
  return Boolean(s?.summary?.live || s?.params?.live || String(s?.video_name || '').startsWith('live:'))
}

export function scenarioName(s) {
  if (!s) return ''
  return s.scenario_name || s.file_name || s.name || s.scenario_id
}

// Where a scenario's numbers come from. Generated presets are synthetic input for
// testing the controller, never measurements taken from a video.
const SOURCE_TYPE_LABELS = {
  video_generated: 'Video session',
  session: 'Video session',
  manual: 'Uploaded file',
  combined: 'Combined videos',
  generated: 'Synthetic input',
  api: 'API records',
  scenario: 'Scenario file',
}

export function sourceTypeLabel(type) {
  if (!type) return '—'
  return SOURCE_TYPE_LABELS[type] || humanize(type)
}

/** Label for a scenario item: a paired EW/NS file set is not a "combined video". */
export function scenarioSourceLabel(scenario) {
  if (scenario?.params?.mode === 'pair') return 'Paired files (EW + NS)'
  return sourceTypeLabel(scenario?.source_type || 'manual')
}

/** Provenance note for a scenario item (see sourceTypeHint). */
export function scenarioSourceHint(scenario) {
  if (scenario?.params?.mode === 'pair') return 'Numbers from the horizontal (EW) and vertical (NS) files, joined on timestamp.'
  return sourceTypeHint(scenario?.source_type)
}

/** One-line provenance note for a source type, for tables and summary cards. */
export function sourceTypeHint(type) {
  switch (type) {
    case 'generated':
      return 'Synthetic numbers from a preset — not measured from a video.'
    case 'manual':
      return 'Numbers read from the file you uploaded.'
    case 'combined':
      return 'Numbers from the single-approach videos, aligned by interval.'
    case 'video_generated':
    case 'session':
      return 'Numbers measured from the uploaded video.'
    default:
      return null
  }
}

/** Pull the fields of a signal-control response / saved run into one shape. */
export function normalizeRun(res) {
  if (!res) return null
  const run = res.run || {}
  return {
    run,
    runId: run.run_id || res.run_id || null,
    config: res.config || run.config || {},
    decisions: Array.isArray(res.decisions) ? res.decisions : [],
    history: Array.isArray(res.history) ? res.history : [],
    timeline: Array.isArray(res.timeline) ? res.timeline : Array.isArray(run.timeline) ? run.timeline : [],
    metrics: res.metrics || run.metrics || {},
    baseline: res.baseline_metrics || run.baseline_metrics || null,
    improvement: res.improvement || run.improvement || null,
    records: Array.isArray(res.records) ? res.records : [],
    decision_hash: res.decision_hash || run.decision_hash || null,
    start: res.start || run.start_ts || null,
    end: res.end || run.end_ts || null,
  }
}

/** Improvement % (positive = adaptive better) from metrics when the API did not send it. */
export function improvementPct(adaptive, fixed) {
  const a = Number(adaptive)
  const f = Number(fixed)
  if (!Number.isFinite(a) || !Number.isFinite(f) || f === 0) return null
  return ((f - a) / f) * 100
}

/** Signal state of each direction for a two-phase or four-phase selection. */
export function phaseDirections(selected) {
  if (!selected) return []
  if (selected === 'north_south') return ['north', 'south']
  if (selected === 'east_west') return ['east', 'west']
  return String(selected).split('_').filter((d) => DIRECTIONS.includes(d))
}
