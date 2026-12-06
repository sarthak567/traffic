// "Sync check": compares, at the engine's current sim time, what the backend run
// says (record counts, controller timeline signals, record index) with what the
// simulation is displaying (vehicle models, lamp states). Pure JS.

import { DIRECTIONS, scaleCount } from './layout.js';
import { ADJUST_WINDOW_S } from './engine.js';

export function computeSync(model, engine) {
  const t = engine.time;
  const rec = model.recordAt(t);
  const tl = model.timelineAt(t);
  const tlNext = tl ? model.timelineAt(tl.t + 1.0000001) : null;

  const rows = DIRECTIONS.map((dir) => {
    const ap = engine.approaches[dir];
    const sc = scaleCount(rec ? rec.counts[dir] : 0);
    const countOk = ap.approaching === sc.target && ap.count === sc.count;
    const adjusting = !countOk && ap.shortSince != null && t - ap.shortSince < ADJUST_WINDOW_S;

    const backendSignal = model.timelineSignalAt(dir, t);
    const displayedSignal = ap.signal;
    let signalStatus = 'na';
    if (backendSignal != null) {
      if (backendSignal === displayedSignal) signalStatus = 'ok';
      // History boundary between two per-second timeline samples (sub-second):
      else if (tlNext && tlNext.signals[dir] === displayedSignal && model.historySignalAt(dir, t) === displayedSignal)
        signalStatus = 'ok';
      else signalStatus = 'mismatch';
    }

    return {
      dir,
      recordCount: sc.count,
      scale: sc.scale,
      expectedModels: sc.target,
      displayedModels: ap.approaching,
      departing: ap.departing,
      countStatus: countOk ? 'ok' : adjusting ? 'adjusting' : 'mismatch',
      backendSignal,
      displayedSignal,
      signalStatus,
    };
  });

  const simRecord = rec ? rec.index : null;
  const tlRecord = tl ? tl.recordIndex : null;
  let recordStatus = 'na';
  if (tlRecord != null) {
    const atSample = tl ? model.recordAt(tl.t) : null;
    recordStatus = tlRecord === simRecord || (atSample && atSample.index === tlRecord) ? 'ok' : 'mismatch';
  }

  const st = engine.stats;
  const safetyOk = st.redLineCrossings === 0 && st.boxEntriesOnRed === 0 && st.conflictSteps === 0;
  const all = rows.every((r) => r.countStatus !== 'mismatch' && r.signalStatus !== 'mismatch') && recordStatus !== 'mismatch' && safetyOk;
  const adjusting = rows.some((r) => r.countStatus === 'adjusting');

  return {
    t,
    rows,
    record: { sim: simRecord, timeline: tlRecord, status: recordStatus },
    safety: {
      redLineCrossings: st.redLineCrossings,
      boxEntriesOnRed: st.boxEntriesOnRed,
      conflictSteps: st.conflictSteps,
      ok: safetyOk,
    },
    status: !all ? 'mismatch' : adjusting ? 'adjusting' : 'ok',
  };
}
