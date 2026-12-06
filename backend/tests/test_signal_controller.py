"""Signal controller: determinism, configuration validation, safety invariants (spec §7).

The safety checks never trust the controller's own `metrics["safety"]` counters:
they are recomputed independently from the returned `decisions`, `history` and
`timeline`, which is exactly the trace a reviewer or the React frontend sees.
"""
from __future__ import annotations

import copy
import hashlib
import json
from datetime import datetime, timedelta
from typing import Any, NamedTuple

import pytest

from backend.app.services.levels import DIRECTIONS, level_from_count
from backend.app.services.scenario_generator import generate_scenario
from backend.app.services.signal_controller import (
    DEFAULT_CONFIG,
    PHASE_PLANS,
    decision_hash,
    resolve_config,
    run_controller,
)

TOL = 1e-6
# Phase plans as written in spec §7: an exclusive green per direction / per axis.
EXPECTED_PHASES: dict[str, tuple[tuple[str, ...], ...]] = {
    "four_phase": (("north",), ("east",), ("south",), ("west",)),
    "two_phase": (("north", "south"), ("east", "west")),
}
GREEN_START_TYPES = {"initial", "switch", "starvation", "fixed_cycle"}
GREEN_END_TYPES = {"end_green", "gap_out", "early_termination", "max_out"}


# ---------------------------------------------------------------------------
# fixtures
# ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def rush_hour_records() -> list[dict[str, Any]]:
    """Five minutes of rush-hour traffic: 60 records, 5 s apart, all four approaches."""
    return [
        {
            "timestamp": record.timestamp,
            "counts": dict(record.counts),
            "densities": dict(record.densities),
            "occupancy": dict(record.occupancy),
        }
        for record in generate_scenario("rush_hour", duration_seconds=300, interval_seconds=5)
    ]


# ---------------------------------------------------------------------------
# helpers: read the emitted trace
# ---------------------------------------------------------------------------


class Interval(NamedTuple):
    start: datetime
    end: datetime
    state: str
    duration: float


def _ts(value: str) -> datetime:
    return datetime.fromisoformat(value)


def _intervals_by_direction(result: dict[str, Any]) -> dict[str, list[Interval]]:
    """Per-direction signal intervals from the returned history, oldest first."""
    out: dict[str, list[Interval]] = {d: [] for d in DIRECTIONS}
    for row in result["history"]:
        out[row["direction"]].append(
            Interval(_ts(row["start"]), _ts(row["end"]), row["signal_state"], float(row["duration"]))
        )
    for rows in out.values():
        rows.sort(key=lambda row: row.start)
    return out


def _start_decisions(result: dict[str, Any]) -> list[dict[str, Any]]:
    return [d for d in result["decisions"] if d["decision_type"] in GREEN_START_TYPES]


def assert_no_conflicting_greens(result: dict[str, Any], phase_plan: str) -> None:
    """At no instant may two greens that are not part of the same phase be lit."""
    allowed = [set(phase) for phase in EXPECTED_PHASES[phase_plan]]
    events = []
    for row in result["history"]:
        if row["signal_state"] != "green":
            continue
        # (time, order, direction, switching on): intervals that touch neither overlap.
        events.append((_ts(row["start"]), 1, row["direction"], True))
        events.append((_ts(row["end"]), 0, row["direction"], False))
    events.sort()

    green: set[str] = set()
    for when, _order, direction, switching_on in events:
        if switching_on:
            green.add(direction)
        else:
            green.discard(direction)
        if not green:
            continue
        assert any(green <= phase for phase in allowed), (
            f"conflicting greens {sorted(green)} at {when.isoformat()} "
            f"(phase plan {phase_plan} allows {[sorted(p) for p in allowed]})"
        )


def assert_trace_is_contiguous(result: dict[str, Any]) -> None:
    """Every direction has exactly one signal state at any moment, from start to end."""
    for direction, rows in _intervals_by_direction(result).items():
        assert rows, f"{direction} has no signal history at all"
        assert rows[0].start == _ts(result["start"]), f"{direction} history starts at {rows[0].start}"
        assert rows[-1].end == _ts(result["end"]), f"{direction} history ends at {rows[-1].end}"
        for previous, current in zip(rows, rows[1:]):
            assert previous.end == current.start, (
                f"{direction} history has a gap/overlap between {previous} and {current}"
            )
        assert all(row.duration > 0 for row in rows), f"{direction} has an empty interval"


def assert_every_green_passes_through_yellow_and_all_red(result: dict[str, Any], config: dict[str, Any]) -> None:
    """A green may only be left through yellow, and the yellow only through all-red."""
    for direction, rows in _intervals_by_direction(result).items():
        for index, row in enumerate(rows):
            if row.state != "green" or index + 1 == len(rows):
                continue  # the simulation ended while this green was still running
            following = rows[index + 1]
            assert following.state == "yellow", (
                f"{direction} green at {row.start.isoformat()} went straight to {following.state}"
            )
            if index + 2 < len(rows):  # the yellow interval is complete
                assert following.duration >= config["yellow"] - TOL, (
                    f"{direction} yellow at {following.start.isoformat()} lasted {following.duration}s "
                    f"(< {config['yellow']}s)"
                )
            if index + 2 == len(rows):
                continue  # the simulation ended during the yellow
            after = rows[index + 2]
            assert after.state == "red", (
                f"{direction} yellow at {following.start.isoformat()} went to {after.state} instead of red"
            )
            if index + 3 < len(rows):  # the red interval is complete
                assert after.duration >= config["all_red"] - TOL, (
                    f"{direction} all-red clearance at {after.start.isoformat()} lasted {after.duration}s "
                    f"(< {config['all_red']}s)"
                )


def assert_green_durations_within_bounds(
    result: dict[str, Any],
    config: dict[str, Any],
    *,
    low: float,
    high: float,
) -> None:
    """Completed greens last between `low` and `high`; only a 'hold' may run longer."""
    for direction, rows in _intervals_by_direction(result).items():
        for index, row in enumerate(rows):
            if row.state != "green" or index + 1 == len(rows):
                continue  # cut off by the end of the simulation: not a full green
            assert row.duration >= low - TOL, (
                f"{direction} green at {row.start.isoformat()} lasted {row.duration}s (< {low}s)"
            )
            if row.duration <= high + TOL:
                continue
            # The only sanctioned way past max_green: a hold, taken while no other
            # approach had demand, i.e. the extra green delayed nobody.
            holds = [
                decision
                for decision in result["decisions"]
                if decision["decision_type"] == "hold"
                and decision["selected_direction"] == direction
                and row.start <= _ts(decision["timestamp"]) < row.end
                and all(
                    float(decision["counts"].get(other) or 0) <= 0
                    for other in DIRECTIONS
                    if other != direction
                )
            ]
            assert holds, (
                f"{direction} green at {row.start.isoformat()} lasted {row.duration}s (> {high}s) "
                "without a justified hold"
            )


def assert_max_green_respected_while_others_wait(result: dict[str, Any], config: dict[str, Any]) -> None:
    """Replay the per-second timeline: beyond max_green another approach must be empty."""
    steps = int(round(result["metrics"]["sim_duration_s"] / config["step"]))
    assert len(result["timeline"]) == steps, "the timeline must sample every tick for this check"
    limit = float(config["max_green"])
    run_start: dict[str, int] = {}
    previous_green: set[str] = set()

    for sample in result["timeline"]:
        greens = {d for d in DIRECTIONS if sample["signals"][d] == "green"}
        for direction in greens - previous_green:
            run_start[direction] = sample["t"]
        for direction in previous_green - greens:
            run_start.pop(direction, None)
        previous_green = greens
        for direction in greens:
            elapsed = sample["t"] - run_start[direction]
            if elapsed <= limit + TOL:
                continue
            waiting = [
                other
                for other in DIRECTIONS
                if other not in greens and float(sample["queues"].get(other) or 0) > 0
            ]
            assert not waiting, (
                f"{direction} stayed green for {elapsed}s (> max_green {limit}s) at t={sample['t']}s "
                f"while {waiting} had vehicles waiting (queues {sample['queues']})"
            )


def assert_extensions_stay_within_max_green(result: dict[str, Any], config: dict[str, Any]) -> None:
    """`extend` plans `min(max_green, elapsed + needed_green)`, never more (spec §7 step 2)."""
    for decision in result["decisions"]:
        if decision["decision_type"] != "extend":
            continue
        assert config["min_green"] - TOL <= decision["green_duration"] <= config["max_green"] + TOL, (
            f"extend at {decision['timestamp']} planned {decision['green_duration']}s, outside "
            f"[{config['min_green']}, {config['max_green']}]"
        )


def assert_every_approach_with_demand_is_served(
    result: dict[str, Any], records: list[dict[str, Any]]
) -> None:
    demand = {d for d in DIRECTIONS if any(record["counts"][d] > 0 for record in records)}
    assert demand == set(DIRECTIONS), "the fixture must exercise all four approaches"
    served = {
        direction
        for direction, rows in _intervals_by_direction(result).items()
        if any(row.state == "green" for row in rows)
    }
    assert demand <= served, f"approaches with demand never got a green: {sorted(demand - served)}"
    assert result["metrics"]["starvation"]["unserved_with_demand"] == []
    assert result["metrics"]["vehicles_served"] > 0
    for direction in DIRECTIONS:
        assert result["metrics"]["per_direction"][direction]["green_count"] >= 1


def assert_safety_metrics_clean(result: dict[str, Any]) -> None:
    safety = result["metrics"]["safety"]
    assert safety["conflicting_green_ticks"] == 0, safety
    assert safety["missing_yellow"] == 0, safety
    assert safety["missing_all_red"] == 0, safety
    assert safety["min_green_violations"] == 0, safety
    assert safety["max_green_violations"] == 0, safety
    assert safety["passed"] is True, safety


# ---------------------------------------------------------------------------
# determinism
# ---------------------------------------------------------------------------


def test_phase_plans_match_the_spec() -> None:
    assert PHASE_PLANS == EXPECTED_PHASES


def test_same_records_and_config_give_the_identical_result(rush_hour_records: list[dict[str, Any]]) -> None:
    config = resolve_config({"phase_plan": "four_phase", "min_green": 12, "max_green": 45})

    first = run_controller(copy.deepcopy(rush_hour_records), config)
    second = run_controller(copy.deepcopy(rush_hour_records), config)

    assert first["decision_hash"] == second["decision_hash"]
    assert first["decisions"] == second["decisions"]
    assert first["history"] == second["history"]
    assert first["timeline"] == second["timeline"]
    assert first["metrics"] == second["metrics"]
    assert (first["start"], first["end"], first["config"]) == (
        second["start"],
        second["end"],
        second["config"],
    )


def test_run_controller_does_not_touch_the_input_records(rush_hour_records: list[dict[str, Any]]) -> None:
    records = copy.deepcopy(rush_hour_records)
    snapshot = copy.deepcopy(records)
    run_controller(records, {"phase_plan": "two_phase"})
    assert records == snapshot


def test_decision_hash_is_the_sha256_of_the_canonical_decisions(
    rush_hour_records: list[dict[str, Any]],
) -> None:
    result = run_controller(rush_hour_records)
    canonical = json.dumps(result["decisions"], sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    assert len(result["decision_hash"]) == 64
    assert result["decision_hash"] == hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    assert result["decision_hash"] == decision_hash(result["decisions"])


def test_run_controller_requires_at_least_one_record() -> None:
    with pytest.raises(ValueError, match="At least one traffic record"):
        run_controller([])


# ---------------------------------------------------------------------------
# config validation
# ---------------------------------------------------------------------------


def test_resolve_config_defaults_and_merge() -> None:
    assert resolve_config() == DEFAULT_CONFIG
    assert resolve_config(None) == DEFAULT_CONFIG
    # None means "keep the default", so the frontend can post partial forms.
    assert resolve_config({"min_green": None}) == DEFAULT_CONFIG

    merged = resolve_config({"min_green": "15", "phase_plan": "two_phase", "lanes": "3.0", "step": 2.0})
    assert merged["min_green"] == 15
    assert merged["phase_plan"] == "two_phase"
    assert merged["lanes"] == 3
    assert merged["step"] == 2
    assert set(merged) == set(DEFAULT_CONFIG)
    # The module-level defaults stay pristine for the next caller.
    assert DEFAULT_CONFIG["min_green"] == 10 and DEFAULT_CONFIG["phase_plan"] == "four_phase"


@pytest.mark.parametrize(
    "overrides",
    [
        {"nonsense": 1},
        {"min_green_extra": 10},
        {"green": 30},
        {"w_occupancyy": 1.0},
        {"": 1},
    ],
)
def test_resolve_config_rejects_unknown_keys(overrides: dict[str, Any]) -> None:
    with pytest.raises(ValueError, match="Unknown signal-control parameter"):
        resolve_config(overrides)


@pytest.mark.parametrize(
    "overrides",
    [
        {"min_green": 0},
        {"min_green": 301},
        {"max_green": 0},
        {"max_green": 601},
        {"yellow": 0},
        {"yellow": 11},
        {"all_red": 0},
        {"all_red": 11},
        {"lanes": 0},
        {"lanes": 9},
        {"lanes": 2.5},
        {"step": 0},
        {"step": 6},
        {"step": 1.5},
        {"saturation_flow": 0.0},
        {"saturation_flow": 5.5},
        {"seconds_per_vehicle": -1},
        {"w_count": -1},
        {"w_wait": 101},
        {"max_wait": 9},
        {"preempt_ratio": 0.9},
        {"fixed_green": 0},
    ],
)
def test_resolve_config_rejects_out_of_range_values(overrides: dict[str, Any]) -> None:
    with pytest.raises(ValueError, match="must be"):
        resolve_config(overrides)


@pytest.mark.parametrize(
    "overrides",
    [
        {"mode": "adaptive2"},
        {"phase_plan": "three_phase"},
        {"phase_plan": ""},
    ],
)
def test_resolve_config_rejects_unknown_choices(overrides: dict[str, Any]) -> None:
    with pytest.raises(ValueError, match="must be one of"):
        resolve_config(overrides)


@pytest.mark.parametrize(
    "overrides",
    [
        {"lanes": "many"},
        {"min_green": "abc"},
        {"min_green": float("nan")},
        {"max_green": float("inf")},
    ],
)
def test_resolve_config_rejects_non_numeric_values(overrides: dict[str, Any]) -> None:
    with pytest.raises(ValueError):
        resolve_config(overrides)


@pytest.mark.parametrize(
    "overrides",
    [
        {"min_green": 60, "max_green": 30},
        {"min_green": 300, "max_green": 60},
    ],
)
def test_resolve_config_rejects_max_green_below_min_green(overrides: dict[str, Any]) -> None:
    with pytest.raises(ValueError, match="max_green"):
        resolve_config(overrides)


# ---------------------------------------------------------------------------
# safety invariants recomputed from the returned trace
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("phase_plan", ["four_phase", "two_phase"])
@pytest.mark.parametrize("mode", ["adaptive", "fixed"])
def test_safety_invariants_hold_for_a_five_minute_rush_hour(
    rush_hour_records: list[dict[str, Any]], phase_plan: str, mode: str
) -> None:
    config = resolve_config({"phase_plan": phase_plan, "mode": mode})
    result = run_controller(rush_hour_records, config)

    assert result["decisions"], "the controller scheduled no phase at all"
    assert result["metrics"]["num_records"] == len(rush_hour_records)
    assert result["metrics"]["sim_duration_s"] >= 300

    assert_trace_is_contiguous(result)
    assert_no_conflicting_greens(result, phase_plan)
    assert_every_green_passes_through_yellow_and_all_red(result, config)
    low, high = (
        (config["min_green"], config["max_green"])
        if mode == "adaptive"
        else (config["fixed_green"], config["fixed_green"])
    )
    assert_green_durations_within_bounds(result, config, low=low, high=high)
    assert_max_green_respected_while_others_wait(result, config)
    assert_extensions_stay_within_max_green(result, config)
    assert_every_approach_with_demand_is_served(result, rush_hour_records)
    assert_safety_metrics_clean(result)


@pytest.mark.parametrize("phase_plan", ["four_phase", "two_phase"])
def test_green_starts_line_up_with_the_start_decisions(
    rush_hour_records: list[dict[str, Any]], phase_plan: str
) -> None:
    result = run_controller(rush_hour_records, {"phase_plan": phase_plan})
    green_starts = {row["start"] for row in result["history"] if row["signal_state"] == "green"}
    decided_starts = {decision["timestamp"] for decision in _start_decisions(result)}
    assert green_starts == decided_starts
    assert len(result["metrics"]["per_direction"]) == len(DIRECTIONS)


@pytest.mark.parametrize("phase_plan", ["four_phase", "two_phase"])
def test_two_phase_and_four_phase_name_their_selected_direction(
    rush_hour_records: list[dict[str, Any]], phase_plan: str
) -> None:
    result = run_controller(rush_hour_records, {"phase_plan": phase_plan})
    selected = {decision["selected_direction"] for decision in result["decisions"]}
    expected = {"_".join(phase) for phase in EXPECTED_PHASES[phase_plan]}
    assert selected <= expected, f"{phase_plan} selected {sorted(selected - expected)}"
    # every phase of the plan gets its turn at least once over five minutes
    assert selected == expected


def test_fixed_mode_uses_fixed_green_and_round_robin_order(rush_hour_records: list[dict[str, Any]]) -> None:
    config = resolve_config({"mode": "fixed", "phase_plan": "four_phase", "fixed_green": 25})
    result = run_controller(rush_hour_records, config)

    decisions = result["decisions"]
    assert {decision["decision_type"] for decision in decisions} == {"fixed_cycle"}
    assert all(decision["green_duration"] == 25 for decision in decisions)
    order = [decision["selected_direction"] for decision in decisions]
    cycle = ["north", "east", "south", "west"]
    assert order == [cycle[index % len(cycle)] for index in range(len(order))], order
    assert len(order) >= 8  # 300 s / (25 s green + 3 s yellow + 2 s all-red)
    # fixed greens are exactly fixed_green long (the last one may be cut by the end)
    rows = _intervals_by_direction(result)
    for direction, intervals in rows.items():
        greens = [row for row in intervals if row.state == "green"]
        assert greens[0].duration == 25, (direction, greens[0])
    assert result["metrics"]["safety"]["passed"] is True


def _constant_records(counts: dict[str, int], count: int = 13, interval: int = 5) -> list[dict[str, Any]]:
    start = datetime(2026, 12, 5, 10, 0, 0)
    return [
        {"timestamp": start + timedelta(seconds=index * interval), "counts": dict(counts)}
        for index in range(count)
    ]


def test_adaptive_extend_never_plans_past_max_green() -> None:
    """A phase that keeps the highest priority is extended, but only up to max_green."""
    records = _constant_records({"north": 40, "south": 6, "east": 5, "west": 4})
    config = resolve_config({"max_green": 60})
    result = run_controller(records, config)

    types = [decision["decision_type"] for decision in result["decisions"]]
    assert "extend" in types, types
    assert "max_out" in types, types
    assert result["decisions"][0]["selected_direction"] == "north"
    assert_extensions_stay_within_max_green(result, config)
    assert_max_green_respected_while_others_wait(result, config)
    assert_green_durations_within_bounds(
        result, config, low=config["min_green"], high=config["max_green"]
    )
    assert_no_conflicting_greens(result, "four_phase")
    assert_every_green_passes_through_yellow_and_all_red(result, config)
    assert_safety_metrics_clean(result)


def test_adaptive_metrics_agree_with_decisions_and_history(rush_hour_records: list[dict[str, Any]]) -> None:
    result = run_controller(rush_hour_records, {"phase_plan": "two_phase"})
    metrics = result["metrics"]

    assert metrics["num_decisions"] == len(result["decisions"])
    assert metrics["num_switches"] == sum(1 for d in result["decisions"] if d["decision_type"] in GREEN_END_TYPES)
    assert metrics["cycles"] >= 1

    rows = _intervals_by_direction(result)
    for direction in DIRECTIONS:
        green_time = sum(row.duration for row in rows[direction] if row.state == "green")
        assert metrics["per_direction"][direction]["green_time_s"] == pytest.approx(green_time)
        assert metrics["per_direction"][direction]["green_count"] == sum(
            1 for row in rows[direction] if row.state == "green"
        )
        assert 0.0 <= metrics["per_direction"][direction]["green_share"] <= 1.0
    assert sum(1 for d in result["decisions"] if d["decision_type"] in GREEN_START_TYPES) == len(
        {row["start"] for row in result["history"] if row["signal_state"] == "green"}
    )
    # a five-minute run of this source switches phase at least twice
    assert metrics["num_switches"] >= 2
    assert metrics["max_wait_s"] >= 0 and metrics["avg_wait_s"] >= 0


def test_density_is_derived_when_absent() -> None:
    """The controller must fall back to the count thresholds of spec §6."""
    records = [
        {"timestamp": "2026-12-05T10:00:00", "counts": {"north": 60, "south": 20, "east": 5, "west": 0}},
        {"timestamp": "2026-12-05T10:00:30", "counts": {"north": 60, "south": 20, "east": 5, "west": 0}},
    ]
    result = run_controller(records)
    first = result["decisions"][0]
    assert first["densities"] == {
        d: level_from_count(records[0]["counts"][d]) for d in DIRECTIONS
    }
    # highest count wins the first phase
    assert first["selected_direction"] == "north"
