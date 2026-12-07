"""Video sessions: POST /api/analyze-video and /api/sessions/... (spec §3, §8)."""
from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path
from typing import Any, BinaryIO

import cv2
from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import get_settings, resolve_model_path
from ..crud import (
    delete_stored,
    get_session_or_404,
    measurement_record,
    new_id,
    session_measurements,
    session_storage_keys,
)
from ..db import get_db
from ..models import TrafficAlert, TrafficSession, now_local
from ..serializers import alert_dict, measurement_dict, session_dict
from ..services.jobs import VideoJob, job_queue
from ..services.levels import DIRECTIONS
from ..services.scenario_io import records_to_csv
from ..services.storage import get_storage
from ..services.video_analyzer import VIDEO_EXTENSIONS, AnalysisParams, validate_zones

router = APIRouter(tags=["sessions"])

CHUNK = 1024 * 1024
CONTENT_TYPES = {
    ".mp4": "video/mp4", ".avi": "video/x-msvideo", ".mov": "video/quicktime",
    ".mkv": "video/x-matroska", ".webm": "video/webm",
}


def safe_filename(name: str, default: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", Path(name or "").name).strip("._")
    return cleaned or default


def copy_limited(src: BinaryIO, dst: Path, limit: int) -> int:
    """Stream an upload to disk in chunks; raise 413 (and remove the partial file) past `limit` bytes."""
    total = 0
    with dst.open("wb") as out:
        while chunk := src.read(CHUNK):
            total += len(chunk)
            if total > limit:
                out.close()
                dst.unlink(missing_ok=True)
                raise HTTPException(413, f"File exceeds MAX_UPLOAD_MB ({limit // (1024 * 1024)} MB)")
            out.write(chunk)
    return total


def parse_datetime(value: str | None, field: str) -> datetime | None:
    if value is None or not value.strip():
        return None
    try:
        return datetime.fromisoformat(value.strip().replace("Z", "+00:00")).replace(tzinfo=None)
    except ValueError:
        raise HTTPException(422, f"{field} must be an ISO datetime such as 2026-12-05T10:00:00") from None


@router.post("/analyze-video", status_code=202)
def analyze_video(
    request: Request,
    file: UploadFile = File(...),
    mode: str = Form("intersection"),
    direction: str | None = Form(None),
    interval_seconds: float = Form(10.0),
    conf: float = Form(0.30),
    imgsz: int = Form(0),  # 0 = auto from the frame size
    frame_stride: int = Form(1),
    start_time: str | None = Form(None),
    zones: str | None = Form(None),
    count_line: float = Form(0.55),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    settings = get_settings()
    declared = int(request.headers.get("content-length") or 0)
    if declared > settings.max_upload_bytes + CHUNK:
        raise HTTPException(413, f"File exceeds MAX_UPLOAD_MB ({settings.max_upload_mb} MB)")

    ext = Path(file.filename or "").suffix.lower()
    if ext not in VIDEO_EXTENSIONS:
        raise HTTPException(422, f"Unsupported video type '{ext or '?'}'; use {', '.join(sorted(VIDEO_EXTENSIONS))}")
    if mode not in ("intersection", "single_approach"):
        raise HTTPException(422, "mode must be 'intersection' or 'single_approach'")
    direction = (direction or "").strip().lower() or None
    if mode == "single_approach" and direction not in DIRECTIONS:
        raise HTTPException(422, "single_approach mode requires direction north, south, east or west")
    if mode == "intersection":
        direction = None
    checks = [
        (0 < interval_seconds <= 600, "interval_seconds must be within (0, 600]"),
        (0.01 <= conf <= 0.95, "conf must be within [0.01, 0.95]"),
        (imgsz == 0 or 160 <= imgsz <= 1920, "imgsz must be 0 (auto) or within [160, 1920]"),
        (1 <= frame_stride <= 30, "frame_stride must be within [1, 30]"),
        (0.0 < count_line < 1.0, "count_line must be within (0, 1)"),
    ]
    for ok, message in checks:
        if not ok:
            raise HTTPException(422, message)
    zone_map = None
    if zones and zones.strip():
        try:
            zone_map = validate_zones(json.loads(zones))
        except (json.JSONDecodeError, ValueError, TypeError) as exc:
            raise HTTPException(422, f"Invalid zones: {exc}") from None
    recording_start = parse_datetime(start_time, "start_time") or now_local()

    session_id = new_id("sess")
    name = safe_filename(file.filename or "", f"video{ext}")
    video_key = f"videos/{session_id}/{name}"
    storage = get_storage()
    staged = storage.staging_path(video_key)
    copy_limited(file.file, staged, settings.max_upload_bytes)

    cap = cv2.VideoCapture(str(staged))
    readable = cap.isOpened() and cap.read()[0]
    cap.release()
    if not readable:
        staged.unlink(missing_ok=True)
        delete_stored([video_key])
        raise HTTPException(422, "The uploaded file could not be decoded as a video")

    params = {
        "conf": conf, "imgsz": imgsz, "frame_stride": frame_stride, "count_line": count_line,
        "zones": zone_map, "video_key": video_key,
    }
    db.add(TrafficSession(
        session_id=session_id, video_name=file.filename or name, status="queued", progress=0.0,
        mode=mode, direction=direction, interval_seconds=interval_seconds,
        model_name=resolve_model_path().name, recording_start=recording_start, params=params,
    ))
    db.commit()
    job_queue.submit(VideoJob(
        session_id=session_id,
        video_key=video_key,
        staged_path=staged,
        content_type=CONTENT_TYPES.get(ext, "application/octet-stream"),
        params=AnalysisParams(
            video_path=staged, recording_start=recording_start, mode=mode, direction=direction,
            interval_seconds=interval_seconds, conf=conf, imgsz=imgsz, frame_stride=frame_stride,
            zones=zone_map, count_line=count_line,
        ),
    ))
    return {"session_id": session_id, "status": "queued"}


@router.get("/sessions")
def list_sessions(db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    rows = db.scalars(select(TrafficSession).order_by(TrafficSession.created_at.desc()))
    return [session_dict(s) for s in rows]


@router.get("/sessions/{session_id}")
def get_session(session_id: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    return session_dict(get_session_or_404(db, session_id))


@router.get("/sessions/{session_id}/measurements")
def get_measurements(session_id: str, db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    get_session_or_404(db, session_id)
    return [measurement_dict(m) for m in session_measurements(db, session_id)]


@router.get("/sessions/{session_id}/alerts")
def get_alerts(session_id: str, db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    get_session_or_404(db, session_id)
    rows = db.scalars(
        select(TrafficAlert).where(TrafficAlert.session_id == session_id)
        .order_by(TrafficAlert.offset_seconds, TrafficAlert.alert_id)
    )
    return [alert_dict(a) for a in rows]


@router.get("/sessions/{session_id}/records.csv")
def download_records(session_id: str, db: Session = Depends(get_db)) -> Response:
    get_session_or_404(db, session_id)
    csv_text = records_to_csv(measurement_record(m) for m in session_measurements(db, session_id))
    return Response(
        csv_text, media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{session_id}.csv"'},
    )


@router.delete("/sessions/{session_id}")
def delete_session(session_id: str, db: Session = Depends(get_db)) -> dict[str, Any]:
    session = get_session_or_404(db, session_id)
    keys = session_storage_keys(session_id, (session.params or {}).get("video_key"))
    db.delete(session)
    db.commit()
    delete_stored(keys)  # a running job notices the missing row and discards its own work files
    return {"deleted": True, "session_id": session_id}
