// Node self-test for the deterministic micro-simulation.
// Run:  node frontend/src/simulation/engine.selftest.mjs
//
// Builds synthetic signal runs in the backend's API shape (records + history +
// timeline + decisions, SPEC §7/§8), feeds them through buildRunModel() and the
// engine, and asserts:
//   1. determinism: two independent engines give identical states,
//   2. seeking (backward = reset + replay, forward = replay) gives identical states,
//   3. no vehicle crosses its stop line or enters the junction box on red,
//      no perpendicular vehicles share the junction box, no overlaps in a lane,
//   4. displayed lamps == backend signal, displayed models == scaled record count
//      (allowing a short "adjusting" window right after a record change),
//   5. seeking is fast (10-minute run well under a second).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createEngine, STEPS_PER_SECOND } from './engine.js';
import { buildRunModel, engineInputFromModel, formatTs } from './runModel.js';
import { computeSync } from './sync.js';
import { DIRECTIONS, BOX_ENTRY_S, scaleCount } from './layout.js';

const here = dirname(fileURLToPath(import.meta.url));
let failures = 0;
const results = [];
function check(name, cond, detail = '') {
  results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  if (!cond) failures++;
}

const pad = (n) => String(n).padStart(2, '0');
function iso(baseMs, sec) {
  const d = new Date(baseMs + Math.round(sec * 1000));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/**
 * Synthetic run in the API shape. Signals are produced by a simple scripted
 * phase sequence (not by the simulation) with yellow/all-red, then compressed
 * into history segments and per-second timeline samples, like the backend does.
 */
function makeRun({ id, duration, interval = 5, countsAt, classAt, plan = 'four_phase', greens, yellow = 3, allRed = 2 }) {
  const base = Date.UTC(2026, 11, 5, 10, 0, 0);
  const records = [];
  for (let k = 0, t = 0; t < duration; k++, t += interval) {
    const counts = countsAt(k, t);
    records.push({
      measurement_id: k + 1,
      timestamp: iso(base, t),
      offset_seconds: t,
      counts,
      densities: Object.fromEntries(DIRECTIONS.map((d) => [d, counts[d] >= 40 ? 'high' : counts[d] >= 15 ? 'medium' : 'low'])),
      class_counts: classAt ? classAt(k) : null,
    });
  }
  const phases = plan === 'two_phase' ? [['north', 'south'], ['east', 'west']] : [['north'], ['east'], ['south'], ['west']];
  // per-second state
  const state = []; // [{signals, phase, phaseState, remaining}]
  let t = 0;
  const pushState = (dur, signals, phase, phaseState) => {
    for (let i = 0; i < dur && t < duration; i++, t++) state.push({ signals: { ...signals }, phase, phaseState, remaining: dur - i });
  };
  const allRedSig = Object.fromEntries(DIRECTIONS.map((d) => [d, 'red']));
  pushState(allRed, allRedSig, null, 'all_red');
  const decisions = [];
  let p = 0;
  let g = 0;
  while (t < duration) {
    const dirs = phases[p % phases.length];
    const green = greens[g % greens.length];
    const sig = Object.fromEntries(DIRECTIONS.map((d) => [d, dirs.includes(d) ? 'green' : 'red']));
    decisions.push({
      seq: decisions.length + 1,
      timestamp: iso(base, t),
      sim_offset: t,
      decision_type: decisions.length === 0 ? 'initial' : 'switch',
      selected_direction: dirs.join('_'),
      green_duration: green,
      signals: sig,
      reason: `${dirs.join('+')} selected (synthetic test)`,
      record_index: Math.min(records.length - 1, Math.floor(t / interval)),
    });
    pushState(green, sig, dirs.join('_'), 'green');
    pushState(yellow, Object.fromEntries(DIRECTIONS.map((d) => [d, dirs.includes(d) ? 'yellow' : 'red'])), dirs.join('_'), 'yellow');
    pushState(allRed, allRedSig, dirs.join('_'), 'all_red');
    p++;
    g++;
  }
  const timeline = state.map((s, i) => ({
    t: i,
    timestamp: iso(base, i),
    signals: s.signals,
    queues: {},
    waiting: {},
    phase: s.phase,
    phase_state: s.phaseState,
    remaining: s.remaining,
    record_index: Math.min(records.length - 1, Math.floor(i / interval)),
  }));
  const history = [];
  for (const d of DIRECTIONS) {
    let start = 0;
    for (let i = 1; i <= state.length; i++) {
      if (i === state.length || state[i].signals[d] !== state[start].signals[d]) {
        history.push({ direction: d, signal_state: state[start].signals[d], start: iso(base, start), end: iso(base, i), duration: i - start });
        start = i;
      }
    }
  }
  return {
    run: { run_id: id, source_type: 'test_file', source_id: 'scn_test', source_name: id, mode: 'adaptive', start_ts: iso(base, 0), end_ts: iso(base, duration) },
    config: { phase_plan: plan, yellow, all_red: allRed, step: 1 },
    decisions,
    history,
    timeline,
    records,
    metrics: {},
  };
}

const smooth = (k) => ({
  north: Math.max(0, Math.round(30 + 28 * Math.sin(k / 7))),
  south: Math.max(0, Math.round(12 + 10 * Math.sin(k / 5 + 1))),
  east: Math.max(0, Math.round(45 + 20 * Math.cos(k / 9))),
  west: Math.max(0, Math.round(6 + 6 * Math.sin(k / 3))),
});
const bursty = (k) => ({
  north: [0, 70, 3, 55, 14, 15, 0, 41][k % 8],
  south: [12, 0, 66, 2, 30, 0, 9, 70][k % 8],
  east: [5, 33, 0, 70, 1, 28, 60, 0][k % 8],
  west: [70, 0, 20, 4, 0, 50, 13, 6][k % 8],
});
const classes = (k) => (k % 2 === 0 ? { car: 40 + (k % 5), motorcycle: 9, bus: 3, truck: 6 } : null);

function runScenario(label, raw, { countTolerance = 0 } = {}) {
  const model = buildRunModel(raw);
  const input = engineInputFromModel(model);
  const totalSteps = Math.floor(model.duration * STEPS_PER_SECOND + 1e-9);

  // --- engine A: step by step with independent safety checks ---
  const A = createEngine(input);
  const checkpoints = new Map();
  let redCross = 0;
  let boxOnRed = 0;
  let overlaps = 0;
  let lampMismatch = 0;
  let syncSignalMismatch = 0;
  let syncCountMismatch = 0;
  let syncRecordMismatch = 0;
  let adjustingSeconds = 0;
  let maxModels = 0;
  let prevS = new Map();
  A.forEachVehicle((v) => prevS.set(v.id, v.s));
  for (let n = 1; n <= totalSteps; n++) {
    A.step();
    const t = A.time;
    const nextS = new Map();
    for (const dir of DIRECTIONS) {
      const sig = model.signalAt(dir, t);
      if (A.approaches[dir].signal !== sig) lampMismatch++;
      maxModels = Math.max(maxModels, A.approaches[dir].approaching);
      for (const lane of A.lanes[dir]) {
        for (let i = 0; i < lane.length; i++) {
          const v = lane[i];
          const before = prevS.has(v.id) ? prevS.get(v.id) : v.s;
          if (sig === 'red' && before < 0 && v.s >= 0) redCross++;
          if (sig === 'red' && before < BOX_ENTRY_S && v.s >= BOX_ENTRY_S) boxOnRed++;
          if (i > 0 && lane[i - 1].s - lane[i - 1].len - v.s < 0.5) overlaps++;
          nextS.set(v.id, v.s);
        }
      }
    }
    prevS = nextS;
    if (n % STEPS_PER_SECOND === 0) {
      const sync = computeSync(model, A);
      for (const r of sync.rows) {
        if (r.signalStatus === 'mismatch') syncSignalMismatch++;
        if (r.countStatus === 'mismatch') syncCountMismatch++;
      }
      if (sync.record.status === 'mismatch') syncRecordMismatch++;
      if (sync.status === 'adjusting') adjustingSeconds++;
    }
    if (n % 100 === 0 || n === 1234) checkpoints.set(n, A.serialize());
  }

  // --- engine B: independent instance, fast-forward ---
  const B = createEngine(input);
  let identical = true;
  for (const [n, snap] of checkpoints) {
    B.advanceTo(n / STEPS_PER_SECOND);
    if (B.serialize() !== snap) {
      identical = false;
      break;
    }
  }

  // --- seeking: forward, backward (reset + replay), forward again ---
  const C = createEngine(input);
  C.advanceTo(model.duration * 0.8);
  C.advanceTo(123.45); // backward -> reset + replay to step 1234
  const seekBack = C.serialize() === checkpoints.get(1234);
  const tFwd = Math.floor(model.duration * 0.6 * 10) / 10;
  C.advanceTo(tFwd);
  const nF = Math.round(tFwd * 10);
  const nCheck = nF - (nF % 100);
  const D = createEngine(input).advanceTo(nCheck / 10);
  const seekFwd = D.serialize() === checkpoints.get(nCheck);

  const t0 = performance.now();
  const E = createEngine(input);
  E.advanceTo(model.duration);
  const seekMs = performance.now() - t0;
  const t1 = performance.now();
  E.advanceTo(model.duration / 2); // backward seek (reset + replay half)
  const seekBackMs = performance.now() - t1;

  check(`[${label}] two engines produce identical states at ${checkpoints.size} checkpoints`, identical);
  check(`[${label}] backward seek (reset + replay) is identical`, seekBack);
  check(`[${label}] forward seek is identical`, seekFwd);
  check(`[${label}] no stop-line crossing on red (independent check)`, redCross === 0, `${redCross}`);
  check(`[${label}] no junction-box entry on red (independent check)`, boxOnRed === 0, `${boxOnRed}`);
  check(`[${label}] engine safety counters all zero`, A.stats.redLineCrossings === 0 && A.stats.boxEntriesOnRed === 0 && A.stats.conflictSteps === 0, JSON.stringify({ red: A.stats.redLineCrossings, box: A.stats.boxEntriesOnRed, conflict: A.stats.conflictSteps }));
  check(`[${label}] no overlapping vehicles in a lane`, overlaps === 0, `${overlaps}`);
  check(`[${label}] lamp state == run history every step`, lampMismatch === 0, `${lampMismatch}`);
  check(`[${label}] sync: backend timeline signal == displayed light`, syncSignalMismatch === 0, `${syncSignalMismatch}`);
  const dirSeconds = Math.floor(model.duration) * DIRECTIONS.length;
  check(
    `[${label}] sync: displayed models == scaled record count${countTolerance ? ` (stress: <= ${countTolerance * 100}% of direction-seconds)` : ''}`,
    syncCountMismatch <= countTolerance * dirSeconds,
    `${syncCountMismatch} mismatch / ${dirSeconds} direction-seconds; ${adjustingSeconds}s with an approach still filling (vehicles entering)`,
  );
  check(`[${label}] sync: record index == timeline record_index`, syncRecordMismatch === 0, `${syncRecordMismatch}`);
  check(`[${label}] never more than 14 approaching models per approach`, maxModels <= 14, `max ${maxModels}`);
  check(`[${label}] full-run seek fast`, seekMs < 1000, `${model.duration}s run: ${seekMs.toFixed(1)} ms forward, ${seekBackMs.toFixed(1)} ms backward`);
  return { model, A, seekMs };
}

// ---- unit checks ----
check('scaleCount(0)', JSON.stringify(scaleCount(0)) === JSON.stringify({ count: 0, scale: 1, target: 0 }));
check('scaleCount(14) -> 14 models x1', scaleCount(14).target === 14 && scaleCount(14).scale === 1);
check('scaleCount(15) -> 8 models x2', scaleCount(15).target === 8 && scaleCount(15).scale === 2);
check('scaleCount(60) -> 12 models x5', scaleCount(60).target === 12 && scaleCount(60).scale === 5);
check('scaleCount(200) -> 14 models x15', scaleCount(200).target === 14 && scaleCount(200).scale === 15);
const engineSrc = readFileSync(join(here, 'engine.js'), 'utf8').replace(/\/\/.*$/gm, '');
check('engine.js does not use Math.random', !/Math\.random/.test(engineSrc));
check('formatTs is timezone independent', formatTs(Date.UTC(2026, 11, 5, 10, 0, 7)) === '2026-12-05 10:00:07');

// ---- scenarios ----
const r1 = runScenario(
  'smooth 10-min four-phase',
  makeRun({ id: 'run_selftest1', duration: 600, countsAt: smooth, classAt: classes, greens: [25, 14, 40, 10, 33, 60, 18, 22] }),
);
runScenario(
  'bursty stress 10-min two-phase',
  makeRun({ id: 'run_selftest2', duration: 600, countsAt: bursty, classAt: null, plan: 'two_phase', greens: [12, 45, 20, 60, 10] }),
  { countTolerance: 0.01 }, // every approach jumps 0<->70 every 5 s: entry from the far end needs time
);
const r3 = runScenario(
  'smooth 1-hour four-phase',
  makeRun({ id: 'run_selftest3', duration: 3600, countsAt: smooth, classAt: classes, greens: [30, 12, 55, 20, 41] }),
);

const m = r1.model;
console.log(
  `model: ${m.records.length} records, ${m.decisions.length} decisions, ${m.timeline.length} timeline samples, duration ${m.duration}s, start ${formatTs(m.startMs)}`,
);
console.log(
  `run1 stats: ${JSON.stringify(r1.A.stats)}; vehicles in scene at end: ${r1.A.vehicleCount()}; 1-hour run seek ${r3.seekMs.toFixed(0)} ms`,
);
for (const line of results) console.log(line);
console.log(failures === 0 ? `\nALL ${results.length} CHECKS PASSED` : `\n${failures} of ${results.length} CHECKS FAILED`);
process.exit(failures === 0 ? 0 : 1);
