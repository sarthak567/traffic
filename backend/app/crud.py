"""Database helpers shared by the routers and the video worker."""
from __future__ import annotations

import logging
import secrets
from collections.abc import Iterable, Mapping
from datetime import datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import (
    SignalDecision,
    SignalHistory,
    SignalRun,
    TrafficMeasurement,
    TrafficScenario,
    TrafficSession,
)
from .services.levels import DIRECTIONS, summarize_record
from .services.scenario_io import ScenarioRecord
from .services.storage import get_storage

log = logging.getLogger(__name__)


class NotFound(LookupError):
    """Unknown id (mapped to HTTP 404)."""


class InvalidInput(ValueError):
    """Request is well-formed but cannot be processed (mapped to HTTP 422)."""


def new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(5)}"


# ---- measurements ----------------------------------------------------------


def build_measurement(
    record: Mapping[str, Any],
    *,
    source_type: str,
    offset_seconds: float,
    session_id: str | None = None,
    scenario_id: str | None = None,
) -> TrafficMeasurement:
    """ORM row from a record dict {timestamp, counts, densities, occupancy?, class_counts?, line_crossings?}."""
    counts, densities = record["counts"], record["densities"]
    occupancy = {d: (record.get("occupancy") or {}).get(d) for d in DIRECTIONS}
    summary = summarize_record(counts, densities, occupancy)
    return TrafficMeasurement(
        session_id=session_id,
        scenario_id=scenario_id,
        source_type=source_type,
        timestamp=record["timestamp"],
        offset_seconds=float(offset_seconds),
        **{f"{d}_count": int(counts[d]) for d in DIRECTIONS},
        **{f"{d}_density": densities[d] for d in DIRECTIONS},
        **{f"{d}_occupancy": occupancy[d] for d in DIRECTIONS},
        total_vehicles=summary["total_vehicles"],
        traffic_density=summary["traffic_density"],
        occupancy=summary["occupancy"],
        congestion_status=summary["congestion_status"],
        class_counts=record.get("class_counts"),
        line_crossings=record.get("line_crossings"),
    )


def measurement_record(m: TrafficMeasurement) -> dict[str, Any]:
    """Record dict used by the signal controller and the CSV writer."""
    return {
        "timestamp": m.timestamp,
        "counts": {d: getattr(m, f"{d}_count") for d in DIRECTIONS},
        "densities": {d: getattr(m, f"{d}_density") for d in DIRECTIONS},
        "occupancy": {d: getattr(m, f"{d}_occupancy") for d in DIRECTIONS},
    }


def session_measurements(db: Session, session_id: str) -> list[TrafficMeasurement]:
    stmt = (select(TrafficMeasurement).where(TrafficMeasurement.session_id == session_id)
            .order_by(TrafficMeasurement.timestamp, TrafficMeasurement.measurement_id))
    return list(db.scalars(stmt))


def scenario_measurements(db: Session, scenario_id: str) -> list[TrafficMeasurement]:
    stmt = (select(TrafficMeasurement).where(TrafficMeasurement.scenario_id == scenario_id)
            .order_by(TrafficMeasurement.timestamp, TrafficMeasurement.measurement_id))
    return list(db.scalars(stmt))


def get_session_or_404(db: Session, session_id: str) -> TrafficSession:
    session = db.get(TrafficSession, session_id)
    if session is None:
        raise NotFound(f"Session {session_id} not found")
    return session


def get_scenario_or_404(db: Session, scenario_id: str) -> TrafficScenario:
    scenario = db.get(TrafficScenario, scenario_id)
    if scenario is None:
        raise NotFound(f"Scenario {scenario_id} not found")
    return scenario


# ---- scenarios -------------------------------------------------------------


def create_scenario(
    db: Session,
    *,
    scenario_id: str,
    scenario_name: str,
    source_type: str,
    measurement_source: str,
    records: list[ScenarioRecord],
    validation: dict[str, Any],
    status: str,
    file_name: str | None = None,
    file_url: str | None = None,
    description: str | None = None,
    params: dict[str, Any] | None = None,
) -> TrafficScenario:
    """Save a scenario row; measurements only when the scenario is valid (spec §5)."""
    stored = records if status != "invalid" else []
    scenario = TrafficScenario(
        scenario_id=scenario_id,
        scenario_name=scenario_name,
        file_name=file_name,
        source_type=source_type,
        status=status,
        file_url=file_url,
        record_count=len(stored),
        start_ts=stored[0].timestamp if stored else None,
        end_ts=stored[-1].timestamp if stored else None,
        validation=validation,
        description=description,
        params=params,
    )
    db.add(scenario)
    if stored:
        t0 = stored[0].timestamp
        db.add_all(
            build_measurement(
                {"timestamp": r.timestamp, "counts": r.counts, "densities": r.densities, "occupancy": r.occupancy},
                source_type=measurement_source,
                offset_seconds=(r.timestamp - t0).total_seconds(),
                scenario_id=scenario_id,
            )
            for r in stored
        )
    db.commit()
    return scenario


# ---- storage cleanup -------------------------------------------------------


def session_storage_keys(session_id: str, video_key: str | None) -> list[str]:
    """Every object a session may own (deleting missing keys is harmless)."""
    sid = session_id
    keys = [f"annotated/{sid}.mp4", f"thumbs/{sid}.jpg", f"csv/{sid}.csv", f"videos/{sid}/playable.mp4"]
    return [*keys, video_key] if video_key else keys


def delete_stored(keys: Iterable[str]) -> None:
    """Best-effort deletion: a storage hiccup must not block deleting the DB row."""
    try:
        get_storage().delete(list(keys))
    except Exception:  # noqa: BLE001 - logged and ignored on purpose
        log.exception("Failed to delete stored objects")


# ---- signal control --------------------------------------------------------


def load_source(db: Session, source_type: str, source_id: str) -> tuple[list[TrafficMeasurement], str, str]:
    """(measurements, display name, run source_type) for a session or scenario."""
    if source_type == "session":
        session = get_session_or_404(db, source_id)
        if session.status != "completed":
            raise InvalidInput(f"Session {source_id} is {session.status}; wait until processing completes")
        measurements = session_measurements(db, source_id)
        name, run_source = session.video_name, "video_generated"
    elif source_type == "scenario":
        scenario = get_scenario_or_404(db, source_id)
        measurements = scenario_measurements(db, source_id)
        name, run_source = scenario.scenario_name, "test_file"
    else:
        raise InvalidInput("source_type must be 'session' or 'scenario'")
    if not measurements:
        raise InvalidInput(f"{source_type.capitalize()} {source_id} has no traffic records")
    return measurements, name, run_source


def save_signal_run(
    db: Session,
    *,
    run_id: str,
    source_type: str,
    source_id: str,
    source_name: str,
    result: dict[str, Any],
    baseline_metrics: dict[str, Any] | None,
) -> SignalRun:
    run = SignalRun(
        run_id=run_id,
        source_type=source_type,
        source_id=source_id,
        source_name=source_name,
        mode=result["config"]["mode"],
        config=result["config"],
        metrics=result["metrics"],
        baseline_metrics=baseline_metrics,
        decision_hash=result["decision_hash"],
        num_decisions=len(result["decisions"]),
        start_ts=datetime.fromisoformat(result["start"]),
        end_ts=datetime.fromisoformat(result["end"]),
        timeline=result["timeline"],
    )
    db.add(run)
    decisions = [
        SignalDecision(
            run_id=run_id,
            seq=d["seq"],
            timestamp=datetime.fromisoformat(d["timestamp"]),
            sim_offset=d["sim_offset"],
            source_type=source_type,
            source_id=source_id,
            decision_type=d["decision_type"],
            selected_direction=d["selected_direction"],
            green_duration=d["green_duration"],
            **{f"{dir_}_signal": d["signals"][dir_] for dir_ in DIRECTIONS},
            decision_reason=d["reason"],
            priorities=d["priorities"],
            counts=d["counts"],
            waiting=d["waiting"],
            densities=d["densities"],
            record_index=d["record_index"],
        )
        for d in result["decisions"]
    ]
    db.add_all(decisions)
    db.flush()  # assigns decision ids for the history foreign keys
    id_by_seq = {d.seq: d.decision_id for d in decisions}
    db.add_all(
        SignalHistory(
            run_id=run_id,
            decision_id=id_by_seq.get(h["decision_seq"]) if h["decision_seq"] else None,
            direction=h["direction"],
            signal_state=h["signal_state"],
            start_timestamp=datetime.fromisoformat(h["start"]),
            end_timestamp=datetime.fromisoformat(h["end"]),
            duration=h["duration"],
        )
        for h in result["history"]
    )
    db.commit()
    return run
