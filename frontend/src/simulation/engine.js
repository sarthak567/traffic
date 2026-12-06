// Deterministic traffic micro-simulation (plain JS — no React, no three, no
// Math.random). It does NOT decide signals and does NOT invent demand:
//   * signal state per approach comes from `input.signalAt(dir, t)` (the
//     backend run's history/timeline),
//   * the number of vehicles per approach comes from `input.recordAt(t)` (the
//     measurement in effect at t), scaled to at most 14 models (layout.scaleCount).
// The only freedom the engine has is HOW vehicles move (car following, stopping
// at the line, clearing the junction); that is fixed-step and seeded, so the same
// run always produces the same vehicle states at the same sim time.
//
// Time: fixed step STEP = 0.1 s. Step n moves the state from t=(n-1)/10 to
// t=n/10 using the inputs at t=n/10 (so the state at time t has obeyed the
// signal in effect at t). Seeking backwards = reset() + replay from t=0;
// seeking forwards replays the same steps, so both give identical states.
//
// Movement model per lane: Intelligent Driver Model (IDM) car following plus a
// virtual stationary obstacle at the stop line when the vehicle must stop.
// Straight-through movement only (vehicles keep their lane across the junction
// and leave on the opposite arm). Traffic drives on the right (see layout.js).

import {
  DIRECTIONS,
  LANES_PER_DIRECTION,
  VEHICLE_SPECS,
  VEHICLE_CLASSES,
  SPAWN_S,
  BOX_ENTRY_S,
  BOX_EXIT_S,
  DESPAWN_S,
  scaleCount,
} from './layout.js';

export const STEP = 0.1;
export const STEPS_PER_SECOND = 10;

// IDM / behaviour parameters
const IDM_T = 1.0; // desired time headway to the leader (s)
const IDM_S0 = 2.0; // standstill bumper-to-bumper gap to the leader (m)
const IDM_B = 3.0; // comfortable deceleration (m/s^2)
const STOP_T = 0.8; // headway used against the stop line
const STOP_S0 = 0.4; // standstill distance kept to the stop-limit
const STOP_LIMIT = -0.3; // a stopped vehicle's front stays 0.3 m behind the line
const MAX_DECEL = 9.0; // emergency deceleration bound (m/s^2)
const YELLOW_DECEL = 6.0; // on yellow: stop if possible with this deceleration
const MIN_GAP = 0.8; // hard bumper-to-bumper lower bound (m)
const JAM_GAP = 2.0; // spacing of the initial queue (m)
const SPAWN_MIN_FREE = 3.0; // min free road ahead of a newly spawned vehicle (m)
/**
 * Surplus vehicles are removed at once, but missing ones must drive in from the
 * far end, so a shortfall may exist for a few seconds after a record raises the
 * target (or while a green discharges faster than vehicles can enter). The sync
 * check reports such a shortfall as "adjusting" while it is younger than this.
 */
export const ADJUST_WINDOW_S = 10;

/** Used only when a record has no class_counts: "mostly cars" fixed mix. */
const DEFAULT_MIX = { car: 0.74, motorcycle: 0.12, bus: 0.05, truck: 0.09 };

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedFrom(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value >>> 0;
  const str = String(value ?? 'traffic');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function normSignal(v) {
  return v === 'green' || v === 'yellow' ? v : 'red';
}

function classWeights(record) {
  const cc = record && record.classCounts;
  const src = cc || DEFAULT_MIX;
  let total = 0;
  for (const c of VEHICLE_CLASSES) total += Math.max(0, src[c] || 0);
  const w = {};
  for (const c of VEHICLE_CLASSES) w[c] = total > 0 ? Math.max(0, src[c] || 0) / total : c === 'car' ? 1 : 0;
  return w;
}

// Smooth weighted round-robin (deterministic proportional allocation).
function peekClass(ap) {
  let best = 'car';
  let bestVal = -Infinity;
  for (const c of VEHICLE_CLASSES) {
    if (ap.weights[c] <= 0) continue;
    const v = ap.wrr[c] + ap.weights[c];
    if (v > bestVal + 1e-12) {
      bestVal = v;
      best = c;
    }
  }
  return best;
}
function commitClass(ap, cls) {
  let total = 0;
  for (const c of VEHICLE_CLASSES) {
    ap.wrr[c] += ap.weights[c];
    total += ap.weights[c];
  }
  ap.wrr[cls] -= total;
}

export class TrafficEngine {
  /**
   * @param {{duration:number, seed?:number|string, signalAt:(dir:string,t:number)=>string,
   *          recordAt:(t:number)=>({index:number,counts:Object,classCounts?:Object}|null)}} input
   */
  constructor(input) {
    this.duration = Math.max(0, Number(input.duration) || 0);
    this.maxStep = Math.floor(this.duration * STEPS_PER_SECOND + 1e-9);
    this.seed = seedFrom(input.seed);
    this.signalAt = input.signalAt;
    this.recordAt = input.recordAt;
    this.reset();
  }

  reset() {
    this.n = 0;
    this.time = 0;
    this.nextId = 1;
    this.rng = mulberry32(this.seed);
    this.stats = {
      spawned: 0,
      despawned: 0,
      removedSurplus: 0,
      crossedOnGreen: 0,
      crossedOnYellow: 0,
      redLineCrossings: 0, // vehicles crossing their stop line on red (must stay 0)
      boxEntriesOnRed: 0, // vehicles entering the junction box on red (must stay 0)
      conflictSteps: 0, // steps with perpendicular vehicles inside the box together
    };
    this.lanes = {};
    this.approaches = {};
    DIRECTIONS.forEach((dir, di) => {
      this.lanes[dir] = Array.from({ length: LANES_PER_DIRECTION }, () => []);
      const wrr = {};
      for (const c of VEHICLE_CLASSES) wrr[c] = this.rng() * 0.5 - 0.25 + di * 0.01;
      this.approaches[dir] = {
        dir,
        signal: 'red',
        prevSignal: 'red',
        signalSince: 0,
        count: 0,
        scale: 1,
        target: 0,
        recordIndex: -1,
        approaching: 0,
        departing: 0,
        stopped: 0,
        lastTargetChange: 0,
        shortSince: null, // sim time since when approaching < target (null = no shortfall)
        weights: classWeights(null),
        wrr,
      };
    });
    this._readInputs(0, true);
    for (const dir of DIRECTIONS) this._initialQueue(dir);
    this._count();
    this._trackShortfall(0);
  }

  _trackShortfall(t) {
    for (const dir of DIRECTIONS) {
      const ap = this.approaches[dir];
      if (ap.approaching < ap.target) {
        if (ap.shortSince == null) ap.shortSince = t;
      } else ap.shortSince = null;
    }
  }

  _readInputs(t, initial = false) {
    const rec = this.recordAt ? this.recordAt(t) : null;
    for (const dir of DIRECTIONS) {
      const ap = this.approaches[dir];
      const sig = normSignal(this.signalAt ? this.signalAt(dir, t) : 'red');
      ap.prevSignal = initial ? sig : ap.signal;
      if (sig !== ap.signal || initial) {
        ap.signalSince = t;
        if (sig === 'yellow') {
          // New yellow: every vehicle not yet past the line decides afresh.
          for (const lane of this.lanes[dir]) for (const v of lane) if (!v.passed) v.yd = 0;
        }
      }
      ap.signal = sig;
      const sc = scaleCount(rec ? rec.counts[dir] : 0);
      if (!initial && sc.target !== ap.target) ap.lastTargetChange = t;
      ap.count = sc.count;
      ap.scale = sc.scale;
      ap.target = sc.target;
      ap.recordIndex = rec ? rec.index : -1;
      ap.weights = classWeights(rec);
    }
  }

  _newVehicle(dir, lane, cls, s, v) {
    const spec = VEHICLE_SPECS[cls];
    return {
      id: this.nextId++,
      dir,
      lane,
      cls,
      len: spec.length,
      v0: spec.v0 * (0.92 + 0.16 * this.rng()),
      accel: spec.accel,
      tint: this.rng(), // visual shade variation only
      s,
      ps: s,
      v,
      a: 0,
      passed: false,
      yd: 0, // yellow decision: 0 undecided, 1 stop, 2 go
      inBox: false,
      boxDone: false,
    };
  }

  /** At t = 0 the record's vehicles are shown already queued behind the stop line. */
  _initialQueue(dir) {
    const ap = this.approaches[dir];
    const lanes = this.lanes[dir];
    for (let k = 0; k < ap.target; k++) {
      const cls = peekClass(ap);
      const len = VEHICLE_SPECS[cls].length;
      let best = 0;
      let bestTail = Infinity;
      for (let li = 0; li < lanes.length; li++) {
        const last = lanes[li][lanes[li].length - 1];
        const tail = last ? last.s - last.len - JAM_GAP : STOP_LIMIT;
        // pick the lane whose queue tail is closest to the line (shortest queue)
        if (bestTail === Infinity || tail > bestTail + 1e-9) {
          bestTail = tail;
          best = li;
        }
      }
      if (bestTail - len < SPAWN_S) break;
      commitClass(ap, cls);
      const veh = this._newVehicle(dir, best, cls, bestTail, 0);
      lanes[best].push(veh);
      this.stats.spawned++;
    }
  }

  /** Advance one fixed step of 0.1 s. */
  step() {
    this.n += 1;
    const t = this.n / STEPS_PER_SECOND;
    this.time = t;
    this._readInputs(t);
    for (const dir of DIRECTIONS) this._move(dir);
    this._count();
    for (const dir of DIRECTIONS) {
      this._removeSurplus(dir);
      this._spawn(dir);
    }
    this._count();
    this._trackShortfall(t);
    this._checkConflicts();
  }

  _move(dir) {
    const sig = this.approaches[dir].signal;
    const st = this.stats;
    for (const lane of this.lanes[dir]) {
      let leader = null;
      for (let i = 0; i < lane.length; i++) {
        const v = lane[i];
        const s = v.s;
        const vel = v.v;
        v.ps = s;

        let mustStop = false;
        if (!v.passed) {
          if (sig === 'red') mustStop = true;
          else if (sig === 'yellow') {
            if (v.yd === 0) {
              const dist = Math.max(0, STOP_LIMIT - s);
              v.yd = (vel * vel) / (2 * YELLOW_DECEL) <= dist + 0.25 ? 1 : 2;
            }
            mustStop = v.yd === 1;
          }
        }

        // IDM acceleration: free road, leader, stop line (take the minimum).
        const r = vel / v.v0;
        const r4 = r * r * r * r;
        const sqrtAB = 2 * Math.sqrt(v.accel * IDM_B);
        let acc = v.accel * (1 - r4);
        if (leader) {
          const gap = Math.max(0.05, leader.s - leader.len - s);
          const sStar = IDM_S0 + Math.max(0, vel * IDM_T + (vel * (vel - leader.v)) / sqrtAB);
          const q = sStar / gap;
          acc = Math.min(acc, v.accel * (1 - r4 - q * q));
        }
        if (mustStop) {
          const gap = Math.max(0.05, STOP_LIMIT + STOP_S0 - s);
          const sStar = STOP_S0 + Math.max(0, vel * STOP_T + (vel * vel) / sqrtAB);
          const q = sStar / gap;
          acc = Math.min(acc, v.accel * (1 - r4 - q * q));
        }
        if (acc < -MAX_DECEL) acc = -MAX_DECEL;
        if (acc > v.accel) acc = v.accel;

        let nv = vel + acc * STEP;
        let ns;
        if (nv <= 0) {
          ns = acc < 0 ? s + (vel * vel) / (-2 * acc) : s;
          nv = 0;
        } else {
          ns = s + (vel + nv) * 0.5 * STEP;
        }

        // Hard constraints (guarantee no overlap and no crossing on red/stop).
        if (leader) {
          const lim = leader.s - leader.len - MIN_GAP;
          if (ns > lim) {
            ns = Math.max(s, lim);
            if (nv > leader.v) nv = leader.v;
          }
        }
        if (mustStop && ns > STOP_LIMIT) {
          ns = Math.max(s, STOP_LIMIT);
          nv = 0;
        }

        if (!v.passed && ns >= 0) {
          v.passed = true;
          if (sig === 'green') st.crossedOnGreen++;
          else if (sig === 'yellow') st.crossedOnYellow++;
          else st.redLineCrossings++;
        }
        if (!v.inBox && !v.boxDone && ns >= BOX_ENTRY_S) {
          v.inBox = true;
          if (sig === 'red') st.boxEntriesOnRed++;
        }
        if (v.inBox && ns - v.len > BOX_EXIT_S) {
          v.inBox = false;
          v.boxDone = true;
        }

        v.a = (nv - vel) / STEP;
        v.s = ns;
        v.v = nv;
        leader = v;
      }
      while (lane.length && lane[0].s - lane[0].len > DESPAWN_S) {
        lane.shift();
        st.despawned++;
      }
    }
  }

  /** Keep "approaching" == target: drop surplus vehicles from the back of the queue. */
  _removeSurplus(dir) {
    const ap = this.approaches[dir];
    const lanes = this.lanes[dir];
    while (ap.approaching > ap.target) {
      let pick = -1;
      let pickS = Infinity;
      for (let li = lanes.length - 1; li >= 0; li--) {
        const last = lanes[li][lanes[li].length - 1];
        if (last && !last.passed && last.s < pickS - 1e-9) {
          pickS = last.s;
          pick = li;
        }
      }
      if (pick < 0) break;
      lanes[pick].pop();
      ap.approaching--;
      this.stats.removedSurplus++;
    }
  }

  /** Spawn at the far end of the arm, only where there is room. */
  _spawn(dir) {
    const ap = this.approaches[dir];
    const lanes = this.lanes[dir];
    let guard = 0;
    while (ap.approaching < ap.target && guard++ < 4) {
      const cls = peekClass(ap);
      const spec = VEHICLE_SPECS[cls];
      let best = -1;
      let bestFree = -Infinity;
      for (let li = 0; li < lanes.length; li++) {
        const last = lanes[li][lanes[li].length - 1];
        const free = last ? last.s - last.len - SPAWN_S : Infinity;
        if (free > bestFree + 1e-9) {
          bestFree = free;
          best = li;
        }
      }
      if (best < 0 || bestFree < SPAWN_MIN_FREE) break;
      const last = lanes[best][lanes[best].length - 1];
      // Enter roughly at the leader's speed with a speed-appropriate gap (entering
      // into a tight gap would brake the newcomer and jam the entry), and never
      // faster than a speed from which it can still stop behind its leader.
      let speed = spec.v0;
      if (last) {
        // need at least the IDM equilibrium gap at the leader's speed ...
        if (bestFree < IDM_S0 + IDM_T * Math.min(spec.v0, last.v)) break;
        // ... then enter as fast as the gap allows (equilibrium gap, can stop behind leader)
        const room = Math.max(0, bestFree - IDM_S0);
        speed = Math.min(spec.v0, room / IDM_T, last.v + Math.sqrt(2 * IDM_B * room));
        speed = Math.max(speed, Math.min(spec.v0, last.v));
      }
      commitClass(ap, cls);
      lanes[best].push(this._newVehicle(dir, best, cls, SPAWN_S, speed));
      ap.approaching++;
      this.stats.spawned++;
    }
  }

  _count() {
    for (const dir of DIRECTIONS) {
      const ap = this.approaches[dir];
      let approaching = 0;
      let departing = 0;
      let stopped = 0;
      for (const lane of this.lanes[dir]) {
        for (const v of lane) {
          if (v.passed) departing++;
          else {
            approaching++;
            if (v.v < 0.3) stopped++;
          }
        }
      }
      ap.approaching = approaching;
      ap.departing = departing;
      ap.stopped = stopped;
    }
  }

  _checkConflicts() {
    let ns = false;
    let ew = false;
    for (const dir of DIRECTIONS) {
      let occupied = false;
      for (const lane of this.lanes[dir]) {
        for (const v of lane) {
          if (v.inBox) {
            occupied = true;
            break;
          }
        }
        if (occupied) break;
      }
      if (!occupied) continue;
      if (dir === 'north' || dir === 'south') ns = true;
      else ew = true;
    }
    if (ns && ew) this.stats.conflictSteps++;
  }

  /** Bring the state to sim time t (clamped to [0, duration]); backwards = reset + replay. */
  advanceTo(t) {
    const tt = Math.max(0, Math.min(Number(t) || 0, this.duration));
    const target = Math.min(this.maxStep, Math.floor(tt * STEPS_PER_SECOND + 1e-9));
    if (target < this.n) this.reset();
    while (this.n < target) this.step();
    return this;
  }

  /** Render interpolation factor between the previous and current step. */
  alphaFor(t) {
    const a = t * STEPS_PER_SECOND - this.n;
    return a < 0 ? 0 : a > 1 ? 1 : a;
  }

  forEachVehicle(fn) {
    for (const dir of DIRECTIONS) for (const lane of this.lanes[dir]) for (const v of lane) fn(v);
  }

  vehicleCount() {
    let n = 0;
    for (const dir of DIRECTIONS) for (const lane of this.lanes[dir]) n += lane.length;
    return n;
  }

  /** Canonical, exact serialisation of the full state (used by the determinism test). */
  serialize() {
    const parts = [this.n];
    for (const dir of DIRECTIONS) {
      const ap = this.approaches[dir];
      parts.push(dir, ap.signal, ap.count, ap.scale, ap.target, ap.recordIndex, ap.approaching, ap.departing);
      for (const lane of this.lanes[dir]) {
        parts.push('|');
        for (const v of lane) parts.push(v.id, v.cls, v.s, v.v, v.passed ? 1 : 0, v.yd);
      }
    }
    parts.push(JSON.stringify(this.stats));
    return parts.join(',');
  }
}

export function createEngine(input) {
  return new TrafficEngine(input);
}
