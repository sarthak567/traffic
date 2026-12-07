"""Traffic scenarios: upload, pair, generate, combine, inspect (spec §5, §8)."""
from __future__ import annotations

import re
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..crud import (
    create_scenario,
    delete_stored,
    get_scenario_or_404,
    get_session_or_404,
    measurement_record,
    new_id,
    scenario_measurements,
    session_measurements,
)
from ..db import get_db
from ..models import TrafficScenario
from ..schemas import CombineScenarioIn, GenerateScenarioIn
from ..serializers import measurement_dict, scenario_dict
from ..services.levels import DIRECTIONS, level_from_count
from ..services.scenario_generator import generate_scenario, list_presets
from ..services.scenario_io import (
    ScenarioRecord,
    ValidationReport,
    merge_road_files,
    parse_road_file,
    parse_scenario_bytes,
    records_to_csv,
    scenario_record_dict,
)
from ..services.storage import get_storage

router = APIRouter(tags=["scenarios"])

PREVIEW_SIZE = 20
PAIR_PREVIEW_SIZE = 10  # two-file scenarios show at most 10 merged records
ALLOWED_SUFFIXES = {".csv", ".txt", ".tsv", ".dat"}
# The parser accepts at most 20 000 rows, so a scenario file never needs to be large.
MAX_SCENARIO_BYTES = 25 * 1024 * 1024


def _scenario_file_key(scenario_id: str) -> str:
    return f"scenarios/{scenario_id}.csv"


def _clean_name(name: str | None, fallback: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._ -]+", "_", (name or "").strip())[:120].strip(" ._")
    return cleaned or fallback


def _parse_base_time(value: str | None) -> datetime | None:
    if value is None or not value.strip():
        return None
    try:
        return datetime.fromisoformat(value.strip().replace("Z", "+00:00")).replace(tzinfo=None)
    except ValueError:
        raise HTTPException(422, "base_time must be an ISO datetime such as 2026-12-05T10:00:00") from None


def _records_csv(records: list[ScenarioRecord]) -> str:
    return records_to_csv(
        {"timestamp": r.timestamp, "counts": r.counts, "densities": r.densities, "occupancy": r.occupancy}
        for r in records
    )


def _preview(records: list[ScenarioRecord], size: int = PREVIEW_SIZE) -> list[dict[str, Any]]:
    t0 = records[0].timestamp if records else None
    return [scenario_record_dict(r, t0) for r in records[:size]]


def _read_upload(file: UploadFile, label: str) -> bytes:
    """Extension/size/empty checks shared by the upload and the two-file endpoints."""
    suffix = Path(file.filename or "").suffix.lower()
    if suffix and suffix not in ALLOWED_SUFFIXES:
        raise HTTPException(422, f"Unsupported file type '{suffix}'; use {', '.join(sorted(ALLOWED_SUFFIXES))}")
    data = file.file.read(MAX_SCENARIO_BYTES + 1)
    if len(data) > MAX_SCENARIO_BYTES:
        raise HTTPException(413, "Scenario files are limited to 25 MB (20 000 rows maximum)")
    if not data.strip():
        raise HTTPException(422, f"The uploaded {label} is empty")
    return data


def _save_result(
    db: Session,
    *,
    scenario_id: str,
    scenario_name: str,
    source_type: str,
    records: list[ScenarioRecord],
    report: ValidationReport,
    status: str,
    file_name: str | None,
    description: str | None,
    params: dict[str, Any] | None = None,
    preview_size: int = PREVIEW_SIZE,
) -> dict[str, Any]:
    """Persist the scenario (+ CSV object) and return the upload/generate response body."""
    file_url = None
    if records and status != "invalid":
        file_url = get_storage().save_bytes(
            _scenario_file_key(scenario_id), _records_csv(records).encode("utf-8"), "text/csv"
        )
    scenario = create_scenario(
        db,
        scenario_id=scenario_id,
        scenario_name=scenario_name,
        source_type=source_type,
        measurement_source=source_type,
        records=records,
        validation=report.to_dict(),
        status=status,
        file_name=file_name,
        file_url=file_url,
        description=description,
        params=params,
    )
    return {
        "scenario": scenario_dict(scenario),
        "validation": report.to_dict(),
        "preview": _preview(records, preview_size),
    }


@router.get("/scenarios/presets")
def get_presets() -> list[dict[str, str]]:
    return list_presets()


@router.get("/scenarios")
def list_scenarios(db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    rows = db.scalars(select(TrafficScenario).order_by(TrafficScenario.created_at.desc()))
    return [scenario_dict(s) for s in rows]


@router.get("/scenarios/{scenario_id}")
def get_scenario(scenario_id: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    return scenario_dict(get_scenario_or_404(db, scenario_id))


@router.get("/scenarios/{scenario_id}/measurements")
def get_scenario_measurements(scenario_id: str, db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    get_scenario_or_404(db, scenario_id)
    return [measurement_dict(m) for m in scenario_measurements(db, scenario_id)]


@router.get("/scenarios/{scenario_id}/download")
def download_scenario(scenario_id: str, db: Session = Depends(get_db)) -> Response:
    scenario = get_scenario_or_404(db, scenario_id)
    csv_text = records_to_csv(measurement_record(m) for m in scenario_measurements(db, scenario_id))
    filename = _clean_name(scenario.file_name, f"{scenario_id}.csv")
    if not filename.lower().endswith((".csv", ".txt")):
        filename = f"{filename}.csv"
    return Response(
        csv_text,
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.delete("/scenarios/{scenario_id}")
def delete_scenario(scenario_id: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    scenario = get_scenario_or_404(db, scenario_id)
    db.delete(scenario)
    db.commit()
    delete_stored([_scenario_file_key(scenario_id)])
    return {"deleted": True, "scenario_id": scenario_id}


@router.post("/scenarios/upload")
def upload_scenario(
    file: UploadFile = File(...),
    scenario_name: str | None = Form(None),
    base_time: str | None = Form(None),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    data = _read_upload(file, "file")
    result = parse_scenario_bytes(data, base_time=_parse_base_time(base_time))
    scenario_id = new_id("scn")
    name = _clean_name(scenario_name, _clean_name(Path(file.filename or "").stem, "Uploaded scenario"))
    return _save_result(
        db,
        scenario_id=scenario_id,
        scenario_name=name,
        source_type="manual",
        records=result.records,
        report=result.report,
        status=result.status,
        file_name=file.filename,
        description=f"Uploaded {file.filename or 'file'} ({result.layout or 'unknown'} layout)",
        params={"base_time": base_time, "layout": result.layout},
    )


@router.post("/scenarios/pair")
def pair_scenarios(
    horizontal: UploadFile = File(...),
    vertical: UploadFile = File(...),
    scenario_name: str | None = Form(None),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """Merge a horizontal-road file (east/west) with a vertical-road file (north/south).

    Both files are parsed tolerantly and joined on the *same* timestamp only, so a
    timestamp missing from one file is skipped, never filled in. The result is stored
    exactly like an uploaded scenario (`source_type = "combined"`, same CSV writer).
    """
    horizontal_data = _read_upload(horizontal, "horizontal file")
    vertical_data = _read_upload(vertical, "vertical file")
    merged = merge_road_files(
        parse_road_file(horizontal_data, road="horizontal"),
        parse_road_file(vertical_data, road="vertical"),
    )

    scenario_id = new_id("scn")
    name = _clean_name(scenario_name, "Horizontal + vertical pair")
    body = _save_result(
        db,
        scenario_id=scenario_id,
        scenario_name=name,
        source_type="combined",
        records=merged.records,
        report=merged.report,
        status=merged.report.status,
        file_name=None,
        description=(
            f"Paired {horizontal.filename or 'horizontal file'} (east/west) with "
            f"{vertical.filename or 'vertical file'} (north/south); "
            f"{merged.matched} timestamp(s) in both files"
        ),
        params={
            "mode": "pair",
            "horizontal": horizontal.filename,
            "vertical": vertical.filename,
            "matched_timestamps": merged.matched,
            "missing": merged.missing,
        },
        preview_size=PAIR_PREVIEW_SIZE,
    )
    body["merged"] = {
        "records": len(merged.records),
        "start_ts": merged.records[0].timestamp.isoformat() if merged.records else "",
        "end_ts": merged.records[-1].timestamp.isoformat() if merged.records else "",
        "matched_timestamps": merged.matched,
        "missing": merged.missing,
    }
    return body


@router.post("/scenarios/generate")
def generate(body: GenerateScenarioIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    try:
        records = generate_scenario(
            body.preset,
            duration_seconds=body.duration_seconds,
            interval_seconds=body.interval_seconds,
            seed=body.seed,
            start_time=body.start_time,
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    report = ValidationReport()
    report.info.append(
        f"Generated with preset '{body.preset}' ({body.duration_seconds} s at {body.interval_seconds} s intervals, "
        f"seed {body.seed})"
    )
    scenario_id = new_id("scn")
    name = _clean_name(body.scenario_name, body.preset.replace("_", " ").title())
    return _save_result(
        db,
        scenario_id=scenario_id,
        scenario_name=name,
        source_type="generated",
        records=records,
        report=report,
        status="valid",
        file_name=f"{body.preset}.csv",
        description=f"Generated scenario - preset {body.preset}",
        params=body.model_dump(mode="json"),
    )


@router.post("/scenarios/combine")
def combine(body: CombineScenarioIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    """Merge single-approach video sessions into one four-way scenario (aligned by offset)."""
    chosen = {
        direction: getattr(body, f"{direction}_session_id")
        for direction in DIRECTIONS
        if getattr(body, f"{direction}_session_id")
    }
    if not chosen:
        raise HTTPException(422, "Provide at least one of north_session_id, south_session_id, east_session_id, west_session_id")

    report = ValidationReport()
    starts: list[datetime] = []
    per_direction: dict[str, dict[int, tuple[int, str]]] = {}
    for direction, session_id in chosen.items():
        session = get_session_or_404(db, session_id)
        if session.status != "completed":
            raise HTTPException(422, f"Session {session_id} is {session.status}; combine only completed sessions")
        if session.mode == "single_approach" and session.direction and session.direction != direction:
            raise HTTPException(
                422,
                f"Session {session_id} monitors the {session.direction} approach and cannot fill the {direction} slot",
            )
        measurements = session_measurements(db, session_id)
        if not measurements:
            raise HTTPException(422, f"Session {session_id} has no traffic records")
        first = measurements[0].timestamp
        starts.append(first)
        if session.mode == "intersection":
            report.warning(
                f"Session {session_id} is a four-way analysis; its {direction} counts are used and others ignored",
                column=direction,
            )
        values: dict[int, tuple[int, str]] = {}
        for m in measurements:
            offset = int(round((m.timestamp - first).total_seconds()))
            values[offset] = (int(getattr(m, f"{direction}_count")), getattr(m, f"{direction}_density"))
        per_direction[direction] = values

    t0 = min(starts)
    missing = [d for d in DIRECTIONS if d not in chosen]
    if missing:
        report.warning(f"No session for {', '.join(missing)}; those approaches are 0 in the combined scenario")

    offsets = sorted({offset for values in per_direction.values() for offset in values})
    records: list[ScenarioRecord] = []
    for index, offset in enumerate(offsets):
        counts: dict[str, int] = {}
        densities: dict[str, str] = {}
        row_warnings = []
        for direction in DIRECTIONS:
            values = per_direction.get(direction)
            if values and offset in values:
                counts[direction], densities[direction] = values[offset]
            elif values:
                # The session does not cover this instant (different length / spacing).
                counts[direction] = 0
                densities[direction] = level_from_count(0)
                row_warnings.append(direction)
            else:
                counts[direction] = 0
                densities[direction] = level_from_count(0)
        if row_warnings:
            report.warning(
                f"Missing {', '.join(row_warnings)} record at offset {offset} s; using 0", row=index + 1
            )
        records.append(
            ScenarioRecord(
                timestamp=t0 + timedelta(seconds=offset),
                counts=counts,
                densities=densities,
                occupancy=dict.fromkeys(DIRECTIONS),
                row=index + 1,
            )
        )
    if not records:
        raise HTTPException(422, "The selected sessions have no overlapping records")

    scenario_id = new_id("scn")
    name = _clean_name(body.scenario_name, "Combined scenario")
    return _save_result(
        db,
        scenario_id=scenario_id,
        scenario_name=name,
        source_type="combined",
        records=records,
        report=report,
        status=report.status,
        file_name=None,
        description="Combined from single-approach sessions: "
        + ", ".join(f"{d}={sid}" for d, sid in chosen.items()),
        params={"sessions": chosen},
    )
