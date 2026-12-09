"""Adaptive traffic-signal controller (spec §7).

Pure and deterministic: no database, no randomness, no wall-clock time. The same
records and configuration always give the same decisions (and decision_hash).

How it works
------------
The controller replays the traffic records on a 1-second simulation clock.
Every record is an observation of how many vehicles queue on each approach;
between records the queues are estimated (they shrink while the approach has a
green light). On every tick:

1. Observe   - when a record's time is reached, its counts replace the queue
               estimates, and its density / occupancy values are adopted.
2. Decide    - the phase state machine runs (GREEN -> YELLOW -> ALL_RED -> next GREEN)
               and every choice it makes is logged with a plain-language reason.
3. Discharge - each green approach releases `saturation_flow * lanes` vehicles/s.
4. Account   - waiting times, vehicle delay and a timeline sample are recorded.

Queue accounting (per approach, auditable)
------------------------------------------
An observation is an *absolute* measurement of the queue, so the controller books
the difference between the measurement and its own estimate instead of silently
overwriting it. With `estimated` = the queue the controller carried into that
simulation second (after the previous second's discharge):

* delta = observed - estimated
* delta > 0  -> new demand: `arrivals[d] += delta` ("new vehicles that appeared
                since the last observation").
* delta < 0  -> the estimate was too high (vehicles never queued, or left by
                another route): `corrections[d] += delta`, a negative number.
                Arrivals are never reduced - a downward revision is booked on its
                own line, so the two are separately visible.
* the first observation of a run (t = 0) is the backlog the controller inherits:
  it fills `initial_queue[d]` and is *not* counted as an arrival.
* the queue always becomes the observed value, i.e. q = q + delta, so the books
  close exactly for every direction and every run:

      initial + arrivals + corrections - departures = final queue

  `departures[d]` are the vehicles actually released by discharge - the same
  number the long-standing `served` counter holds - and the result exposes the
  identity per direction (`metrics["conservation"]`) plus a `balanced` verdict
  (|residual| <= 0.51 vehicles, i.e. rounding slack only).
* every |delta| > 0.5 vehicles is additionally recorded as
  `{t, direction, estimated, observed, delta}` in the run result's `corrections`
  (first 500 kept, total count and per-direction totals alongside). The 0.5
  threshold only controls *reporting*: sub-threshold deltas still move the queue
  and still sit in the `arrivals` / `corrections` sums, they are just not listed.
* if several records fall into the same simulation second, only the newest is
  applied (as before) and only that one contributes a delta; counts are absolute
  queue measurements, so the skipped record is contained in the applied one.
* a `queue_zero_event` is counted for every green phase and approach whose queue
  reaches exactly 0 while that green runs, provided the approach carried at least
  one vehicle at some point during that same green (a green that starts and ends
  empty is not an event).

Priority of an approach d (the score the adaptive controller ranks by):

    P[d] = w_count * queue[d] + w_density * level_score[d]
         + w_occupancy * occupancy[d] + w_wait * waited_seconds[d]

A phase's priority is the sum over its approaches. Green time for a phase:

    green = clamp(min_green + seconds_per_vehicle * largest_queue / lanes,
                  min_green, max_green)

Safety rules enforced by construction and verified independently from the
recorded signal trace: never two conflicting greens, every green ends with
yellow then all-red, greens last between min_green and max_green (only a
"hold", when nobody else is waiting, may run past max_green).
"""
from __future__ import annotations

import hashlib
import json
import math
import statistics
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from .levels import DIRECTIONS, LEVEL_SCORE, level_from_count

DEFAULT_CONFIG: dict[str, Any] = {
    "mode": "adaptive",
    "phase_plan": "four_phase",
    "min_green": 10,
    "max_green": 60,
    "yellow": 3,
    "all_red": 2,
    "seconds_per_vehicle": 2.0,
    "lanes": 2,
    "saturation_flow": 0.5,
    "w_count": 1.0,
    "w_density": 8.0,
    "w_occupancy": 20.0,
    "w_wait": 0.4,
    "max_wait": 120,
    "preempt_ratio": 2.0,
    "fixed_green": 30,
    "step": 1,
}

PARAMETERS: dict[str, dict[str, Any]] = {
    "mode": {
        "type": "choice", "choices": ["adaptive", "fixed"],
        "description": "adaptive = demand-responsive controller; fixed = fixed-time round-robin baseline.",
    },
    "phase_plan": {
        "type": "choice", "choices": ["four_phase", "two_phase"],
        "description": "four_phase: N, E, S, W each get an exclusive green. two_phase: N+S together, then E+W.",
    },
    "min_green": {"type": "number", "unit": "s", "min": 1, "max": 300,
                  "description": "Shortest green a phase receives once selected."},
    "max_green": {"type": "number", "unit": "s", "min": 1, "max": 600,
                  "description": "Longest green while another approach is waiting."},
    "yellow": {"type": "number", "unit": "s", "min": 1, "max": 10,
               "description": "Yellow (amber) interval after every green."},
    "all_red": {"type": "number", "unit": "s", "min": 1, "max": 10,
                "description": "All-red clearance after every yellow, before the next green."},
    "seconds_per_vehicle": {"type": "number", "unit": "s/veh", "min": 0, "max": 30,
                            "description": "Green time needed per queued vehicle per lane."},
    "lanes": {"type": "integer", "unit": "lanes", "min": 1, "max": 8,
              "description": "Lanes per approach (queues discharge in parallel)."},
    "saturation_flow": {"type": "number", "unit": "veh/s/lane", "min": 0.05, "max": 5,
                        "description": "Vehicles released per second per lane while green."},
    "w_count": {"type": "number", "unit": "per veh", "min": 0, "max": 100,
                "description": "Priority weight of the queued vehicle count."},
    "w_density": {"type": "number", "unit": "per level", "min": 0, "max": 1000,
                  "description": "Priority weight of the density level (low 0, medium 1, high 2)."},
    "w_occupancy": {"type": "number", "unit": "per 1.0", "min": 0, "max": 1000,
                    "description": "Priority weight of zone occupancy (0..1, video data only)."},
    "w_wait": {"type": "number", "unit": "per s", "min": 0, "max": 100,
               "description": "Priority weight of the time an approach has waited on red."},
    "max_wait": {"type": "number", "unit": "s", "min": 10, "max": 3600,
                 "description": "Starvation guard: an approach with vehicles waiting this long is served next."},
    "preempt_ratio": {"type": "number", "unit": "x", "min": 1, "max": 100,
                      "description": "After min_green, end the green early if another phase's priority exceeds this multiple of the current one."},
    "fixed_green": {"type": "number", "unit": "s", "min": 1, "max": 600,
                    "description": "Green per phase in the fixed-time baseline."},
    "step": {"type": "integer", "unit": "s", "min": 1, "max": 5,
             "description": "Simulation tick length."},
}

PHASE_PLANS: dict[str, tuple[tuple[str, ...], ...]] = {
    # Order = round-robin order = tie-break order.
    "four_phase": (("north",), ("east",), ("south",), ("west",)),
    "two_phase": (("north", "south"), ("east", "west")),
}

GREEN, YELLOW, RED = "green", "yellow", "red"
ALL_RED = "all_red"  # phase state between yellow and the next green
SINGLE_RECORD_HORIZON_S = 60  # simulated time after the last record when only one record exists
MAX_TIMELINE_SAMPLES = 20_000  # longer runs sample the timeline every N ticks

# Queue accounting: report an observation that moved the queue by more than this
# many vehicles, keep at most the first MAX_CORRECTIONS of them, and accept a
# conservation residual of up to CONSERVATION_TOLERANCE vehicles (rounding slack).
CORRECTION_THRESHOLD = 0.5
MAX_CORRECTIONS = 500
CONSERVATION_TOLERANCE = 0.51


def resolve_config(overrides: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Merge user overrides into DEFAULT_CONFIG; raise ValueError with a readable message if invalid."""
    cfg = dict(DEFAULT_CONFIG)
    for key, value in (overrides or {}).items():
        if value is None:
            continue
        spec = PARAMETERS.get(key)
        if spec is None:
            raise ValueError(f"Unknown signal-control parameter '{key}'")
        if spec["type"] == "choice":
            if value not in spec["choices"]:
                raise ValueError(f"{key} must be one of {', '.join(spec['choices'])} (got {value!r})")
            cfg[key] = value
            continue
        try:
            number = float(value)
        except (TypeError, ValueError):
            raise ValueError(f"{key} must be a number (got {value!r})") from None
        if not math.isfinite(number) or not spec["min"] <= number <= spec["max"]:
            raise ValueError(f"{key} must be between {spec['min']} and {spec['max']} (got {value!r})")
        if spec["type"] == "integer" and not number.is_integer():
            raise ValueError(f"{key} must be a whole number (got {value!r})")
        cfg[key] = int(number) if number.is_integer() else number
    if cfg["max_green"] < cfg["min_green"]:
        raise ValueError(f"max_green ({cfg['max_green']}) must be >= min_green ({cfg['min_green']})")
    return cfg


def compare_metrics(adaptive: Mapping[str, Any], baseline: Mapping[str, Any]) -> dict[str, float]:
    """Improvement of the adaptive run over the fixed baseline in percent (positive = adaptive better)."""

    def pct(key: str) -> float:
        base, value = float(baseline[key]), float(adaptive[key])
        return round((base - value) / base * 100, 1) if base > 0 else 0.0

    return {
        "avg_wait_pct": pct("avg_wait_s"),
        "total_delay_pct": pct("total_delay_veh_s"),
        "max_wait_pct": pct("max_wait_s"),
    }


def decision_hash(decisions: Sequence[Mapping[str, Any]]) -> str:
    canonical = json.dumps(decisions, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def run_controller(records: Sequence[Mapping[str, Any]], config: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Simulate the intersection over `records` and return decisions, history, timeline and metrics."""
    cfg = resolve_config(config)
    return _Simulation(_normalize_records(records), cfg).run()


# ---------------------------------------------------------------------------
# Internals
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class _Record:
    offset: float  # seconds since the first record
    counts: dict[str, int]
    densities: dict[str, str]
    occupancy: dict[str, float]  # missing values count as 0 in the priority formula


def _normalize_records(records: Sequence[Mapping[str, Any]]) -> tuple[list[_Record], datetime]:
    """Sort records by time and convert them to offsets from the first record (returned as t0)."""
    if not records:
        raise ValueError("At least one traffic record is required")
    rows: list[tuple[datetime, int, _Record]] = []
    for index, rec in enumerate(records):
        ts = rec["timestamp"]
        ts = datetime.fromisoformat(ts) if isinstance(ts, str) else ts
        counts_in = rec.get("counts") or {}
        dens_in = rec.get("densities") or {}
        occ_in = rec.get("occupancy") or {}
        counts = {d: max(0, int(round(float(counts_in.get(d) or 0)))) for d in DIRECTIONS}
        densities = {
            d: dens_in[d] if dens_in.get(d) in LEVEL_SCORE else level_from_count(counts[d])
            for d in DIRECTIONS
        }
        occupancy = {d: float(occ_in.get(d) or 0.0) for d in DIRECTIONS}
        rows.append((ts.replace(tzinfo=None), index, _Record(0.0, counts, densities, occupancy)))
    rows.sort(key=lambda row: (row[0], row[1]))
    t0 = rows[0][0]
    normalized = [_Record((ts - t0).total_seconds(), r.counts, r.densities, r.occupancy) for ts, _, r in rows]
    return normalized, t0


def _n(value: float) -> str:
    """Compact number for reasons: 60, 76.8, 0.25 (at most two decimals)."""
    text = f"{value:.2f}".rstrip("0").rstrip(".")
    return "0" if text == "-0" else text


def _iso(ts: datetime) -> str:
    return ts.isoformat(timespec="seconds") if ts.microsecond == 0 else ts.isoformat()


class _Simulation:
    def __init__(self, normalized: tuple[list[_Record], datetime], cfg: dict[str, Any]) -> None:
        records, t0 = normalized
        self.cfg = cfg
        self.recs = records
        self.t0 = t0
        self.phases = PHASE_PLANS[cfg["phase_plan"]]
        self.adaptive = cfg["mode"] == "adaptive"
        self.step: int = cfg["step"]

        gaps = [b.offset - a.offset for a, b in zip(records, records[1:]) if b.offset > a.offset]
        self.record_interval = statistics.median(gaps) if gaps else SINGLE_RECORD_HORIZON_S
        # Simulate until one typical record interval after the last record.
        self.n_ticks = max(1, math.ceil((records[-1].offset + self.record_interval) / self.step - 1e-9))

        # Traffic state (queue estimates, waiting time, latest density/occupancy observations).
        self.q = dict.fromkeys(DIRECTIONS, 0.0)
        self.w = dict.fromkeys(DIRECTIONS, 0.0)
        self.dens = dict.fromkeys(DIRECTIONS, "low")
        self.occ = dict.fromkeys(DIRECTIONS, 0.0)
        self.rec_idx = -1

        # Signal state machine. The run starts with an all-red clearance.
        self.phase: int | None = None
        self.last_phase: int | None = None  # phase whose green ended most recently
        self.state = ALL_RED
        self.elapsed = 0  # seconds spent in the current state before this tick
        self.planned = 0.0  # planned green length of the current phase
        self.hold = False  # current green was held because nobody else was waiting
        self.green_start_tick = 0

        # Outputs and accounting.
        self.decisions: list[dict[str, Any]] = []
        self.timeline: list[dict[str, Any]] = []
        self.trace: list[tuple[tuple[str, ...], int]] = []  # per tick: signals, decisions so far
        self.hold_green_starts: set[int] = set()
        self.served = dict.fromkeys(DIRECTIONS, 0.0)
        self.max_wait = dict.fromkeys(DIRECTIONS, 0.0)
        self.had_demand: set[str] = set()
        self.ever_green: set[str] = set()
        self.wait_weighted = 0.0  # sum of wait x queue at green starts
        self.wait_weight = 0.0  # sum of queue at green starts
        self.total_delay = 0.0
        self.num_switches = 0
        self.cycles = 0
        self._cycle_served: set[int] = set()

        # Queue accounting (per approach): booked from the observations, never faked.
        self.initial_queue = dict.fromkeys(DIRECTIONS, 0.0)  # backlog inherited at t = 0
        self.arrivals = dict.fromkeys(DIRECTIONS, 0.0)  # cumulative new demand
        self.departures = dict.fromkeys(DIRECTIONS, 0.0)  # cumulative released by discharge
        self.corrections_sum = dict.fromkeys(DIRECTIONS, 0.0)  # cumulative downward revisions (<= 0)
        self.corrections: list[dict[str, Any]] = []  # reported corrections, capped
        self.corrections_total = 0  # every reported correction, including the dropped ones
        self.corrections_per_direction: dict[str, dict[str, Any]] = {
            d: {"count": 0, "up": 0, "down": 0, "delta_sum": 0.0} for d in DIRECTIONS
        }
        self.observed_any = False  # the first observation fills initial_queue
        self.tick_arrivals = dict.fromkeys(DIRECTIONS, 0.0)  # arrivals seen in the current second
        self.final_queue = dict.fromkeys(DIRECTIONS, 0.0)  # queue carried out of the run
        self.served_this_green = dict.fromkeys(DIRECTIONS, 0.0)  # released since the current green began
        self.queue_zero_events = 0  # green phases that cleared their queue
        self.zero_events_per_direction: dict[str, int] = dict.fromkeys(DIRECTIONS, 0)
        self._green_positive: set[str] = set()  # approaches that carried vehicles during this green
        self._green_cleared: set[str] = set()  # approaches already counted as cleared in this green

    # ---- main loop --------------------------------------------------------

    def run(self) -> dict[str, Any]:
        stride = max(1, math.ceil(self.n_ticks / MAX_TIMELINE_SAMPLES))
        for k in range(self.n_ticks):
            t = k * self.step
            new_record = self._observe(t)
            queues_seen, waits_seen, prios = dict(self.q), dict(self.w), self._priorities()
            arrivals_seen = dict(self.tick_arrivals)
            self._phase_logic(t, k, new_record)
            signals = self._signals()
            released = self._discharge(signals)
            if k % stride == 0:
                self.timeline.append(
                    self._sample(t, signals, queues_seen, waits_seen, prios, arrivals_seen, released)
                )
            self._update_waiting(signals)
            self.total_delay += sum(self.q[d] for d in DIRECTIONS if signals[d] != GREEN) * self.step
            self.trace.append((tuple(signals[d] for d in DIRECTIONS), len(self.decisions)))
            self.elapsed += self.step
        return self._result()

    def _observe(self, t: int) -> bool:
        """Step 1: adopt every record whose time has been reached (the newest wins).

        The adopted observation replaces the queue estimates and is booked into the
        queue accounting exactly as the module docstring describes.
        """
        new = False
        while self.rec_idx + 1 < len(self.recs) and self.recs[self.rec_idx + 1].offset <= t + 1e-9:
            self.rec_idx += 1
            new = True
        self.tick_arrivals = dict.fromkeys(DIRECTIONS, 0.0)
        if not new:
            return False
        rec = self.recs[self.rec_idx]
        first = not self.observed_any
        for d in DIRECTIONS:
            estimated = self.q[d]
            observed = float(rec.counts[d])
            self.q[d] = observed  # observation overrides the estimate
            self.dens[d] = rec.densities[d]
            self.occ[d] = rec.occupancy[d]
            if rec.counts[d] > 0:
                self.had_demand.add(d)
            self._book_observation(t, d, estimated, observed, first=first)
        self.observed_any = True
        return True

    def _book_observation(self, t: int, d: str, estimated: float, observed: float, *, first: bool) -> None:
        """Split one observation into initial queue / arrivals / corrections (module docstring)."""
        if first:
            self.initial_queue[d] = observed
            return
        delta = observed - estimated
        if delta > 0:
            self.arrivals[d] += delta
            self.tick_arrivals[d] = delta
        elif delta < 0:
            self.corrections_sum[d] += delta
        if abs(delta) <= CORRECTION_THRESHOLD:  # sub-threshold: booked, only not listed
            return
        self.corrections_total += 1
        stats = self.corrections_per_direction[d]
        stats["count"] += 1
        stats["up" if delta > 0 else "down"] += 1
        stats["delta_sum"] += delta
        if len(self.corrections) < MAX_CORRECTIONS:
            self.corrections.append({
                "t": float(t),
                "direction": d,
                "estimated": round(estimated, 2),
                "observed": observed,
                "delta": round(delta, 2),
            })

    def _phase_logic(self, t: int, k: int, new_record: bool) -> None:
        """Step 2: advance the GREEN -> YELLOW -> ALL_RED -> GREEN state machine."""
        cfg = self.cfg
        if self.state == ALL_RED:
            if self.elapsed >= cfg["all_red"]:
                self._start_green(t, k)
            return
        if self.state == YELLOW:
            if self.elapsed >= cfg["yellow"]:
                self.state, self.elapsed = ALL_RED, 0
            return
        if not self.adaptive:
            if self.elapsed >= self.planned:
                self._end_green(t, None, "")  # fixed plan: the cycle decision already announced it
            return
        self._adaptive_green(t, new_record)

    def _adaptive_green(self, t: int, new_record: bool) -> None:
        cfg = self.cfg
        cur, el = self.phase, self.elapsed
        assert cur is not None
        prios = self._priorities()
        pp = self._phase_priorities(prios)
        others = [i for i in range(len(self.phases)) if i != cur and self._demand(i) > 0]
        cur_demand = self._demand(cur)

        # (a) Never exceed max_green while another approach has demand (only reachable when holding).
        if el >= cfg["max_green"] and others:
            self._end_green(t, "max_out", self._why_max_out(others))
            return

        # (b) Starvation guard, checked every tick once min_green has been served.
        starving = [i for i in others if self._starving(i)]
        if starving and el >= cfg["min_green"]:
            i = self._most_waiting(starving)
            d = max(self.phases[i], key=lambda x: self.w[x])
            self._end_green(
                t, "early_termination",
                f"Early termination after {_n(el)} s of green (min_green {_n(cfg['min_green'])} s served): "
                f"starvation guard - {d.capitalize()} has waited {_n(self.w[d])} s "
                f"(>= max_wait {_n(cfg['max_wait'])} s) with {_n(self.q[d])} veh queued.",
            )
            return

        # (c) Planned green complete: extend, hold, or end.
        if el >= self.planned:
            best = max(others, key=lambda i: (pp[i], -i)) if others else None
            if cur_demand > 0 and el < cfg["max_green"] and (best is None or pp[cur] >= pp[best]):
                self._extend(t, prios, pp, best)
            elif best is None:
                self._hold(t, prios, cur_demand)
            elif el >= cfg["max_green"]:
                self._end_green(t, "max_out", self._why_max_out(others))
            elif cur_demand <= 0:
                self._end_green(
                    t, "end_green",
                    f"{self._label(cur)} planned green of {_n(self.planned)} s is complete and its queue is empty "
                    f"while {self._waiting_list(others)} waiting.",
                )
            else:
                self._end_green(
                    t, "end_green",
                    f"{self._label(cur)} planned green of {_n(self.planned)} s is complete and not extended: "
                    f"{self._label(best)} now has the higher priority ({_n(pp[best])} > {_n(pp[cur])}).",
                )
            return

        # (d) A new observation after min_green may end the green early.
        if new_record and el >= cfg["min_green"] and others:
            clock = (self.t0 + timedelta(seconds=t)).strftime("%H:%M:%S")
            if cur_demand <= 0:
                self._end_green(
                    t, "gap_out",
                    f"Gap-out after {_n(el)} s of green (min_green {_n(cfg['min_green'])} s served): the record at "
                    f"{clock} shows no vehicles on {self._label(cur)} while {self._waiting_list(others)} waiting.",
                )
                return
            best = max(others, key=lambda i: (pp[i], -i))
            threshold = cfg["preempt_ratio"] * pp[cur]
            if pp[best] > threshold:
                self._end_green(
                    t, "early_termination",
                    f"Early termination after {_n(el)} s of green (min_green {_n(cfg['min_green'])} s served): "
                    f"the record at {clock} raises {self._label(best)} to priority {_n(pp[best])}, more than "
                    f"{_n(cfg['preempt_ratio'])} x {self._label(cur)} {_n(pp[cur])} = {_n(threshold)}.",
                )

    # ---- phase transitions ------------------------------------------------

    def _start_green(self, t: int, k: int) -> None:
        """Choose the next phase at the end of an all-red clearance (spec §7 step 3)."""
        cfg = self.cfg
        n = len(self.phases)
        prios = self._priorities()
        pp = self._phase_priorities(prios)
        first = self.last_phase is None
        next_in_order = 0 if first else (self.last_phase + 1) % n  # type: ignore[operator]
        demand = [i for i in range(n) if self._demand(i) > 0]

        if not self.adaptive:
            idx, green, dtype = next_in_order, float(cfg["fixed_green"]), "fixed_cycle"
            reason = (
                f"Fixed-time plan: {self._label(idx)} green for {_n(green)} s in the fixed order "
                f"{self._order_text()}, independent of traffic ({self._queue_text(idx)}). "
                f"Then yellow {_n(cfg['yellow'])} s and all-red {_n(cfg['all_red'])} s."
            )
        else:
            starving = [i for i in demand if self._starving(i)]
            if starving:
                idx, dtype = self._most_waiting(starving), "starvation"
                reason = self._why_starvation(idx, pp)
            elif demand:
                # The phase that just ended is skipped unless it is the only one with demand.
                pool = [i for i in demand if i != self.last_phase] or demand
                idx = max(pool, key=lambda i: (pp[i], -i))
                dtype = "initial" if first else "switch"
                reason = self._why_selected(idx, prios, pp, demand)
            else:
                idx, dtype = next_in_order, "initial" if first else "switch"
                reason = (
                    f"No vehicles queued on any approach: {self._label(idx)} gets a green in round-robin order "
                    f"({self._order_text()})."
                )
            green, formula = self._needed_green(idx)
            reason = f"{reason} {formula}"

        # avg_wait accounting: wait of each served approach weighted by its queue right now.
        for d in self.phases[idx]:
            self.wait_weighted += self.w[d] * self.q[d]
            self.wait_weight += self.q[d]
        self.phase, self.state, self.elapsed = idx, GREEN, 0
        self.planned, self.hold, self.green_start_tick = green, False, k
        # A new green starts with an empty per-green ledger: served_this_green and the
        # zero-event bookkeeping only ever describe the green that is running now.
        self.served_this_green = dict.fromkeys(DIRECTIONS, 0.0)
        self._green_positive = set()
        self._green_cleared = set()
        self._cycle_served.add(idx)
        if len(self._cycle_served) == n:
            self.cycles += 1
            self._cycle_served.clear()
        self._decide(t, dtype, green, reason, prios)

    def _extend(self, t: int, prios: dict[str, float], pp: dict[int, float], best: int | None) -> None:
        cfg, cur, el = self.cfg, self.phase, self.elapsed
        assert cur is not None
        green, formula = self._needed_green(cur)
        new_plan = min(float(cfg["max_green"]), el + green)
        rival = (
            f"next: {self._label(best)} {_n(pp[best])}" if best is not None else "no other approach is waiting"
        )
        capped = f", capped at max_green {_n(cfg['max_green'])} s" if el + green > cfg["max_green"] else ""
        reason = (
            f"{self._label(cur)} extended to {_n(new_plan)} s of green (+{_n(new_plan - self.planned)} s): "
            f"it still has the highest priority {_n(pp[cur])} ({rival}) with {_n(self._max_queue(cur))} veh queued. "
            f"Needed from now: {formula[len('Green '):].rstrip('.')}{capped}."
        )
        self.planned = new_plan
        self._decide(t, "extend", new_plan, reason, prios)

    def _hold(self, t: int, prios: dict[str, float], cur_demand: float) -> None:
        cfg, cur = self.cfg, self.phase
        assert cur is not None
        self.planned = self.elapsed + float(cfg["min_green"])
        self.hold = True
        if cur_demand <= 0:
            why = "no approach has queued vehicles, so switching would only add lost time"
        else:
            why = (
                f"{_n(self._max_queue(cur))} veh still queued and no other approach has demand, so the extra green "
                f"delays nobody (holding is the only case allowed past max_green {_n(cfg['max_green'])} s)"
            )
        reason = (
            f"{self._label(cur)} held in green for {_n(cfg['min_green'])} s more "
            f"(planned now {_n(self.planned)} s): {why}."
        )
        self._decide(t, "hold", self.planned, reason, prios)

    def _end_green(self, t: int, dtype: str | None, reason: str) -> None:
        """GREEN -> YELLOW. Adaptive terminations are logged as decisions with their reason."""
        if self.hold:
            self.hold_green_starts.add(self.green_start_tick)
        served_green = float(self.elapsed)
        self.state, self.elapsed = YELLOW, 0
        self.last_phase = self.phase
        self.num_switches += 1
        if dtype is not None:
            cfg = self.cfg
            reason = f"{reason} Yellow {_n(cfg['yellow'])} s, then all-red {_n(cfg['all_red'])} s."
            self._decide(t, dtype, served_green, reason, self._priorities())

    def _decide(self, t: int, dtype: str, green: float, reason: str, prios: dict[str, float]) -> None:
        assert self.phase is not None
        signals = self._signals()
        self.decisions.append({
            "seq": len(self.decisions) + 1,
            "timestamp": _iso(self.t0 + timedelta(seconds=t)),
            "sim_offset": float(t),
            "decision_type": dtype,
            "selected_direction": self._name(self.phase),
            "green_duration": float(green),
            "signals": signals,
            "priorities": dict(prios),
            "counts": {d: round(self.q[d], 2) for d in DIRECTIONS},
            "waiting": {d: round(self.w[d], 2) for d in DIRECTIONS},
            "densities": dict(self.dens),
            "record_index": self.rec_idx,
            # Per-green ledger and the residual queue this decision leaves behind.
            "served_this_green": {d: round(self.served_this_green[d], 2) for d in DIRECTIONS},
            "queue_after": self._queue_after_tick(signals),
            "reason": reason,
        })

    def _queue_after_tick(self, signals: Mapping[str, str]) -> dict[str, float]:
        """Residual queue per approach once this second's discharge has run (next second's start)."""
        capacity = self.cfg["saturation_flow"] * self.cfg["lanes"] * self.step
        residual: dict[str, float] = {}
        for d in DIRECTIONS:
            queue = self.q[d]
            if signals[d] == GREEN and queue > 0:
                queue -= min(queue, capacity)
            residual[d] = round(max(0.0, queue), 2)
        return residual

    # ---- per-tick mechanics -----------------------------------------------

    def _signals(self) -> dict[str, str]:
        signals = dict.fromkeys(DIRECTIONS, RED)
        if self.state in (GREEN, YELLOW) and self.phase is not None:
            for d in self.phases[self.phase]:
                signals[d] = self.state
        return signals

    def _discharge(self, signals: Mapping[str, str]) -> dict[str, float]:
        """Step 4: green approaches release saturation_flow x lanes vehicles per second.

        Returns the vehicles released in this second; they are the only way a queue
        can shrink before the next observation, and they feed `departures`,
        `served` (unchanged semantics), `served_this_green` and the zero events.
        """
        capacity = self.cfg["saturation_flow"] * self.cfg["lanes"] * self.step
        released: dict[str, float] = dict.fromkeys(DIRECTIONS, 0.0)
        for d in DIRECTIONS:
            if signals[d] != GREEN:
                continue
            if self.q[d] > 0:  # vehicles were waiting at the start of this green second
                self._green_positive.add(d)
                amount = min(self.q[d], capacity)
                self.q[d] -= amount
                self.served[d] += amount
                self.departures[d] += amount
                self.served_this_green[d] += amount
                released[d] = amount
                if self.q[d] < 1e-9:
                    self.q[d] = 0.0
            self._note_queue_level(d)
        return released

    def _note_queue_level(self, d: str) -> None:
        """Count a green phase that cleared its queue (see the module docstring)."""
        if self.q[d] > 0 or d not in self._green_positive or d in self._green_cleared:
            return
        self._green_cleared.add(d)
        self.queue_zero_events += 1
        self.zero_events_per_direction[d] += 1

    def _update_waiting(self, signals: Mapping[str, str]) -> None:
        """Step 5: waiting grows on non-green approaches with vehicles, resets on green or empty queue."""
        for d in DIRECTIONS:
            if signals[d] == GREEN:
                self.ever_green.add(d)
            if signals[d] == GREEN or self.q[d] <= 0:
                self.w[d] = 0.0
            else:
                self.w[d] += self.step
                self.max_wait[d] = max(self.max_wait[d], self.w[d])

    def _sample(self, t: int, signals: dict[str, str], queues: dict[str, float],
                waits: dict[str, float], prios: dict[str, float],
                arrivals: Mapping[str, float], departures: Mapping[str, float]) -> dict[str, Any]:
        cfg = self.cfg
        if self.state == GREEN:
            remaining = self.planned - self.elapsed
        elif self.state == YELLOW:
            remaining = cfg["yellow"] - self.elapsed
        else:
            remaining = cfg["all_red"] - self.elapsed
        return {
            "t": t,
            "timestamp": _iso(self.t0 + timedelta(seconds=t)),
            "signals": signals,
            "queues": {d: round(queues[d], 2) for d in DIRECTIONS},
            "waiting": {d: round(waits[d], 2) for d in DIRECTIONS},
            # Queue accounting for this second: demand seen by its observation, the
            # discharge it performed (`queues` above is sampled before that discharge,
            # exactly as before), and the cumulative released totals.
            "arrivals": {d: round(arrivals[d], 2) for d in DIRECTIONS},
            "departures": {d: round(departures[d], 2) for d in DIRECTIONS},
            "served_totals": {d: round(self.served[d], 2) for d in DIRECTIONS},
            "priorities": prios,
            "phase": self._name(self.phase) if self.state != ALL_RED and self.phase is not None else None,
            "phase_state": self.state,
            "remaining": max(0.0, float(remaining)),
            "record_index": self.rec_idx,
        }

    # ---- scoring helpers --------------------------------------------------

    def _priorities(self) -> dict[str, float]:
        """P[d] rounded to 2 decimals; the rounded values are exactly what gets compared and logged."""
        cfg = self.cfg
        return {
            d: round(
                cfg["w_count"] * self.q[d]
                + cfg["w_density"] * LEVEL_SCORE[self.dens[d]]
                + cfg["w_occupancy"] * self.occ[d]
                + cfg["w_wait"] * self.w[d],
                2,
            )
            for d in DIRECTIONS
        }

    def _phase_priorities(self, prios: Mapping[str, float]) -> dict[int, float]:
        return {i: round(sum(prios[d] for d in phase), 2) for i, phase in enumerate(self.phases)}

    def _demand(self, i: int) -> float:
        return sum(self.q[d] for d in self.phases[i])

    def _max_queue(self, i: int) -> float:
        return max(self.q[d] for d in self.phases[i])

    def _starving(self, i: int) -> bool:
        return any(self.w[d] >= self.cfg["max_wait"] and self.q[d] > 0 for d in self.phases[i])

    def _most_waiting(self, candidates: Sequence[int]) -> int:
        return max(candidates, key=lambda i: (max(self.w[d] for d in self.phases[i]), -i))

    def _needed_green(self, i: int) -> tuple[float, str]:
        """needed_green = clamp(min_green + seconds_per_vehicle * max queue / lanes), with its explanation."""
        cfg = self.cfg
        lead = max(self.phases[i], key=lambda d: self.q[d])
        queue = self.q[lead]
        raw = cfg["min_green"] + cfg["seconds_per_vehicle"] * queue / cfg["lanes"]
        whole = math.ceil(raw / self.step - 1e-9) * self.step  # greens last whole ticks
        green = float(min(cfg["max_green"], max(cfg["min_green"], whole)))
        which = f" (largest queue: {lead.capitalize()})" if len(self.phases[i]) > 1 else ""
        text = (
            f"Green {_n(green)} s = {_n(cfg['min_green'])} + {_n(cfg['seconds_per_vehicle'])} s/veh x "
            f"{_n(queue)} veh{which} / {cfg['lanes']} lanes = {_n(raw)} s"
        )
        if raw > cfg["max_green"]:
            text += f", clamped to [{_n(cfg['min_green'])}, {_n(cfg['max_green'])}]"
        elif whole != raw:
            text += f", rounded up to {_n(green)} s"
        return green, text + "."

    # ---- reason builders --------------------------------------------------

    def _name(self, i: int) -> str:
        return "_".join(self.phases[i])

    def _label(self, i: int) -> str:
        return "-".join(d.capitalize() for d in self.phases[i])

    def _order_text(self) -> str:
        return " -> ".join(self._label(i) for i in range(len(self.phases)))

    def _queue_text(self, i: int) -> str:
        parts = [f"{d.capitalize()} {_n(self.q[d])}" for d in self.phases[i]]
        return f"queue {', '.join(parts)} veh"

    def _formula(self, d: str, prios: Mapping[str, float]) -> str:
        cfg = self.cfg
        return (
            f"{d.capitalize()} {_n(prios[d])} = {_n(cfg['w_count'])} x {_n(self.q[d])} veh"
            f" + {_n(cfg['w_density'])} x {LEVEL_SCORE[self.dens[d]]} ({self.dens[d]} density)"
            f" + {_n(cfg['w_occupancy'])} x {self.occ[d]:.2f} occupancy"
            f" + {_n(cfg['w_wait'])} x {_n(self.w[d])} s waited"
        )

    def _waiting_list(self, phases: Sequence[int]) -> str:
        parts = []
        for i in phases:
            d = max(self.phases[i], key=lambda x: self.q[x])
            parts.append(f"{self._label(i)} ({_n(self._demand(i))} veh, waited {_n(self.w[d])} s)")
        return ", ".join(parts) + (" is" if len(parts) == 1 else " are")

    def _why_max_out(self, others: Sequence[int]) -> str:
        assert self.phase is not None
        return (
            f"{self._label(self.phase)} green ends after {_n(self.elapsed)} s: max_green "
            f"{_n(self.cfg['max_green'])} s reached while {self._waiting_list(others)} waiting."
        )

    def _why_selected(self, idx: int, prios: Mapping[str, float], pp: Mapping[int, float],
                      demand: Sequence[int]) -> str:
        phase = self.phases[idx]
        text = f"{self._label(idx)} selected: highest priority {_n(pp[idx])}"
        if len(phase) > 1:
            text += " (" + " + ".join(f"{d.capitalize()} {_n(prios[d])}" for d in phase) + ")"
        lead = max(phase, key=lambda d: prios[d])
        text += f". {self._formula(lead, prios)}."
        others = [
            f"{self._label(i)} {_n(pp[i])}" + ("" if i in demand else " (empty)")
            for i in range(len(self.phases)) if i != idx
        ]
        text += f" Others: {', '.join(others)}."
        last = self.last_phase
        if last is not None and last != idx and last in demand and pp[last] >= pp[idx]:
            text += (
                f" {self._label(last)} just had the green and is skipped this round because other approaches "
                f"are waiting."
            )
        return text

    def _why_starvation(self, idx: int, pp: Mapping[int, float]) -> str:
        d = max(self.phases[idx], key=lambda x: self.w[x])
        best = max(range(len(self.phases)), key=lambda i: (pp[i], -i))
        text = (
            f"Starvation guard: {d.capitalize()} has waited {_n(self.w[d])} s (>= max_wait "
            f"{_n(self.cfg['max_wait'])} s) with {_n(self.q[d])} veh queued, so {self._label(idx)} is served next"
        )
        if best != idx:
            text += f" even though {self._label(best)} has a higher priority ({_n(pp[best])} vs {_n(pp[idx])})"
        return text + "."

    # ---- results ----------------------------------------------------------

    def _result(self) -> dict[str, Any]:
        history, safety, green_stats = self._analyse_trace()
        total_time = float(self.n_ticks * self.step)
        self.final_queue = dict(self.q)
        per_direction = {}
        for d in DIRECTIONS:
            green_time, green_count = green_stats[d]
            per_direction[d] = {
                "green_time_s": green_time,
                "green_share": round(green_time / total_time, 4),
                "green_count": green_count,
                "avg_green_s": round(green_time / green_count, 1) if green_count else 0.0,
                "max_wait_s": self.max_wait[d],
                "served": round(self.served[d], 1),
            }
        conservation = self._conservation()
        corrections_per_direction = {
            d: {**stats, "delta_sum": round(stats["delta_sum"], 2)}
            for d, stats in self.corrections_per_direction.items()
        }
        max_wait = max(self.max_wait.values())
        metrics = {
            "avg_wait_s": round(self.wait_weighted / self.wait_weight, 2) if self.wait_weight else 0.0,
            "max_wait_s": max_wait,
            "total_delay_veh_s": round(self.total_delay, 1),
            "vehicles_served": round(sum(self.served.values()), 1),
            "num_decisions": len(self.decisions),
            "num_switches": self.num_switches,
            "cycles": self.cycles,
            "sim_duration_s": total_time,
            "num_records": len(self.recs),
            "record_interval_s": self.record_interval,
            # Queue accounting: every number below is summed from the simulation above.
            "arrivals_total": round(sum(self.arrivals.values()), 2),
            "departures_total": round(sum(self.departures.values()), 2),
            "initial_queue": {d: round(self.initial_queue[d], 2) for d in DIRECTIONS},
            "final_queue": {d: round(self.final_queue[d], 2) for d in DIRECTIONS},
            "queue_zero_events": self.queue_zero_events,
            "queue_zero_events_per_direction": dict(self.zero_events_per_direction),
            "corrections_total": self.corrections_total,
            "corrections_per_direction": corrections_per_direction,
            "correction_threshold": CORRECTION_THRESHOLD,
            "conservation": conservation,
            "balanced": all(row["balanced"] for row in conservation.values()),
            "per_direction": per_direction,
            "safety": safety,
            "starvation": {
                "max_wait_s": max_wait,
                "threshold_s": self.cfg["max_wait"],
                "unserved_with_demand": [d for d in DIRECTIONS if d in self.had_demand and d not in self.ever_green],
            },
        }
        return {
            "config": dict(self.cfg),
            "start": _iso(self.t0),
            "end": _iso(self.t0 + timedelta(seconds=total_time)),
            "decisions": self.decisions,
            "history": history,
            "timeline": self.timeline,
            "metrics": metrics,
            "corrections": list(self.corrections),
            "corrections_total": self.corrections_total,
            "corrections_per_direction": corrections_per_direction,
            "decision_hash": decision_hash(self.decisions),
        }

    def _conservation(self) -> dict[str, dict[str, Any]]:
        """Per-direction queue balance: initial + arrivals + corrections - departures = final."""
        rows: dict[str, dict[str, Any]] = {}
        for d in DIRECTIONS:
            initial = round(self.initial_queue[d], 2)
            arrivals = round(self.arrivals[d], 2)
            departures = round(self.departures[d], 2)
            corrections = round(self.corrections_sum[d], 2)
            final = round(self.final_queue[d], 2)
            residual = initial + arrivals - departures + corrections - final
            rows[d] = {
                "initial": initial,
                "arrivals": arrivals,
                "departures": departures,
                "corrections": corrections,
                "final": final,
                "residual": round(residual, 2),
                "balanced": abs(residual) <= CONSERVATION_TOLERANCE,
            }
        return rows

    def _analyse_trace(self) -> tuple[list[dict[str, Any]], dict[str, Any], dict[str, tuple[float, int]]]:
        """Build signal-state intervals and verify the safety rules from the emitted signals alone."""
        cfg, step, n = self.cfg, self.step, self.n_ticks
        signals = [row[0] for row in self.trace]

        # Constant-state intervals per direction.
        intervals: list[tuple[int, int, int, str]] = []  # (start, end, direction index, state)
        for j in range(len(DIRECTIONS)):
            start = 0
            for k in range(1, n + 1):
                if k == n or signals[k][j] != signals[start][j]:
                    intervals.append((start, k, j, signals[start][j]))
                    start = k
        intervals.sort()
        history = [
            {
                "direction": DIRECTIONS[j],
                "signal_state": state,
                "start": _iso(self.t0 + timedelta(seconds=s * step)),
                "end": _iso(self.t0 + timedelta(seconds=e * step)),
                "duration": float((e - s) * step),
                "decision_seq": self.trace[s][1] or None,
            }
            for s, e, j, state in intervals
        ]

        # 1) Conflicting greens: the set of green directions must fit inside one phase.
        allowed = [set(p) for p in self.phases]
        conflicting = sum(
            1 for sig in signals
            if (greens := {DIRECTIONS[j] for j, s in enumerate(sig) if s == GREEN})
            and not any(greens <= a for a in allowed)
        )

        # 2) Every green must be followed by a full yellow (unless the run ends first).
        by_direction: dict[int, list[tuple[int, int, str]]] = {j: [] for j in range(len(DIRECTIONS))}
        for s, e, j, state in intervals:
            by_direction[j].append((s, e, state))
        missing_yellow = 0
        green_stats: dict[str, tuple[float, int]] = {}
        for j, seq in by_direction.items():
            green_time, green_count = 0.0, 0
            for pos, (s, e, state) in enumerate(seq):
                if state != GREEN:
                    continue
                green_time += (e - s) * step
                green_count += 1
                if e == n:
                    continue
                nxt = seq[pos + 1]
                yellow_ok = nxt[2] == YELLOW and ((nxt[1] - nxt[0]) * step >= cfg["yellow"] or nxt[1] == n)
                missing_yellow += 0 if yellow_ok else 1
            green_stats[DIRECTIONS[j]] = (green_time, green_count)

        # 3) Every green start must be preceded by at least all_red seconds of all-red.
        missing_all_red = 0
        for k in range(n):
            starts = any(signals[k][j] == GREEN and (k == 0 or signals[k - 1][j] != GREEN)
                         for j in range(len(DIRECTIONS)))
            if not starts:
                continue
            run, m = 0, k - 1
            while m >= 0 and all(s == RED for s in signals[m]):
                run, m = run + 1, m - 1
            missing_all_red += 0 if run * step >= cfg["all_red"] else 1

        # 4) Green lengths: adaptive within [min_green, max_green] (holds may exceed max_green);
        #    fixed exactly fixed_green. A green cut off by the end of the run is not judged.
        lo, hi = (
            (cfg["min_green"], cfg["max_green"]) if self.adaptive else (cfg["fixed_green"], cfg["fixed_green"])
        )
        phase_greens = {(s, e) for s, e, _, state in intervals if state == GREEN}
        min_viol = sum(1 for s, e in phase_greens if e < n and (e - s) * step < lo - 1e-9)
        max_viol = sum(
            1 for s, e in phase_greens
            if e < n and (e - s) * step > hi + 1e-9 and s not in self.hold_green_starts
        )
        safety = {
            "conflicting_green_ticks": conflicting,
            "missing_yellow": missing_yellow,
            "missing_all_red": missing_all_red,
            "min_green_violations": min_viol,
            "max_green_violations": max_viol,
        }
        safety["passed"] = not any(safety.values())
        return history, safety, green_stats
