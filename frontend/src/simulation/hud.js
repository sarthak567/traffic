// Derives everything the HUD shows at the engine's current sim time.
//
// Ownership rule (docs/SPEC.md §11): every number that DESCRIBES the traffic
// state — signal, queue, waiting time, priority, phase, remaining — is copied
// from the stored run (per-second controller timeline sample, or the run's
// signal history) or from the stored measurement. Nothing here recomputes a
// queue, a priority or a signal schedule.
//
// The only numbers this module produces itself describe the FRONTEND rendering:
//   `rendered` = how many three.js vehicle models are on that approach right now
//                (hard cap MAX_MODELS_PER_APPROACH = 14),
//   `scale`    = how many real vehicles one model stands for (1:N above 14),
//   `clearing` = models that already crossed the stop line.
// Panels print them as "rendered N of M" where M is the backend queue, so that
// N = 14 is never mistaken for a 14-vehicle queue.
import { DIRECTIONS, MAX_MODELS_PER_APPROACH } from './layout.js';
import { recordDisplay } from './runModel.js';
import { computeSync } from './sync.js';

/** Number or null — never NaN, never a coerced empty string. */
export function finiteOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 'north_south' -> ['north','south'], 'north' -> ['north'], null -> []. */
export function phaseDirections(phase) {
  if (!phase) return [];
  return String(phase)
    .toLowerCase()
    .split(/[_\s,+/]+/)
    .filter((d) => DIRECTIONS.includes(d));
}

export function deriveHud(model, engine) {
  const t = engine.time;
  const tl = model.timelineAt(t);
  const rec = model.recordAt(t);
  const decisionIndex = model.decisionIndexAt(t);
  const decision = decisionIndex >= 0 ? model.decisions[decisionIndex] : null;
  const phaseDirs = phaseDirections(tl?.phase);

  const perDir = DIRECTIONS.map((dir) => {
    const ap = engine.approaches[dir];
    const disp = recordDisplay(rec, dir);
    // M: the backend's queue for this second, exactly as stored in the timeline.
    const queue = finiteOrNull(tl?.queues?.[dir]);
    const recordCount = disp.count;
    // Falls back to the stored measurement count when the run's timeline has no
    // queue column (older runs / synthetic fixtures); the UI marks that case.
    const queueOrRecord = queue != null ? queue : rec ? recordCount : null;
    return {
      dir,
      // ---- backend (stored run) -------------------------------------------
      signal: ap.signal, // driven by the run's signal history (see runModel.signalAt)
      timelineSignal: tl?.signals?.[dir] ?? null,
      queue,
      queueOrRecord,
      queueSource: queue != null ? 'timeline' : rec ? 'record' : 'none',
      waiting: finiteOrNull(tl?.waiting?.[dir]),
      priority: finiteOrNull(tl?.priorities?.[dir]),
      phase: tl?.phase ?? null,
      phaseState: tl?.phaseState ?? null,
      remaining: finiteOrNull(tl?.remaining),
      recordIndex: rec ? rec.index : null,
      density: disp.density,
      // ---- frontend scene (what three.js actually draws) -------------------
      count: recordCount, // record the models follow
      scale: disp.scale, // 1 model = `scale` vehicles
      models: disp.models, // scaled target for that record
      rendered: ap.approaching, // models on the approach, at the line or before it
      clearing: ap.departing, // models that already crossed the line
      stopped: ap.stopped,
      active: phaseDirs.includes(dir),
    };
  });

  // Totals are plain sums of the four backend values (null if any is missing).
  const sum = (pick) => {
    let total = 0;
    for (const d of perDir) {
      const v = pick(d);
      if (v == null || !Number.isFinite(v)) return null;
      total += v;
    }
    return total;
  };
  const totals = {
    queue: sum((d) => d.queueOrRecord),
    queueFromTimeline: perDir.every((d) => d.queue != null),
    waiting: sum((d) => d.waiting),
    priority: sum((d) => d.priority),
    record: sum((d) => d.count),
    rendered: perDir.reduce((a, d) => a + d.rendered, 0),
    clearing: perDir.reduce((a, d) => a + d.clearing, 0),
    capacity: MAX_MODELS_PER_APPROACH * perDir.length,
  };

  return {
    t,
    timeline: tl,
    sampleT: tl ? tl.t : null,
    sampleAge: tl ? t - tl.t : null,
    record: rec,
    decision,
    decisionIndex,
    phaseDirs,
    perDir,
    totals,
    sync: computeSync(model, engine),
  };
}
