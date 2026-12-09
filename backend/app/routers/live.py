"""Live camera endpoints (webcam / RTSP / replay file).

    POST /api/live/start        {source, interval_seconds, ...}  -> 201 {session_id, ...}
    GET  /api/live/status/{id}  counters, fps, last 30 per-second records
    GET  /api/live/stream/{id}  Server-Sent Events: one `state` event per interval
    GET  /api/live/events/{id}  the last N per-second rows still held in memory
    GET  /api/live/preview/{id} newest annotated frame as image/jpeg
    POST /api/live/stop/{id}    stop, finalise the session row, return its summary

A live run is stored as a normal session, so `/api/sessions/{id}/measurements`, the CSV
download, the session page and SQL all see it without any special case.

`/stream` is a Server-Sent Events feed so the dashboard / 3D view does not have to poll:
every tick it sends the `/status` payload again (plus `seq` and `interval_seconds`) as an
`event: state` frame, and it always finishes with `event: closed` + `reason`, so a client
knows whether the camera was stopped, crashed or never ran. `/events` returns the
per-second rows the worker keeps in memory, which lets a client that reconnects backfill
the chart instead of querying the database for the last few seconds.
"""
from __future__ import annotations

import json
import logging
import time
from collections.abc import Iterator

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session

from ..crud import NotFound
from ..db import get_db
from ..models import TrafficSession
from ..schemas import LiveStartIn
from ..services import live_camera
from ..services.live_camera import RECENT_KEEP, LiveConfig

log = logging.getLogger(__name__)
router = APIRouter(tags=["live"])

HEARTBEAT_SECONDS = 15.0  # a `:` comment line this often, so proxies keep the stream open
MIN_PACE_SECONDS = 0.2  # never push faster than 5 Hz, even for a 0.1 s session
MAX_PACE_SECONDS = 2.0  # nor slower than 0.5 Hz, so the 3D view keeps moving
DEFAULT_EVENT_LIMIT = 30  # rows /events returns without ?limit (the /status window)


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


# ---- Server-Sent Events ----------------------------------------------------
def _sse_event(name: str, payload: dict) -> str:
    """One SSE frame: the event name plus its JSON payload on a single `data:` line."""
    return f"event: {name}\ndata: {json.dumps(payload, default=str)}\n\n"


def _sse_comment(text: str) -> str:
    """A comment frame; EventSource ignores it, proxies and clients see bytes flowing."""
    return f": {text}\n\n"


def _closed_frame(session_id: str, reason: str, seq: int) -> str:
    """The last frame of every stream: why it ended, plus the last `seq` sent."""
    return _sse_event("closed", {"session_id": session_id, "reason": reason, "seq": seq})


def _pace(camera: live_camera.LiveCamera | None) -> float:
    """Seconds between two `state` events: the session interval, clamped to a sane range."""
    interval = getattr(getattr(camera, "config", None), "interval_seconds", 1.0)
    try:
        interval = float(interval)
    except (TypeError, ValueError):
        interval = 1.0
    return min(max(interval, MIN_PACE_SECONDS), MAX_PACE_SECONDS)


def _state_events(session_id: str, pace: float, heartbeat: float | None = None) -> Iterator[str]:
    """SSE frames for one subscriber: `state` every `pace` seconds, then a final `closed`.

    This is a plain *sync* generator, so Starlette runs it through
    `iterate_in_threadpool`: the `time.sleep` below parks a worker *thread*, so the
    event loop keeps serving other requests while a client is subscribed.

    Blocking a thread is fine; blocking the loop would not be. The registry is re-read
    on every tick, which is how `POST /live/stop` (or a worker that finished on its
    own) ends the stream:

        dropped out of the registry    -> reason "stopped"
        `error` reported by the worker -> reason "error"
        not running, no error          -> reason "not_running"

    A client asking for a session that is *already* gone gets a plain 404 instead; the
    `closed` frame is only used once the response headers have been sent.
    """
    beat = HEARTBEAT_SECONDS if heartbeat is None else heartbeat
    seq = 0
    last_beat = time.monotonic()
    try:
        while True:
            camera = live_camera.get(session_id)
            if camera is None:  # removed from the registry: /stop ran (its status is 404 now)
                yield _closed_frame(session_id, "stopped", seq)
                return
            data = _payload(camera)  # exactly what GET /api/live/status/{id} returns
            seq += 1
            data["seq"] = seq
            data["interval_seconds"] = float(data.get("interval_seconds") or pace)
            yield _sse_event("state", data)
            if not data.get("running"):
                reason = "error" if data.get("error") else "not_running"
                yield _closed_frame(session_id, reason, seq)
                return
            now = time.monotonic()
            if now - last_beat >= beat:
                last_beat = now
                yield _sse_comment("keep-alive")
            time.sleep(pace)  # worker thread, not the event loop; no busy loop
    except Exception:  # a broken camera must not leave the client hanging
        log.exception("live stream %s failed", session_id)
        yield _closed_frame(session_id, "error", seq)


@router.get("/live/stream/{session_id}")
def live_stream(session_id: str) -> StreamingResponse:
    """Live state as Server-Sent Events (`event: state` … `event: closed`)."""
    camera = live_camera.get(session_id)
    if camera is None:
        raise NotFound(f"live session {session_id} is not running")
    return StreamingResponse(
        _state_events(session_id, _pace(camera)),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",  # nginx must not buffer an endless response
        },
    )


# ---- in-memory backfill ----------------------------------------------------
def _row_seq(row: dict, interval: float) -> int:
    """1-based position of a per-second row inside its session (the stream counts 1, 2, 3 …)."""
    step = interval if interval > 0 else 1.0
    return int(round(float(row.get("offset_seconds") or 0.0) / step)) + 1


def _recent_rows(camera: live_camera.LiveCamera) -> list[dict]:
    """Per-second rows the worker holds in memory, oldest first.

    `snapshot()["recent"]` is the public view (newest 30); the worker itself keeps up to
    `RECENT_KEEP` rows in `_recent`. Prefer the longer list when it is there and fall back
    to the snapshot, so any object with the public API (tests, other workers) works.
    """
    history = getattr(camera, "_recent", None)
    if history is None:
        history = getattr(camera, "recent", None)
    if history is None:
        history = camera.snapshot().get("recent") or []
    return [dict(row) for row in list(history)]


@router.get("/live/events/{session_id}")
def live_events(
    session_id: str,
    limit: int = Query(DEFAULT_EVENT_LIMIT, ge=1, le=RECENT_KEEP),
) -> dict:
    """The last `limit` per-second rows recorded in memory, oldest first, `seq` increasing."""
    camera = live_camera.get(session_id)
    if camera is None:
        raise NotFound(f"live session {session_id} is not running")
    payload = camera.snapshot()
    interval = float(payload.get("interval_seconds") or 1.0)
    events = [
        {
            "offset_seconds": row.get("offset_seconds"),
            "timestamp": row.get("timestamp"),
            "total": int(row.get("total") or 0),
            "class_counts": row.get("class_counts") or {},
            "congestion_status": row.get("congestion_status"),
            "seq": _row_seq(row, interval),
        }
        for row in _recent_rows(camera)[-limit:]
    ]
    previous = 0
    for event in events:  # strictly increasing, even if two rows share an offset
        event["seq"] = max(event["seq"], previous + 1)
        previous = event["seq"]
    return {
        "session_id": session_id,
        "interval_seconds": interval,
        "running": bool(payload.get("running")),
        "count": len(events),
        "events": events,
    }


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
