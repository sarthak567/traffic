// Derives everything the HUD shows at the engine's current sim time from the
// run model (backend output) + engine state. Pure JS.
import { DIRECTIONS } from './layout.js';
import { recordDisplay } from './runModel.js';
import { computeSync } from './sync.js';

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
    return {
      dir,
      count: disp.count,
      density: disp.density,
      scale: disp.scale,
      models: disp.models,
      displayed: ap.approaching,
      departing: ap.departing,
      stopped: ap.stopped,
      signal: ap.signal,
      waiting: tl?.waiting?.[dir] ?? null,
      queue: tl?.queues?.[dir] ?? null,
      occupancy: rec?.occupancy?.[dir] ?? null,
      active: phaseDirs.includes(dir),
      phaseState: tl?.phaseState ?? null,
      remaining: tl?.remaining ?? null,
    };
  });
  return {
    t,
    timeline: tl,
    record: rec,
    decision,
    decisionIndex,
    phaseDirs,
    perDir,
    sync: computeSync(model, engine),
  };
}
