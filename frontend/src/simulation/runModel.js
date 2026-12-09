// Normalises a backend signal run (GET /api/signal-runs/{id} or the
// POST /api/signal-control response, SPEC §7/§8/§9) into time-indexed arrays
// with fast lookups. Pure JS (no React / three) so it can be unit-tested in node.
//
// Sim time `t` = seconds since the controller's t0 (first record time).
// Timestamps are naive local datetimes; they are parsed field-by-field into a
// UTC-based millisecond value and formatted back the same way, so results never
// depend on the browser's time zone (determinism).

import { DIRECTIONS, scaleCount } from './layout.js';

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?/;
const EPS = 1e-6;

export function parseTs(value) {
  if (value == null || value === '') return null;
  const m = TS_RE.exec(String(value).trim());
  if (!m) return null;
  const ms = m[7] ? Math.round(Number(`0.${m[7]}`) * 1000) : 0;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0), ms);
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** Format a parseTs() value as `YYYY-MM-DD HH:MM:SS` (optionally with tenths). */
export function formatTs(ms, { date = true, tenths = false } = {}) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  const frac = tenths ? `.${Math.floor(d.getUTCMilliseconds() / 100)}` : '';
  if (!date) return time + frac;
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${time}${frac}`;
}

/** Seconds -> `m:ss` (or `h:mm:ss`). */
export function formatDuration(sec) {
  if (!Number.isFinite(sec)) return '—';
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
}

const num = (v, fallback = null) => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
};

const SIGNAL_ALIASES = { g: 'green', green: 'green', y: 'yellow', yellow: 'yellow', amber: 'yellow', r: 'red', red: 'red' };
export function normSignal(v) {
  if (v == null) return null;
  return SIGNAL_ALIASES[String(v).toLowerCase()] || null;
}

export function densityFromCount(count) {
  if (count >= 40) return 'high';
  if (count >= 15) return 'medium';
  return 'low';
}

function dirMap(src, fn) {
  const out = {};
  for (const d of DIRECTIONS) out[d] = fn(src ? src[d] : undefined, d);
  return out;
}

/** Index of the last element with key(el) <= t (elements sorted by key), or -1. */
function lastAtOrBefore(arr, t, key) {
  let lo = 0;
  let hi = arr.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (key(arr[mid]) <= t + EPS) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

function stableSortBy(arr, key) {
  return arr
    .map((el, i) => [el, i])
    .sort((a, b) => key(a[0]) - key(b[0]) || a[1] - b[1])
    .map((p) => p[0]);
}

function normClassCounts(cc) {
  if (!cc || typeof cc !== 'object') return null;
  const out = { car: 0, motorcycle: 0, bus: 0, truck: 0 };
  let total = 0;
  for (const k of Object.keys(out)) {
    const v = Math.max(0, num(cc[k], 0));
    out[k] = v;
    total += v;
  }
  return total > 0 ? out : null;
}

/** FNV-1a 32-bit hash, used to derive the deterministic engine seed from the run id. */
export function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function buildRunModel(data) {
  if (!data || typeof data !== 'object') throw new Error('Empty signal run response');
  const run = data.run || {};
  const config = data.config || run.config || {};
  const rawTimeline = Array.isArray(data.timeline) ? data.timeline : Array.isArray(run.timeline) ? run.timeline : [];
  const rawRecords = Array.isArray(data.records) ? data.records : [];
  const rawHistory = Array.isArray(data.history) ? data.history : [];
  const rawDecisions = Array.isArray(data.decisions) ? data.decisions : [];

  // ---- time anchor (t = 0) ------------------------------------------------
  let startMs = null;
  const tlAnchor = rawTimeline.find((s) => s && parseTs(s.timestamp) != null);
  if (tlAnchor) startMs = parseTs(tlAnchor.timestamp) - Math.round(num(tlAnchor.t, 0) * 1000);
  if (startMs == null) startMs = parseTs(run.start_ts ?? data.start ?? run.start);
  if (startMs == null && rawRecords.length) startMs = parseTs(rawRecords[0].timestamp);
  if (startMs == null && rawDecisions.length) startMs = parseTs(rawDecisions[0].timestamp);
  if (startMs == null) startMs = 0;
  const off = (ts) => {
    const ms = parseTs(ts);
    return ms == null ? null : (ms - startMs) / 1000;
  };

  // ---- records (measurements, §9) -----------------------------------------
  const recordsByIndex = rawRecords.map((r, i) => {
    const countsSrc =
      r.counts || r.traffic_counts || { north: r.north_count, south: r.south_count, east: r.east_count, west: r.west_count };
    const counts = dirMap(countsSrc, (v) => Math.max(0, Math.round(num(v, 0))));
    const densSrc =
      r.densities || r.traffic_density || { north: r.north_density, south: r.south_density, east: r.east_density, west: r.west_density };
    const densities = dirMap(densSrc, (v, d) => (v ? String(v).toLowerCase() : densityFromCount(counts[d])));
    const occSrc = r.occupancy && typeof r.occupancy === 'object' ? r.occupancy : null;
    return {
      index: i,
      t: off(r.timestamp) ?? num(r.offset_seconds, i * 5),
      timestamp: r.timestamp ?? null,
      counts,
      densities,
      occupancy: dirMap(occSrc, (v) => num(v, null)),
      classCounts: normClassCounts(r.class_counts),
      total: num(r.total_vehicles, DIRECTIONS.reduce((a, d) => a + counts[d], 0)),
    };
  });
  const records = stableSortBy(recordsByIndex, (r) => r.t);

  // ---- signal history (exact state segments) ------------------------------
  const history = Object.fromEntries(DIRECTIONS.map((d) => [d, []]));
  for (const h of rawHistory) {
    const state = normSignal(h.signal_state ?? h.state);
    const t0 = off(h.start ?? h.start_timestamp);
    if (!state || t0 == null) continue;
    let t1 = off(h.end ?? h.end_timestamp);
    if (t1 == null) t1 = num(h.duration) != null ? t0 + num(h.duration) : null;
    const dirs = String(h.direction || '').toLowerCase().split(/[_\s,+/]+/).filter((d) => history[d]);
    for (const d of dirs) history[d].push({ t0, t1, state, seq: h.decision_seq ?? null });
  }
  for (const d of DIRECTIONS) history[d] = stableSortBy(history[d], (s) => s.t0);

  // ---- timeline (per-second controller samples) ---------------------------
  const timeline = stableSortBy(
    rawTimeline.map((s, i) => ({
      t: num(s.t, off(s.timestamp) ?? i),
      timestamp: s.timestamp ?? null,
      signals: dirMap(s.signals, (v) => normSignal(v)),
      queues: dirMap(s.queues, (v) => num(v, null)),
      waiting: dirMap(s.waiting, (v) => num(v, null)),
      // Controller priority score per approach (backend `_sample().priorities`).
      // Copied verbatim: the page never recomputes a score or a schedule.
      priorities: dirMap(s.priorities, (v) => num(v, null)),
      phase: s.phase ?? null,
      phaseState: s.phase_state ?? null,
      remaining: num(s.remaining, null),
      recordIndex: num(s.record_index, null),
    })),
    (s) => s.t,
  );

  // ---- decisions ----------------------------------------------------------
  const decisions = stableSortBy(
    rawDecisions.map((d, i) => {
      const signals = d.signals || { north: d.north_signal, south: d.south_signal, east: d.east_signal, west: d.west_signal };
      return {
        seq: num(d.seq, i + 1),
        t: num(d.sim_offset, null) ?? off(d.timestamp) ?? 0,
        timestamp: d.timestamp ?? null,
        type: d.decision_type ?? d.type ?? 'decision',
        direction: d.selected_direction ?? d.direction ?? null,
        green: num(d.green_duration, null),
        signals: dirMap(signals, (v) => normSignal(v)),
        reason: d.reason ?? d.decision_reason ?? '',
        priorities: d.priorities || null,
        counts: d.counts || null,
        waiting: d.waiting || null,
        densities: d.densities || null,
        recordIndex: num(d.record_index, null),
      };
    }),
    (d) => d.t,
  );

  // ---- duration -----------------------------------------------------------
  const cand = [];
  const endMs = parseTs(run.end_ts ?? data.end ?? run.end);
  if (endMs != null) cand.push((endMs - startMs) / 1000);
  if (timeline.length) cand.push(timeline[timeline.length - 1].t + num(config.step, 1));
  if (records.length) {
    const gaps = [];
    for (let i = 1; i < records.length; i++) gaps.push(records[i].t - records[i - 1].t);
    gaps.sort((a, b) => a - b);
    const median = gaps.length ? gaps[gaps.length >> 1] : 5;
    cand.push(records[records.length - 1].t + median);
  }
  for (const d of DIRECTIONS) {
    const segs = history[d];
    if (segs.length && segs[segs.length - 1].t1 != null) cand.push(segs[segs.length - 1].t1);
  }
  const duration = Math.max(1, ...cand.filter((v) => Number.isFinite(v)));

  const runId = run.run_id ?? data.run_id ?? null;

  // ---- lookups ------------------------------------------------------------
  const timelineAt = (t) => {
    if (!timeline.length) return null;
    const i = lastAtOrBefore(timeline, t, (s) => s.t);
    return timeline[Math.max(0, i)];
  };
  const historySignalAt = (dir, t) => {
    const segs = history[dir];
    if (!segs || !segs.length) return null;
    const i = lastAtOrBefore(segs, t, (s) => s.t0);
    if (i < 0) return null;
    const seg = segs[i];
    if (seg.t1 == null || t < seg.t1 - EPS) return seg.state;
    return null; // gap in the history
  };
  /** Signal the simulation shows: history (exact segments), else timeline sample, else red. */
  const signalAt = (dir, t) => historySignalAt(dir, t) ?? timelineAt(t)?.signals?.[dir] ?? 'red';
  /** Backend's per-second timeline signal (independent source used by the sync check). */
  const timelineSignalAt = (dir, t) => timelineAt(t)?.signals?.[dir] ?? historySignalAt(dir, t) ?? null;
  /** Measurement in effect at t: the latest record whose timestamp <= t. */
  const recordAt = (t) => {
    const i = lastAtOrBefore(records, t, (r) => r.t);
    return i < 0 ? null : records[i];
  };
  const decisionIndexAt = (t) => lastAtOrBefore(decisions, t, (d) => d.t);
  const timestampAt = (t) => startMs + Math.round(t * 1000);

  return {
    runId,
    run,
    sourceType: run.source_type ?? data.source_type ?? null,
    sourceId: run.source_id ?? data.source_id ?? null,
    sourceName: run.source_name ?? data.source_name ?? run.source_id ?? null,
    createdAt: run.created_at ?? null,
    mode: run.mode ?? config.mode ?? null,
    config,
    phasePlan: config.phase_plan ?? null,
    metrics: data.metrics ?? run.metrics ?? null,
    baselineMetrics: data.baseline_metrics ?? run.baseline_metrics ?? null,
    improvement: data.improvement ?? null,
    decisionHash: run.decision_hash ?? data.decision_hash ?? null,
    seed: hashString(String(runId ?? 'run') + '|' + String(startMs)),
    startMs,
    duration,
    records,
    recordsByIndex,
    history,
    timeline,
    decisions,
    timelineAt,
    historySignalAt,
    signalAt,
    timelineSignalAt,
    recordAt,
    decisionIndexAt,
    timestampAt,
  };
}

/** The minimal deterministic input the engine needs from a run model. */
export function engineInputFromModel(model) {
  return {
    duration: model.duration,
    seed: model.seed,
    signalAt: model.signalAt,
    recordAt: model.recordAt,
  };
}

/** Per-direction display values for one record (true counts + scaling). */
export function recordDisplay(record, dir) {
  const count = record ? record.counts[dir] : 0;
  const sc = scaleCount(count);
  return {
    count: sc.count,
    scale: sc.scale,
    models: sc.target,
    density: record ? record.densities[dir] : densityFromCount(0),
  };
}
