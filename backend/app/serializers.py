"""ORM rows -> JSON-ready dicts in the shapes of spec §7-§9."""
from __future__ import annotations

import bisect
import math
from datetime import datetime
from typing import Any

from .crud import InvalidInput
from .models import (
    SignalDecision,
    SignalHistory,
    SignalRun,
    TrafficAlert,
    TrafficMeasurement,
    TrafficScenario,
    TrafficSession,
)
from .services.levels import DIRECTIONS
from .services.signal_controller import compare_metrics


def iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def session_dict(s: TrafficSession) -> dict[str, Any]:
    return {
        "session_id": s.session_id,
        "video_name": s.video_name,
        "video_url": s.video_url,
        "original_video_url": s.original_video_url,
        "annotated_video_url": s.annotated_video_url,
        "thumbnail_url": s.thumbnail_url,
        "records_csv_url": s.records_csv_url,
        "start_time": iso(s.start_time),
        "end_time": iso(s.end_time),
        "recording_start": iso(s.recording_start),
        "status": s.status,
        "progress": s.progress,
        "error": s.error,
        "mode": s.mode,
        "direction": s.direction,
        "interval_seconds": s.interval_seconds,
        "model_name": s.model_name,
        "params": {k: v for k, v in (s.params or {}).items() if k != "video_key"},
        "summary": s.summary,
        "created_at": iso(s.created_at),
    }


def measurement_dict(m: TrafficMeasurement) -> dict[str, Any]:
    return {
        "measurement_id": m.measurement_id,
        "session_id": m.session_id,
        "scenario_id": m.scenario_id,
        "source_type": m.source_type,
        "timestamp": iso(m.timestamp),
        "offset_seconds": m.offset_seconds,
        "counts": {d: getattr(m, f"{d}_count") for d in DIRECTIONS},
        "densities": {d: getattr(m, f"{d}_density") for d in DIRECTIONS},
        "occupancy": {d: getattr(m, f"{d}_occupancy") for d in DIRECTIONS},
        "total_vehicles": m.total_vehicles,
        "traffic_density": m.traffic_density,
        "overall_occupancy": m.occupancy,
        "congestion_status": m.congestion_status,
        "class_counts": m.class_counts,
        "line_crossings": m.line_crossings,
    }


def traffic_record_dict(m: TrafficMeasurement) -> dict[str, Any]:
    """The project document's record shape (GET /api/traffic-records)."""
    return {
        "session_id": m.session_id or m.scenario_id,
        "timestamp": iso(m.timestamp),
        "source_type": m.source_type,
        "traffic_counts": {d: getattr(m, f"{d}_count") for d in DIRECTIONS},
        "traffic_density": {d: getattr(m, f"{d}_density") for d in DIRECTIONS},
        "total_vehicles": m.total_vehicles,
    }


def alert_dict(a: TrafficAlert) -> dict[str, Any]:
    return {
        "alert_id": a.alert_id,
        "session_id": a.session_id,
        "timestamp": iso(a.timestamp),
        "offset_seconds": a.offset_seconds,
        "alert_type": a.alert_type,
        "severity": a.severity,
        "direction": a.direction,
        "track_id": a.track_id,
        "message": a.message,
    }


def scenario_dict(s: TrafficScenario) -> dict[str, Any]:
    return {
        "scenario_id": s.scenario_id,
        "file_name": s.file_name,
        "scenario_name": s.scenario_name,
        "created_at": iso(s.created_at),
        "source_type": s.source_type,
        "status": s.status,
        "file_url": s.file_url,
        "record_count": s.record_count,
        "start_ts": iso(s.start_ts),
        "end_ts": iso(s.end_ts),
        "validation": s.validation,
        "description": s.description,
        "params": s.params,
    }


def improvement(run: SignalRun) -> dict[str, float] | None:
    return compare_metrics(run.metrics, run.baseline_metrics) if run.baseline_metrics else None


def run_dict(run: SignalRun) -> dict[str, Any]:
    return {
        "run_id": run.run_id,
        "created_at": iso(run.created_at),
        "source_type": run.source_type,
        "source_id": run.source_id,
        "source_name": run.source_name,
        "mode": run.mode,
        "phase_plan": run.config.get("phase_plan"),
        "config": run.config,
        "metrics": run.metrics,
        "baseline_metrics": run.baseline_metrics,
        "improvement": improvement(run),
        "decision_hash": run.decision_hash,
        "num_decisions": run.num_decisions,
        "start_ts": iso(run.start_ts),
        "end_ts": iso(run.end_ts),
    }


def run_list_dict(run: SignalRun) -> dict[str, Any]:
    m = run.metrics or {}
    keys = ("avg_wait_s", "max_wait_s", "total_delay_veh_s", "vehicles_served", "num_switches", "cycles")
    return {
        "run_id": run.run_id,
        "created_at": iso(run.created_at),
        "source_type": run.source_type,
        "source_id": run.source_id,
        "source_name": run.source_name,
        "mode": run.mode,
        "phase_plan": run.config.get("phase_plan"),
        "num_decisions": run.num_decisions,
        "decision_hash": run.decision_hash,
        "metrics": {k: m.get(k) for k in keys} | {"safety_passed": (m.get("safety") or {}).get("passed")},
        "improvement": improvement(run),
        "start_ts": iso(run.start_ts),
        "end_ts": iso(run.end_ts),
    }


def decision_dict(d: SignalDecision) -> dict[str, Any]:
    """Same shape as the controller output (spec §7) plus the database id."""
    return {
        "decision_id": d.decision_id,
        "seq": d.seq,
        "timestamp": iso(d.timestamp),
        "sim_offset": d.sim_offset,
        "decision_type": d.decision_type,
        "selected_direction": d.selected_direction,
        "green_duration": d.green_duration,
        "signals": {dir_: getattr(d, f"{dir_}_signal") for dir_ in DIRECTIONS},
        "priorities": d.priorities,
        "counts": d.counts,
        "waiting": d.waiting,
        "densities": d.densities,
        "record_index": d.record_index,
        "reason": d.decision_reason,
    }


def history_dict(h: SignalHistory, seq_by_decision: dict[int, int]) -> dict[str, Any]:
    return {
        "direction": h.direction,
        "signal_state": h.signal_state,
        "start": iso(h.start_timestamp),
        "end": iso(h.end_timestamp),
        "duration": h.duration,
        "decision_seq": seq_by_decision.get(h.decision_id) if h.decision_id else None,
    }


def signal_state_dict(run: SignalRun, t: float) -> dict[str, Any]:
    """Authoritative intersection snapshot at simulation second `t` of a stored run (spec §8).

    The stored per-second timeline is the only source: the sample returned is the
    nearest one at or before `t` (so a down-sampled long run still answers), and
    `t` in the response is the second actually answered. `seq` is the decision in
    force at that second (None before the first decision). Unknown runs are the
    router's 404; `t` outside the stored timeline is a 422 (`InvalidInput`).
    """
    samples = [s for s in (run.timeline or []) if isinstance(s, dict)]
    if not samples:
        raise InvalidInput(f"Signal run {run.run_id} has no timeline to look up")
    if not math.isfinite(t):
        raise InvalidInput(f"t must be a finite number of simulation seconds (got {t!r})")
    first_t = float(samples[0].get("t") or 0.0)
    last_t = float(samples[-1].get("t") or 0.0)
    if t < first_t or t > last_t:
        raise InvalidInput(f"t={t:g} s is outside the stored timeline [{first_t:g}, {last_t:g}] s")

    index = bisect.bisect_right([float(s.get("t") or 0.0) for s in samples], t) - 1
    sample = samples[max(0, index)]
    served_t = float(sample.get("t") or 0.0)
    seq = max(
        (d.seq for d in run.decisions if float(d.sim_offset) <= served_t + 1e-9),
        default=None,
    )
    return {
        "run_id": run.run_id,
        "t": served_t,
        "timestamp": sample.get("timestamp"),
        "signals": sample.get("signals") or {},
        "queues": sample.get("queues") or {},
        "waiting": sample.get("waiting") or {},
        "priorities": sample.get("priorities") or {},
        "phase": sample.get("phase"),
        "phase_state": sample.get("phase_state"),
        "remaining": sample.get("remaining"),
        "record_index": sample.get("record_index"),
        "seq": seq,
    }
