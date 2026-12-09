"""Explicit, auditable queue accounting (spec §7).

Every number asserted here is read back from the *returned simulation* - the
per-second timeline, the decisions and `metrics["conservation"]` - and compared
with an independent reconstruction, so a faked or silently dropped value fails.

Accounting rule under test (module docstring of `services/signal_controller.py`):

    delta = observed - estimated          (estimated = queue carried into the second)
    delta > 0  -> arrivals    (new demand)
    delta < 0  -> corrections (downward revision, booked as a negative number)
    initial + arrivals + corrections - departures = final queue
"""
from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

import pytest

from backend.app.services.levels import DIRECTIONS
from backend.app.services.scenario_generator import PRESETS, generate_scenario
from backend.app.services.signal_controller import (
    CORRECTION_THRESHOLD,
    MAX_CORRECTIONS,
    run_controller,
)

GREEN_START_TYPES = {"initial", "switch", "starvation", "fixed_cycle"}
GREEN_END_TYPES = {"end_green", "gap_out", "early_termination", "max_out"}
PHASE_PLANS = ("four_phase", "two_phase")
ALL_PRESETS = sorted(PRESETS)
TOL = 1e-6
STATE_KEYS = {
    "run_id",
    "t",
    "timestamp",
    "signals",
    "queues",
    "waiting",
    "priorities",
    "phase",
    "phase_state",
    "remaining",
    "record_index",
    "seq",
}


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _records(
    preset: str, *, seed: int = 7, duration: int = 300, interval: int = 5
) -> list[dict[str, Any]]:
    """Generator preset records in the shape the controller consumes."""
    return [
        {
            "timestamp": record.timestamp,
            "counts": dict(record.counts),
            "densities": dict(record.densities),
            "occupancy": dict(record.occupancy),
        }
        for record in generate_scenario(
            preset, duration_seconds=duration, interval_seconds=interval, seed=seed
        )
    ]


def _constant_records(
    counts: dict[str, int], *, seconds: int = 60, interval: int = 5
) -> list[dict[str, Any]]:
    """`counts` repeated every `interval` seconds from 10:00:00 for `seconds` seconds."""
    start = datetime(2026, 12, 5, 10, 0, 0)
    return [
        {"timestamp": start + timedelta(seconds=index * interval), "counts": dict(counts)}
        for index in range(seconds // interval + 1)
    ]


def _capacity(result: dict[str, Any]) -> float:
    cfg = result["config"]
    return float(cfg["saturation_flow"] * cfg["lanes"] * cfg["step"])


def _rounding_slack(samples: int) -> float:
    """Two-decimal rounding of `samples` timeline values (0.005 each, plus the total's own)."""
    return 0.005 * samples + 0.005


def _timeline(result: dict[str, Any]) -> list[dict[str, Any]]:
    return result["timeline"]


# ---------------------------------------------------------------------------
# 1. red approaches: the queue only grows, and only by the arrivals reported
# ---------------------------------------------------------------------------


def test_queue_grows_on_red_only_through_the_arrivals_it_reports() -> None:
    result = run_controller(_records("rush_hour"), {"phase_plan": "four_phase"})
    samples = _timeline(result)
    assert len(samples) == int(result["metrics"]["sim_duration_s"]), "timeline must sample every second"

    growth = 0
    for previous, current in zip(samples, samples[1:]):
        observed_now = current["record_index"] != previous["record_index"]
        for d in DIRECTIONS:
            if previous["signals"][d] != "red":
                continue
            # nothing is ever released on red
            assert previous["departures"][d] == 0.0
            carried = previous["queues"][d] - previous["departures"][d]
            if not observed_now:
                assert current["arrivals"][d] == 0.0
                assert current["queues"][d] == pytest.approx(carried)
                continue
            delta = current["queues"][d] - carried
            assert current["arrivals"][d] == pytest.approx(max(0.0, delta))
            if delta > 0:
                # the arrived vehicles are exactly what the queue grew by
                assert current["queues"][d] == pytest.approx(
                    previous["queues"][d] + current["arrivals"][d]
                )
                growth += 1
    assert growth > 10, f"the fixture must exercise red-phase growth (saw {growth})"


def test_arrivals_are_only_booked_at_observation_seconds() -> None:
    result = run_controller(_records("rush_hour", duration=120))
    samples = _timeline(result)
    # the first record is the inherited backlog, not an arrival
    assert all(value == 0.0 for value in samples[0]["arrivals"].values())
    assert result["metrics"]["initial_queue"] == samples[0]["queues"]

    observations = 0
    for previous, current in zip(samples, samples[1:]):
        if current["record_index"] == previous["record_index"]:
            assert all(value == 0.0 for value in current["arrivals"].values())
        else:
            observations += 1
    assert observations >= 20


# ---------------------------------------------------------------------------
# 2. green approaches: only discharge removes vehicles, never below zero
# ---------------------------------------------------------------------------


def test_green_queues_shrink_only_by_discharge_and_never_below_zero() -> None:
    # capacity = 5 veh/s/lane x 8 lanes = 40 veh/s, far above any queue: discharge
    # must stop at exactly 0 instead of going negative or overshooting.
    result = run_controller(_records("balanced_medium", duration=120), {"saturation_flow": 5, "lanes": 8})
    capacity = _capacity(result)
    samples = _timeline(result)

    shrunk = 0
    for previous, current in zip(samples, samples[1:]):
        for d in DIRECTIONS:
            assert current["queues"][d] >= 0.0
            assert 0.0 <= previous["departures"][d] <= capacity + TOL
            if previous["signals"][d] == "green":
                assert previous["departures"][d] == pytest.approx(
                    min(previous["queues"][d], capacity), abs=0.01
                )
            else:
                assert previous["departures"][d] == 0.0
            if current["record_index"] != previous["record_index"]:
                continue  # the observation rewrites the queue, nothing else may
            assert current["queues"][d] == pytest.approx(
                max(0.0, previous["queues"][d] - previous["departures"][d]), abs=0.01
            )
            if previous["signals"][d] == "green" and previous["queues"][d] > 0:
                shrunk += 1
    assert shrunk > 10, f"the fixture must exercise green discharge (saw {shrunk})"

    # with that much capacity at least one green really empties its approach: the
    # whole queue leaves and the residual is exactly 0.0, never a negative number
    fully_cleared = [
        (sample, d)
        for sample in samples
        for d in DIRECTIONS
        if sample["signals"][d] == "green"
        and sample["queues"][d] > 0
        and sample["queues"][d] - sample["departures"][d] == 0.0
    ]
    assert fully_cleared, "no green ever emptied its approach"
    sample, d = fully_cleared[0]
    assert sample["queues"][d] == sample["departures"][d] > 0
    after = next(s for s in samples if s["t"] == sample["t"] + 1)
    if after["record_index"] == sample["record_index"]:
        assert after["queues"][d] == 0.0
        assert after["departures"][d] == 0.0


# ---------------------------------------------------------------------------
# 3. a residual queue survives green -> red and grows with later arrivals
# ---------------------------------------------------------------------------


def test_residual_queue_survives_green_to_red_and_then_grows() -> None:
    # Fixed-time plan makes the phase order deterministic: N green t=2..11, yellow
    # t=12..14, all-red t=15..16, then E/S/W. North is observed at 20 veh every 5 s
    # and discharges 1 veh/s (0.5 veh/s x 2 lanes), so its queue is never empty.
    records = _constant_records({"north": 20, "east": 0, "south": 0, "west": 0})
    result = run_controller(records, {"mode": "fixed", "fixed_green": 10, "yellow": 3, "all_red": 2})
    samples = _timeline(result)
    by_t = {sample["t"]: sample for sample in samples}

    green_block = []
    for t in range(samples[-1]["t"] + 1):
        if by_t[t]["signals"]["north"] != "green":
            if green_block:
                break
            continue
        green_block.append(by_t[t])
    assert [sample["t"] for sample in green_block] == list(range(2, 12))

    last_green = green_block[-1]
    residual = last_green["queues"]["north"] - last_green["departures"]["north"]
    assert residual > 0, "this fixture must leave vehicles behind when the green ends"

    after = by_t[last_green["t"] + 1]
    assert after["signals"]["north"] != "green"
    # the residual survives the green -> yellow transition untouched
    assert after["queues"]["north"] == pytest.approx(residual)
    assert after["departures"]["north"] == 0.0
    assert after["queues"]["north"] > 0

    # the next observation (t=15) adds demand on top of the surviving residual
    jumped = by_t[15]
    assert jumped["record_index"] > last_green["record_index"]
    assert jumped["arrivals"]["north"] == pytest.approx(jumped["queues"]["north"] - residual)
    assert jumped["arrivals"]["north"] == pytest.approx(2.0)
    assert jumped["queues"]["north"] == pytest.approx(20.0)

    # and it keeps growing while the other phases hold the green
    assert by_t[25]["queues"]["north"] >= jumped["queues"]["north"]
    assert result["metrics"]["final_queue"]["north"] > 0
    assert result["metrics"]["balanced"] is True


# ---------------------------------------------------------------------------
# 4. exactly zero, and the zero event that comes with it
# ---------------------------------------------------------------------------


def test_exact_zero_queue_and_the_zero_event_it_counts() -> None:
    # 3 vehicles waiting, capacity 40 veh/s: they are all released in the first
    # green second, so the queue must land on exactly 0.0 - and be counted once.
    records = [
        {
            "timestamp": datetime(2026, 12, 5, 10, 0, 0) + timedelta(seconds=5 * index),
            "counts": {"north": 3 if index == 0 else 0, "south": 0, "east": 0, "west": 0},
        }
        for index in range(13)
    ]
    result = run_controller(records, {"saturation_flow": 5, "lanes": 8})
    metrics = result["metrics"]
    samples = _timeline(result)

    assert metrics["queue_zero_events"] == 1
    assert metrics["queue_zero_events_per_direction"] == {"north": 1, "south": 0, "east": 0, "west": 0}
    assert len(samples) == int(metrics["sim_duration_s"])

    cleared = [
        sample
        for sample in samples
        if sample["signals"]["north"] == "green" and sample["queues"]["north"] == 0.0
    ]
    assert cleared, "the queue must reach exactly 0.0 while north is green"
    assert all(sample["queues"]["north"] >= 0.0 for sample in samples)
    assert metrics["final_queue"]["north"] == 0.0
    assert metrics["conservation"]["north"]["initial"] == 3.0
    assert metrics["conservation"]["north"]["departures"] == 3.0
    assert metrics["conservation"]["north"]["arrivals"] == 0.0
    assert metrics["balanced"] is True

    # a zero event can never outnumber the greens that could have produced it
    green_phases = sum(metrics["per_direction"][d]["green_count"] for d in DIRECTIONS)
    assert metrics["queue_zero_events"] <= green_phases


# ---------------------------------------------------------------------------
# 5. conservation balances for every preset and both phase plans
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("phase_plan", PHASE_PLANS)
@pytest.mark.parametrize("preset", ALL_PRESETS)
def test_conservation_is_balanced_for_every_preset(preset: str, phase_plan: str) -> None:
    result = run_controller(_records(preset, seed=7, duration=300, interval=5), {"phase_plan": phase_plan})
    metrics = result["metrics"]
    samples = _timeline(result)

    assert metrics["balanced"] is True, metrics["conservation"]
    assert set(metrics["conservation"]) == set(DIRECTIONS)
    assert len(samples) == int(metrics["sim_duration_s"])

    for d in DIRECTIONS:
        row = metrics["conservation"][d]
        residual = row["initial"] + row["arrivals"] - row["departures"] + row["corrections"] - row["final"]
        assert abs(residual) <= 0.51, (preset, phase_plan, d, row)
        assert row["balanced"] is True
        assert row["initial"] == metrics["initial_queue"][d]
        assert row["final"] == metrics["final_queue"][d]
        # departures are the long-standing "served" counter, and the timeline agrees
        assert row["departures"] == pytest.approx(metrics["per_direction"][d]["served"], abs=0.05)
        assert row["departures"] == pytest.approx(
            sum(sample["departures"][d] for sample in samples), abs=_rounding_slack(len(samples))
        )
        assert row["arrivals"] == pytest.approx(
            sum(sample["arrivals"][d] for sample in samples), abs=_rounding_slack(len(samples))
        )
        assert row["arrivals"] >= 0.0
        assert row["corrections"] <= 0.0

    assert metrics["arrivals_total"] == pytest.approx(
        sum(metrics["conservation"][d]["arrivals"] for d in DIRECTIONS), abs=0.05
    )
    assert metrics["departures_total"] == pytest.approx(metrics["vehicles_served"], abs=0.05)

    # the final queue is what the last sampled second leaves after its discharge
    last = samples[-1]
    for d in DIRECTIONS:
        assert metrics["final_queue"][d] == pytest.approx(
            last["queues"][d] - last["departures"][d], abs=0.02
        )


# ---------------------------------------------------------------------------
# 6. served_this_green: a per-green ledger that resets at every green start
# ---------------------------------------------------------------------------


def test_served_this_green_resets_between_greens_and_matches_the_timeline() -> None:
    result = run_controller(
        _records("rush_hour"), {"phase_plan": "four_phase", "min_green": 12, "max_green": 45}
    )
    decisions, samples = result["decisions"], _timeline(result)
    starts = [d for d in decisions if d["decision_type"] in GREEN_START_TYPES]
    ends = [d for d in decisions if d["decision_type"] in GREEN_END_TYPES]
    assert len(starts) >= 4 and len(ends) >= 3

    # every green starts from zero: the ledger never carries over
    for start in starts:
        assert start["served_this_green"] == dict.fromkeys(DIRECTIONS, 0.0), start["seq"]

    # within a green it accumulates, and a completed green's ledger is exactly the
    # vehicles the timeline shows leaving during that green
    checked = 0
    for end in ends:
        earlier = [
            start
            for start in starts
            if start["sim_offset"] < end["sim_offset"]
            and start["selected_direction"] == end["selected_direction"]
        ]
        if not earlier:
            continue
        start = max(earlier, key=lambda item: item["sim_offset"])
        window = [s for s in samples if start["sim_offset"] <= s["t"] < end["sim_offset"]]
        if len(window) != int(end["sim_offset"] - start["sim_offset"]):
            continue  # down-sampled timeline: cannot reconstruct second by second
        assert sum(end["served_this_green"].values()) > 0, end["seq"]
        for d in DIRECTIONS:
            released = sum(sample["departures"][d] for sample in window)
            assert end["served_this_green"][d] == pytest.approx(released, abs=_rounding_slack(len(window)))
        checked += 1
    assert checked >= 3, f"only {checked} greens could be reconstructed"

    # and the decision ledger is monotone inside one green (extend/hold only add)
    for previous, current in zip(decisions, decisions[1:]):
        if previous["decision_type"] in GREEN_START_TYPES:
            continue
        if current["selected_direction"] != previous["selected_direction"]:
            continue  # a new green for the same phase resets the ledger
        for d in DIRECTIONS:
            assert current["served_this_green"][d] >= previous["served_this_green"][d] - TOL


def test_decision_queue_after_is_the_residual_handed_to_the_next_second() -> None:
    result = run_controller(_records("rush_hour", duration=120))
    capacity = _capacity(result)
    samples = _timeline(result)
    by_t = {sample["t"]: sample for sample in samples}

    for decision in result["decisions"]:
        for d in DIRECTIONS:
            expected = decision["counts"][d]
            if decision["signals"][d] == "green":
                expected = max(0.0, expected - min(expected, capacity))
            assert decision["queue_after"][d] == pytest.approx(expected, abs=0.02), (
                decision["seq"],
                d,
            )

    checked = 0
    for decision in result["decisions"]:
        following = by_t.get(int(decision["sim_offset"]) + 1)
        if following is None or following["record_index"] != decision["record_index"]:
            continue  # an observation would legitimately rewrite the queue
        assert following["queues"] == decision["queue_after"], decision["seq"]
        checked += 1
    assert checked >= 5, f"only {checked} decisions could be cross-checked against the timeline"


def test_served_totals_are_the_running_discharge() -> None:
    result = run_controller(_records("balanced_medium", duration=120))
    samples = _timeline(result)
    previous = dict.fromkeys(DIRECTIONS, 0.0)
    for sample in samples:
        for d in DIRECTIONS:
            assert sample["served_totals"][d] - previous[d] == pytest.approx(
                sample["departures"][d], abs=0.02
            )
            assert sample["served_totals"][d] >= previous[d] - TOL  # never decreases
            previous[d] = sample["served_totals"][d]
    for d in DIRECTIONS:
        assert previous[d] == pytest.approx(
            result["metrics"]["conservation"][d]["departures"], abs=_rounding_slack(len(samples))
        )


# ---------------------------------------------------------------------------
# 7. corrections: reported when an observation disagrees, booked into the totals
# ---------------------------------------------------------------------------


def test_corrections_are_reported_and_never_silently_change_the_totals() -> None:
    # North is observed at 40 veh twice, then at 0: the controller's estimate at
    # t=10 (40 minus what the green released) is far above the observation, so the
    # drop has to be booked as a downward correction instead of a silent overwrite.
    records = [
        {
            "timestamp": datetime(2026, 12, 5, 10, 0, 0) + timedelta(seconds=5 * index),
            "counts": {"north": 40 if index < 2 else 0, "south": 4, "east": 0, "west": 0},
        }
        for index in range(13)
    ]
    result = run_controller(records, {"phase_plan": "four_phase"})
    corrections = result["corrections"]
    metrics = result["metrics"]

    assert isinstance(corrections, list) and corrections
    assert len(corrections) <= MAX_CORRECTIONS
    assert result["corrections_total"] >= len(corrections)
    assert metrics["corrections_total"] == result["corrections_total"]
    assert metrics["correction_threshold"] == CORRECTION_THRESHOLD

    for item in corrections:
        assert set(item) == {"t", "direction", "estimated", "observed", "delta"}
        assert item["direction"] in DIRECTIONS
        assert abs(item["delta"]) > CORRECTION_THRESHOLD
        assert item["delta"] == pytest.approx(item["observed"] - item["estimated"], abs=0.02)

    drops = [item for item in corrections if item["direction"] == "north" and item["delta"] < 0]
    assert drops, "the drop from 40 to 0 vehicles must be reported"
    drop = drops[0]
    assert drop["t"] == 10.0
    assert drop["observed"] == 0.0
    assert drop["delta"] < -CORRECTION_THRESHOLD

    # the observation really is the timeline value at that second (nothing faked)
    sample = next(sample for sample in _timeline(result) if sample["t"] == drop["t"])
    assert sample["queues"]["north"] == pytest.approx(drop["observed"])

    # booked, not silently dropped: the revision is its own line in conservation
    row = metrics["conservation"]["north"]
    assert row["corrections"] <= -CORRECTION_THRESHOLD
    listed = sum(item["delta"] for item in corrections if item["direction"] == "north" and item["delta"] < 0)
    assert row["corrections"] <= listed + TOL  # reported drops are a subset of all drops
    assert row["arrivals"] >= 0.0  # a downward revision never eats into the arrivals

    # ... and the books still close after the correction
    residual = row["initial"] + row["arrivals"] - row["departures"] + row["corrections"] - row["final"]
    assert abs(residual) <= 0.51
    assert metrics["balanced"] is True

    per_direction = result["corrections_per_direction"]
    assert set(per_direction) == set(DIRECTIONS)
    assert per_direction["north"]["count"] == len([i for i in corrections if i["direction"] == "north"])
    assert per_direction["north"]["down"] >= 1
    assert per_direction["north"]["delta_sum"] == pytest.approx(
        sum(item["delta"] for item in corrections if item["direction"] == "north"),
        abs=0.02 * len(corrections),
    )


def test_corrections_are_capped_and_still_counted() -> None:
    # A burst of live-shaped records (heavy jitter) produces far more corrections
    # than the cap; the list is truncated but the total count is not.
    records = [
        {
            "timestamp": datetime(2026, 12, 5, 10, 0, 0) + timedelta(seconds=index),
            "counts": {
                "north": 30 + (index % 7) * 5,
                "south": 10 + (index % 5) * 4,
                "east": 5 + (index % 3) * 6,
                "west": 1 + (index % 11),
            },
        }
        for index in range(160)
    ]
    result = run_controller(records, {"phase_plan": "four_phase"})
    assert result["corrections_total"] > MAX_CORRECTIONS, result["corrections_total"]
    assert len(result["corrections"]) == MAX_CORRECTIONS
    assert result["metrics"]["corrections_total"] == result["corrections_total"]
    assert sum(
        result["corrections_per_direction"][d]["count"] for d in DIRECTIONS
    ) == result["corrections_total"]
    assert result["metrics"]["balanced"] is True


# ---------------------------------------------------------------------------
# 8. the run-level shape and the /state endpoint
# ---------------------------------------------------------------------------


def test_accounting_fields_are_additive_on_every_output() -> None:
    result = run_controller(_records("doc_example", duration=120))
    assert {"corrections", "corrections_total", "corrections_per_direction"} <= set(result)
    assert {
        "arrivals_total",
        "departures_total",
        "initial_queue",
        "final_queue",
        "queue_zero_events",
        "conservation",
        "balanced",
    } <= set(result["metrics"])
    # nothing the UI already reads was renamed
    assert {"avg_wait_s", "max_wait_s", "total_delay_veh_s", "vehicles_served", "per_direction", "safety",
            "starvation"} <= set(result["metrics"])
    for sample in _timeline(result):
        assert {"t", "timestamp", "signals", "queues", "waiting", "priorities", "phase",
                "phase_state", "remaining", "record_index"} <= set(sample)
        assert {"arrivals", "departures", "served_totals"} <= set(sample)
    for decision in result["decisions"]:
        assert {"seq", "timestamp", "sim_offset", "decision_type", "selected_direction",
                "green_duration", "signals", "priorities", "counts", "waiting", "densities",
                "record_index", "reason"} <= set(decision)
        assert {"served_this_green", "queue_after"} <= set(decision)


def _stored_run(client) -> dict[str, Any]:
    """A saved 2-minute rush-hour run created through the API."""
    scenario = client.post(
        "/api/scenarios/generate",
        json={"preset": "rush_hour", "duration_seconds": 120, "interval_seconds": 5, "seed": 7},
    )
    assert scenario.status_code == 200, scenario.text
    scenario_id = scenario.json()["scenario"]["scenario_id"]
    response = client.post(
        "/api/signal-control",
        json={"source_type": "scenario", "source_id": scenario_id, "save": True},
    )
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize("t", [0, 6.5, 42])
def test_state_endpoint_matches_the_stored_timeline(client, t: float) -> None:
    body = _stored_run(client)
    run_id = body["run"]["run_id"]
    stored = client.get(f"/api/signal-runs/{run_id}").json()
    timeline = stored["timeline"]

    response = client.get(f"/api/signal-runs/{run_id}/state", params={"t": t})
    assert response.status_code == 200, response.text
    state = response.json()

    assert set(state) == STATE_KEYS
    assert state["run_id"] == run_id
    # nearest stored sample at or before t
    expected = max((sample for sample in timeline if sample["t"] <= t), key=lambda sample: sample["t"])
    assert state["t"] == expected["t"]
    assert state["timestamp"] == expected["timestamp"]
    for key in (
        "signals",
        "queues",
        "waiting",
        "priorities",
        "phase",
        "phase_state",
        "remaining",
        "record_index",
    ):
        assert state[key] == expected[key], key
    in_force = [decision for decision in stored["decisions"] if decision["sim_offset"] <= expected["t"]]
    assert state["seq"] == (max(decision["seq"] for decision in in_force) if in_force else None)


def test_state_endpoint_errors(client) -> None:
    body = _stored_run(client)
    run_id = body["run"]["run_id"]
    timeline = client.get(f"/api/signal-runs/{run_id}").json()["timeline"]
    last = timeline[-1]["t"]

    assert client.get("/api/signal-runs/run_does_not_exist/state", params={"t": 1}).status_code == 404
    assert client.get(f"/api/signal-runs/{run_id}/state", params={"t": last}).status_code == 200
    assert client.get(f"/api/signal-runs/{run_id}/state", params={"t": last + 1}).status_code == 422
    assert client.get(f"/api/signal-runs/{run_id}/state", params={"t": -1}).status_code == 422
    assert client.get(f"/api/signal-runs/{run_id}/state").status_code == 422

    # a deleted run is unknown again
    assert client.delete(f"/api/signal-runs/{run_id}").status_code == 200
    assert client.get(f"/api/signal-runs/{run_id}/state", params={"t": 1}).status_code == 404


def test_control_response_carries_the_corrections(client) -> None:
    body = _stored_run(client)
    assert set(body["corrections"][0]) == {"t", "direction", "estimated", "observed", "delta"}
    assert body["corrections_total"] >= len(body["corrections"])
    assert set(body["corrections_per_direction"]) == set(DIRECTIONS)
    assert body["metrics"]["balanced"] is True
    # the saved run keeps the accounting summary in its metrics (no schema change)
    stored = client.get(f"/api/signal-runs/{body['run']['run_id']}").json()
    assert stored["metrics"]["conservation"] == body["metrics"]["conservation"]
    assert stored["metrics"]["arrivals_total"] == body["metrics"]["arrivals_total"]
    assert stored["timeline"][0]["arrivals"] == body["timeline"][0]["arrivals"]
