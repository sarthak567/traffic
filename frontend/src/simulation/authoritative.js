// Authoritative traffic state for ONE instant of a stored signal run, fetched
// from the backend, plus the comparison against what the 3D scene currently
// draws. Pure JS: no React, no three, no fetch.
//
//   GET /api/signal-runs/{run_id}/state?t=<sim seconds>
//
// Expected response (this is the contract the page relies on; extra keys are
// ignored, missing keys become null and are shown as "—"):
//
//   {
//     "run_id": "run_ab12cd",
//     "t": 12.0,                              // sim second actually answered
//     "timestamp": "2026-12-05T10:00:12",     // wall clock of that second
//     "phase": "north_south" | null,
//     "phase_state": "green" | "yellow" | "all_red",
//     "remaining": 12.0,                      // seconds left in the phase
//     "record_index": 2,                      // measurement in effect
//     "signals":   { "north": "green", "south": "green", "east": "red", "west": "red" },
//     "queues":    { "north": 12, "south": 4, "east": 0, "west": 7 },
//     "waiting":   { "north": 0.0, "south": 3.4, "east": 0.0, "west": 8.2 },
//     "priorities":{ "north": 8.2, "south": 5.0, "east": 1.0, "west": 7.4 },
//     "seq": 7,                               // decision in force (nullable)
//     "totals": { "queue": 23, "waiting": 11.6, "priority": 21.6 }   // optional
//   }
//
// This is exactly what `backend/app/serializers.py::signal_state_dict` returns:
// the stored per-second timeline sample at or before `t` (never interpolated),
// 404 for an unknown run and 422 when `t` lies outside the stored timeline — so
// the page clamps its probes to the run's own timeline range before asking.
//
// Tolerated variants (so a reasonable backend still works): the whole object
// nested under `state`, `counts` as an alias of `queues`, `phaseState` as an
// alias of `phase_state`, `remaining_s` as an alias of `remaining`, and a
// `run`-nested `run_id`. Values are never corrected, averaged or clamped: the
// panel shows exactly what the backend said and, if it disagrees with the
// scene, says so instead of reconciling it.
import { DIRECTIONS } from './layout.js';
import { normSignal } from './runModel.js';

/** Threshold in vehicles, measured in the *unscaled* scene (scale = 1). */
export const DIFF_THRESHOLD_VEHICLES = 0.5;

const num = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const dirValues = (src, read) => {
  const out = {};
  for (const d of DIRECTIONS) out[d] = src && typeof src === 'object' ? read(src[d]) : null;
  return out;
};

/**
 * Normalise the `/state` payload. Returns null when the body is not an object.
 * `t` is the sim second that was requested (used when the body omits it).
 */
export function normalizeRunState(data, { t = null } = {}) {
  if (!data || typeof data !== 'object') return null;
  const src = data.state && typeof data.state === 'object' ? data.state : data;
  const queuesSrc = src.queues ?? src.counts ?? null;
  const perDir = Object.fromEntries(
    DIRECTIONS.map((d) => [
      d,
      {
        dir: d,
        signal: normSignal(src.signals?.[d]),
        queue: num(queuesSrc?.[d]),
        waiting: num(src.waiting?.[d]),
        priority: num(src.priorities?.[d]),
      },
    ]),
  );

  const sumOf = (key) => {
    let total = 0;
    for (const d of DIRECTIONS) {
      const v = perDir[d][key];
      if (v == null) return null;
      total += v;
    }
    return total;
  };
  const given = src.totals && typeof src.totals === 'object' ? src.totals : null;
  const totals = {
    queue: num(given?.queue) ?? sumOf('queue'),
    waiting: num(given?.waiting) ?? sumOf('waiting'),
    priority: num(given?.priority) ?? sumOf('priority'),
  };

  return {
    runId: src.run_id ?? data.run_id ?? data.run?.run_id ?? null,
    requestedT: num(t),
    t: num(src.t) ?? num(data.t) ?? num(t),
    timestamp: src.timestamp ?? null,
    phase: src.phase ?? null,
    phaseState: src.phase_state ?? src.phaseState ?? null,
    remaining: num(src.remaining) ?? num(src.remaining_s),
    recordIndex: num(src.record_index) ?? num(src.recordIndex),
    /** Decision in force at that second (backend column, may be null). */
    seq: num(src.seq) ?? null,
    perDir,
    totals,
    /** True when the payload carried at least one per-approach queue. */
    hasQueues: DIRECTIONS.some((d) => perDir[d].queue != null),
    raw: data,
  };
}

/**
 * Compare the backend state with what the scene draws at the probed instant.
 *
 * `scene.perDir[*]` = { dir, rendered, scale, signal, recordCount } taken from
 * the HUD at the moment of the probe (see deriveHud: `rendered` = three.js
 * models on that approach, `scale` = vehicles per model).
 *
 * The disagreement is measured in vehicles: the scene stands for
 * `rendered * scale` vehicles, the backend says `queue`. The tolerance is half
 * a vehicle for an unscaled scene (scale = 1, i.e. queue <= 14 and one model
 * per vehicle); for a 1:N scene it grows to half a *model*, so the 14-model cap
 * itself can never raise a false alarm. Nothing is reconciled: the panel shows
 * both numbers and the difference.
 */
export function compareWithScene(state, scene) {
  if (!state) return null;
  const sceneBy = new Map((scene?.perDir || []).map((d) => [d.dir, d]));
  const rows = DIRECTIONS.map((dir) => {
    const backend = state.perDir[dir];
    const sc = sceneBy.get(dir) || {};
    const scale = Math.max(1, num(sc.scale) ?? 1);
    const models = num(sc.rendered);
    const threshold = DIFF_THRESHOLD_VEHICLES * scale;
    const sceneVehicles = models == null ? null : models * scale;
    const delta = backend.queue != null && sceneVehicles != null ? backend.queue - sceneVehicles : null;
    const backendSignal = backend.signal;
    const sceneSignal = normSignal(sc.signal);
    return {
      dir,
      backendQueue: backend.queue,
      backendSignal,
      models,
      scale,
      sceneVehicles,
      threshold,
      delta, // backend - scene, in vehicles
      exceeds: delta != null && Math.abs(delta) > threshold + 1e-9,
      sceneSignal,
      signalConflict: !!backendSignal && !!sceneSignal && backendSignal !== sceneSignal,
    };
  });

  const exceeding = rows.filter((r) => r.exceeds).map((r) => r.dir);
  const signalConflicts = rows.filter((r) => r.signalConflict).map((r) => r.dir);
  const measured = rows.filter((r) => r.delta != null);
  const worst = measured.length
    ? measured.reduce((a, b) => (Math.abs(b.delta) - b.threshold > Math.abs(a.delta) - a.threshold ? b : a))
    : null;
  const sceneTotal = rows.every((r) => r.sceneVehicles != null) ? rows.reduce((a, r) => a + r.sceneVehicles, 0) : null;

  return {
    rows,
    sceneTotal,
    backendTotal: state.totals?.queue ?? null,
    exceeding,
    signalConflicts,
    worst,
    ok: exceeding.length === 0 && signalConflicts.length === 0,
    tolerated: !state.hasQueues,
    probedT: state.t,
    sceneT: num(scene?.t),
  };
}
