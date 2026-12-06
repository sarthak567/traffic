"""POST/GET /api/traffic-records: the project document's JSON record format."""
from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..crud import (
    create_scenario,
    get_scenario_or_404,
    get_session_or_404,
    new_id,
    scenario_measurements,
    session_measurements,
)
from ..db import get_db
from ..models import TrafficMeasurement
from ..schemas import TrafficRecordsIn
from ..serializers import scenario_dict, traffic_record_dict
from ..services.scenario_io import parse_api_records

router = APIRouter(tags=["traffic-records"])


@router.post("/traffic-records")
def post_records(body: TrafficRecordsIn, db: Session = Depends(get_db)) -> dict[str, Any]:
    result = parse_api_records(r.model_dump() for r in body.records)
    if result.report.errors:
        problems = "; ".join(
            f"record {e['row']}" + (f" {e['column']}" if e["column"] else "") + f": {e['message']}"
            if e["row"] else e["message"]
            for e in result.report.errors[:10]
        )
        raise HTTPException(422, f"Invalid records: {problems}")
    scenario = create_scenario(
        db,
        scenario_id=new_id("scn"),
        scenario_name=body.scenario_name,
        source_type="api",
        measurement_source="api",
        records=result.records,
        validation=result.report.to_dict(),
        status=result.status,
        description=body.description or "Records submitted through POST /api/traffic-records",
    )
    return scenario_dict(scenario)


@router.get("/traffic-records")
def get_records(
    source_type: Literal["session", "scenario"] | None = None,
    source_id: str | None = None,
    limit: int = Query(1000, ge=1, le=20_000),
    db: Session = Depends(get_db),
) -> list[dict[str, Any]]:
    if source_type is None:  # latest records across all sources, oldest first
        stmt = select(TrafficMeasurement).order_by(TrafficMeasurement.measurement_id.desc()).limit(limit)
        rows = list(reversed(list(db.scalars(stmt))))
    elif not source_id:
        raise HTTPException(422, "source_id is required when source_type is given")
    elif source_type == "session":
        get_session_or_404(db, source_id)
        rows = session_measurements(db, source_id)
    else:
        get_scenario_or_404(db, source_id)
        rows = scenario_measurements(db, source_id)
    return [traffic_record_dict(m) for m in rows[:limit]]
