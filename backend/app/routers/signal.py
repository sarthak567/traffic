"""Adaptive signal control and saved runs (spec §7, §8)."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..crud import (
    NotFound,
    load_source,
    measurement_record,
    new_id,
    save_signal_run,
    scenario_measurements,
    session_measurements,
)
from ..db import get_db
from ..models import SignalRun
from ..schemas import SignalControlIn
from ..serializers import (
    decision_dict,
    history_dict,
    measurement_dict,
    run_dict,
    run_list_dict,
    signal_state_dict,
)
from ..services.signal_controller import (
    DEFAULT_CONFIG,
    PARAMETERS,
    compare_metrics,
    resolve_config,
    run_controller,
)

router = APIRouter(tags=["signal-control"])


def _run_payload(run: SignalRun | None, result: dict[str, Any], source: dict[str, Any]) -> dict[str, Any]:
    """One shape for both POST /signal-control and GET /signal-runs/{id} (frontend normalizeRun)."""
    base = (
        run_dict(run)
        if run is not None
        else {
            "run_id": None,
            **source,
            "mode": result["config"]["mode"],
            "phase_plan": result["config"].get("phase_plan"),
            "config": result["config"],
            "metrics": result["metrics"],
            "baseline_metrics": None,
            "decision_hash": result["decision_hash"],
            "num_decisions": len(result["decisions"]),
            "start_ts": result["start"],
            "end_ts": result["end"],
        }
    )
    return base


@router.get("/signal-control/defaults")
def defaults() -> dict[str, Any]:
    return {
        "config": dict(DEFAULT_CONFIG),
        "parameters": [{"name": name, **spec} for name, spec in PARAMETERS.items()],
        "descriptions": {name: spec["description"] for name, spec in PARAMETERS.items()},
    }


@router.post("/signal-control")
def run_signal_control(body: SignalControlIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    measurements, source_name, run_source_type = load_source(db, body.source_type, body.source_id)
    records = [measurement_record(m) for m in measurements]

    try:
        config = resolve_config(body.config)
        result = run_controller(records, config)
        wants_baseline = body.compare_baseline and config["mode"] == "adaptive"
        baseline = run_controller(records, {**config, "mode": "fixed"}) if wants_baseline else None
    except ValueError as exc:  # unknown key / out-of-range value from resolve_config
        raise HTTPException(422, str(exc)) from None

    baseline_metrics = baseline["metrics"] if baseline else None
    improvement = compare_metrics(result["metrics"], baseline_metrics) if baseline_metrics else None

    saved: SignalRun | None = None
    if body.save:
        saved = save_signal_run(
            db,
            run_id=new_id("run"),
            source_type=run_source_type,
            source_id=body.source_id,
            source_name=source_name,
            result=result,
            baseline_metrics=baseline_metrics,
        )

    run_payload = _run_payload(saved, result, {"source_type": run_source_type, "source_id": body.source_id, "source_name": source_name})
    run_payload["baseline_metrics"] = baseline_metrics
    run_payload["improvement"] = improvement
    return {
        "run": run_payload,
        "config": result["config"],
        "decisions": result["decisions"],
        "history": result["history"],
        "timeline": result["timeline"],
        "metrics": result["metrics"],
        "corrections": result["corrections"],
        "corrections_total": result["corrections_total"],
        "corrections_per_direction": result["corrections_per_direction"],
        "baseline_metrics": baseline_metrics,
        "baseline": baseline,
        "improvement": improvement,
        "decision_hash": result["decision_hash"],
        "start": result["start"],
        "end": result["end"],
        "records": [measurement_dict(m) for m in measurements],
    }


@router.get("/signal-runs")
def list_runs(db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    rows = db.scalars(select(SignalRun).order_by(SignalRun.created_at.desc()))
    return [run_list_dict(r) for r in rows]


@router.get("/signal-runs/{run_id}")
def get_run(run_id: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    run = db.get(SignalRun, run_id)
    if run is None:
        raise NotFound(f"Signal run {run_id} not found")
    seq_by_decision = {d.decision_id: d.seq for d in run.decisions}

    try:
        if run.source_type == "video_generated":
            measurements = session_measurements(db, run.source_id)
        else:
            measurements = scenario_measurements(db, run.source_id)
    except NotFound:
        measurements = []

    return {
        "run": run_dict(run),
        "config": run.config,
        "decisions": [decision_dict(d) for d in run.decisions],
        "history": [history_dict(h, seq_by_decision) for h in run.history],
        "timeline": run.timeline or [],
        "metrics": run.metrics,
        "baseline_metrics": run.baseline_metrics,
        "improvement": run_dict(run).get("improvement"),
        "decision_hash": run.decision_hash,
        "start": run.start_ts.isoformat() if run.start_ts else None,
        "end": run.end_ts.isoformat() if run.end_ts else None,
        "records": [measurement_dict(m) for m in measurements],
    }


@router.get("/signal-runs/{run_id}/state")
def get_run_state(
    run_id: str,
    t: float = Query(..., description="Simulation second to answer (0 .. last stored timeline sample)."),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Authoritative intersection snapshot at second `t` of a stored run (spec §8).

    404 for an unknown run, 422 when `t` falls outside the stored timeline. The
    answer is the nearest stored sample at or before `t`; nothing is interpolated.
    """
    run = db.get(SignalRun, run_id)
    if run is None:
        raise NotFound(f"Signal run {run_id} not found")
    return signal_state_dict(run, t)


@router.delete("/signal-runs/{run_id}")
def delete_run(run_id: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    run = db.get(SignalRun, run_id)
    if run is None:
        raise NotFound(f"Signal run {run_id} not found")
    db.delete(run)
    db.commit()
    return {"deleted": True, "run_id": run_id}
