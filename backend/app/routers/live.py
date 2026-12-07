"""Live camera endpoints (webcam / RTSP / replay file).

    POST /api/live/start        {source, interval_seconds, ...}  -> 201 {session_id, ...}
    GET  /api/live/status/{id}  counters, fps, last 30 per-second records
    GET  /api/live/preview/{id} newest annotated frame as image/jpeg
    POST /api/live/stop/{id}    stop, finalise the session row, return its summary

A live run is stored as a normal session, so `/api/sessions/{id}/measurements`, the CSV
download, the session page and SQL all see it without any special case.
"""
from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy.orm import Session

from ..crud import NotFound
from ..db import get_db
from ..models import TrafficSession
from ..schemas import LiveStartIn
from ..services import live_camera
from ..services.live_camera import LiveConfig

log = logging.getLogger(__name__)
router = APIRouter(tags=["live"])


def _payload(camera: live_camera.LiveCamera) -> dict:
    data = camera.snapshot()
    data["preview_url"] = f"/api/live/preview/{camera.session_id}"
    data["session_url"] = f"/sessions/{camera.session_id}"
    return data


@router.post("/live/start", status_code=201)
def start_live(body: LiveStartIn) -> dict:
    config = LiveConfig(
        source=str(body.source),
        interval_seconds=float(body.interval_seconds),
        conf=float(body.conf),
        imgsz=int(body.imgsz),
        mode=body.mode,
        direction=body.direction,
        count_line=float(body.count_line),
    )
    try:
        camera = live_camera.start(config)
    except ValueError as exc:  # unknown source text
        raise HTTPException(422, str(exc)) from exc
    except RuntimeError as exc:  # camera busy or could not be opened
        message = str(exc)
        raise HTTPException(409 if "already running" in message else 422, message) from exc
    return _payload(camera)


@router.get("/live/status/{session_id}")
def live_status(session_id: str) -> dict:
    camera = live_camera.get(session_id)
    if camera is None:
        raise NotFound(f"live session {session_id} is not running")
    return _payload(camera)


@router.get("/live/preview/{session_id}")
def live_preview(session_id: str) -> Response:
    camera = live_camera.get(session_id)
    if camera is None:
        raise NotFound(f"live session {session_id} is not running")
    jpeg = camera.jpeg()
    if not jpeg:
        raise HTTPException(503, "No frame captured yet; try again in a moment")
    return Response(content=jpeg, media_type="image/jpeg",
                    headers={"Cache-Control": "no-store, max-age=0"})


@router.post("/live/stop/{session_id}")
def stop_live(session_id: str, db: Session = Depends(get_db)) -> dict:
    camera = live_camera.get(session_id)
    if camera is None:
        raise NotFound(f"live session {session_id} is not running")
    snapshot = live_camera.stop(session_id)
    row = db.get(TrafficSession, session_id)
    return {
        "session_id": session_id,
        "stopped": True,
        "status": (row.status if row else None),
        "summary": (row.summary if row else None),
        "snapshot": snapshot,
    }
