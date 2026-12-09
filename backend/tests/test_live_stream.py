"""SSE state stream and in-memory backfill for the live camera router.

Hardware-free: nothing opens a camera and no worker thread runs. A `FakeCamera` is put
into `live_camera._LIVE` with `monkeypatch`, so `live_camera.get()` — and therefore both
new endpoints — treat it exactly like a running session.

How the stream is exercised. `GET /api/live/stream/{id}` never terminates while a camera
runs, so an ordinary `TestClient.get()` would block until the test times out. Instead the
tests pull frames straight out of the generator the route hands to `StreamingResponse`
(`live._state_events(session_id, pace=...)`) with `next()`; those strings are exactly the
response body Starlette writes. The HTTP layer is covered separately, on the parts that
do not stream forever: the 404s, the media type and the cache headers.

`_state_events` is a sync generator (`time.sleep` inside, run in Starlette's threadpool),
so a pace of 0.01 s keeps every test far below the 3 s budget.
"""
from __future__ import annotations

import json
import time
from collections import deque
from typing import Any

import pytest

from backend.app.routers import live
from backend.app.services import live_camera
from backend.app.services.live_camera import RECENT_KEEP, LiveConfig

SESSION = "sess_streamtest"


class FakeCamera:
    """Duck-typed `LiveCamera`: a snapshot dict plus per-second rows in `_recent`."""

    def __init__(self, session_id: str = SESSION, interval: float = 1.0) -> None:
        self.session_id = session_id
        self.config = LiveConfig(source="0", interval_seconds=interval)
        self.running = True
        self.error: str | None = None
        # named like the worker's deque so the router takes the longer history
        self._recent: deque[dict[str, Any]] = deque(maxlen=RECENT_KEEP)

    def record(self, offset: float, total: int, congestion: str = "free_flow") -> None:
        """Append one per-second row, in the shape `LiveCamera._store` keeps in memory."""
        self._recent.append({
            "offset_seconds": float(offset),
            "timestamp": f"2026-01-01T10:00:{int(offset):02d}",
            "total": int(total),
            "counts": {"north": total, "south": 0, "east": 0, "west": 0},
            "class_counts": {"car": total, "motorcycle": 0, "bus": 0, "truck": 0},
            "congestion_status": congestion,
        })

    def snapshot(self) -> dict[str, Any]:
        return {
            "session_id": self.session_id,
            "running": self.running,
            "error": self.error,
            "source": self.config.source,
            "mode": self.config.mode,
            "interval_seconds": self.config.interval_seconds,
            "model_name": "traffic_yolov8n.pt",
            "elapsed_s": 3.0,
            "frames": 90,
            "fps": 30.0,
            "inference_ms": 12.5,
            "unique_vehicles": 7,
            "line_crossings": 2,
            "offset_seconds": 2.0,
            "timestamp": "2026-01-01T10:00:02",
            "counts": {"north": 1, "south": 2, "east": 3, "west": 0},
            "total": 6,
            "class_counts": {"car": 6, "motorcycle": 0, "bus": 0, "truck": 0},
            "densities": {"north": "low", "south": "low", "east": "low", "west": "low"},
            "occupancy": 0.1,
            "congestion_status": "free_flow",
            "traffic_density": "low",
            "width": 1280,
            "height": 720,
            "recent": list(self._recent)[-30:],  # the /status window, like the real worker
        }


def parse_frame(frame: str) -> tuple[str | None, dict[str, Any] | None]:
    """`("state", {...})` for an event frame, `("comment", None)` for a `:` heartbeat."""
    assert frame.endswith("\n\n"), f"SSE frames end with a blank line: {frame!r}"
    name: str | None = None
    data: dict[str, Any] | None = None
    for line in frame.splitlines():
        if line.startswith("event: "):
            name = line[len("event: "):]
        elif line.startswith("data: "):
            data = json.loads(line[len("data: "):])
        elif line.startswith(":"):
            name = "comment"
    return name, data


@pytest.fixture()
def registry(monkeypatch) -> dict[str, Any]:
    """Replace the live-camera registry for one test (monkeypatch restores it)."""
    cameras: dict[str, Any] = {}
    monkeypatch.setattr(live_camera, "_LIVE", cameras)
    return cameras


@pytest.fixture()
def camera(registry) -> FakeCamera:
    fake = FakeCamera()
    registry[SESSION] = fake
    return fake


# ---- 404 contract ----------------------------------------------------------
def test_stream_of_unknown_session_is_404(client) -> None:
    response = client.get("/api/live/stream/sess_doesnotexist")
    assert response.status_code == 404
    assert "not running" in response.json()["detail"]


def test_events_of_unknown_session_is_404(client) -> None:
    response = client.get("/api/live/events/sess_doesnotexist")
    assert response.status_code == 404
    assert "not running" in response.json()["detail"]


def test_events_of_unknown_session_is_404_before_limit_validation(client) -> None:
    """A bad limit on an unknown session may be 404 or 422, but never a 200."""
    assert client.get("/api/live/events/sess_doesnotexist?limit=0").status_code in (404, 422)


# ---- stream response -------------------------------------------------------
def test_stream_response_is_an_unbuffered_event_stream(camera) -> None:
    response = live.live_stream(SESSION)  # the route function; the body is never consumed
    assert response.media_type == "text/event-stream"
    headers = {key.lower(): value for key, value in response.headers.items()}
    assert "no-cache" in headers["cache-control"]
    assert headers["x-accel-buffering"] == "no"


def test_stream_pace_follows_the_session_interval(camera) -> None:
    assert live._pace(camera) == 1.0
    assert live._pace(FakeCamera(interval=0.05)) == live.MIN_PACE_SECONDS
    assert live._pace(FakeCamera(interval=30.0)) == live.MAX_PACE_SECONDS
    assert live._pace(None) == 1.0


# ---- in-memory backfill ----------------------------------------------------
def test_events_returns_rows_in_order_with_increasing_seq(client, camera) -> None:
    camera.record(0.0, total=3)
    camera.record(1.0, total=5)
    camera.record(2.0, total=8, congestion="congested")

    body = client.get(f"/api/live/events/{SESSION}").json()
    assert body["session_id"] == SESSION
    assert body["interval_seconds"] == 1.0
    assert body["count"] == 3
    events = body["events"]
    assert set(events[0]) == {
        "offset_seconds", "timestamp", "total", "class_counts", "congestion_status", "seq",
    }
    assert [event["offset_seconds"] for event in events] == [0.0, 1.0, 2.0]
    assert [event["total"] for event in events] == [3, 5, 8]
    assert [event["seq"] for event in events] == [1, 2, 3]
    assert events[-1]["timestamp"] == "2026-01-01T10:00:02"
    assert events[-1]["class_counts"] == {"car": 8, "motorcycle": 0, "bus": 0, "truck": 0}
    assert events[-1]["congestion_status"] == "congested"


def test_events_limit_keeps_the_newest_rows(client, camera) -> None:
    for offset in range(6):
        camera.record(float(offset), total=offset)
    body = client.get(f"/api/live/events/{SESSION}?limit=2").json()
    assert body["count"] == 2
    assert [event["offset_seconds"] for event in body["events"]] == [4.0, 5.0]
    assert [event["seq"] for event in body["events"]] == [5, 6]


def test_events_reads_past_the_status_window(client, registry) -> None:
    """The worker keeps RECENT_KEEP rows but /status only shows 30; backfill sees more."""
    fake = FakeCamera()
    registry[SESSION] = fake
    for offset in range(40):
        fake.record(float(offset), total=offset)
    body = client.get(f"/api/live/events/{SESSION}?limit=40").json()
    assert body["count"] == 40
    assert body["events"][0]["seq"] == 1
    assert body["events"][-1]["seq"] == 40


def test_events_falls_back_to_the_snapshot_window(client, registry) -> None:
    """Any object with the public API works: no `_recent`, rows only in snapshot()."""

    class SnapshotOnly:
        session_id = "sess_snapshot"
        running = False

        def snapshot(self) -> dict[str, Any]:
            return {
                "session_id": self.session_id,
                "running": self.running,
                "error": None,
                "interval_seconds": 2.0,
                "recent": [{
                    "offset_seconds": 4.0,
                    "timestamp": "2026-01-01T10:00:04",
                    "total": 1,
                    "class_counts": {"car": 1, "motorcycle": 0, "bus": 0, "truck": 0},
                    "congestion_status": "free_flow",
                }],
            }

    registry["sess_snapshot"] = SnapshotOnly()
    body = client.get("/api/live/events/sess_snapshot").json()
    assert body["count"] == 1
    assert body["events"][0]["seq"] == 3  # offset 4 s with a 2 s interval -> row 3
    assert body["events"][0]["total"] == 1


def test_events_rejects_an_out_of_range_limit(client, camera) -> None:
    assert client.get(f"/api/live/events/{SESSION}?limit=0").status_code == 422
    assert client.get(f"/api/live/events/{SESSION}?limit={RECENT_KEEP + 1}").status_code == 422


# ---- stream generator ------------------------------------------------------
def test_stream_emits_state_frames_then_closed(camera) -> None:
    camera.record(0.0, total=2)
    generator = live._state_events(SESSION, pace=0.01)

    name, first = parse_frame(next(generator))
    assert name == "state"
    assert first["seq"] == 1  # starts at 1
    assert first["interval_seconds"] == 1.0
    assert first["session_id"] == SESSION
    # ... the /status payload plus seq/interval_seconds, nothing renamed or dropped
    assert set(first) == set(live.live_status(SESSION)) | {"seq", "interval_seconds"}
    assert first["preview_url"] == f"/api/live/preview/{SESSION}"
    assert first["session_url"] == f"/sessions/{SESSION}"
    assert first["running"] is True
    assert first["recent"] == [camera._recent[0]]

    name, second = parse_frame(next(generator))
    assert name == "state"
    assert second["seq"] == 2 > first["seq"]  # monotonically increasing

    camera.running = False  # the worker thread ended without an error
    name, third = parse_frame(next(generator))
    assert name == "state"
    assert third["running"] is False

    name, closed = parse_frame(next(generator))
    assert name == "closed"
    assert closed == {"session_id": SESSION, "reason": "not_running", "seq": 3}
    with pytest.raises(StopIteration):  # the generator ends, the response closes
        next(generator)


def test_stream_reports_stopped_when_the_camera_leaves_the_registry(camera, registry) -> None:
    generator = live._state_events(SESSION, pace=0.01)
    assert parse_frame(next(generator))[0] == "state"

    registry.pop(SESSION)  # what POST /api/live/stop does; /status is 404 from here on
    name, closed = parse_frame(next(generator))
    assert name == "closed"
    assert closed["reason"] == "stopped"
    assert closed["seq"] == 1  # last state seq, so a client can resume from /events


def test_stream_reports_error_when_the_worker_failed(camera) -> None:
    camera.running = False
    camera.error = "RuntimeError: camera unplugged"
    generator = live._state_events(SESSION, pace=0.01)

    assert parse_frame(next(generator))[0] == "state"
    name, closed = parse_frame(next(generator))
    assert name == "closed"
    assert closed["reason"] == "error"


def test_stream_sends_a_comment_heartbeat(camera, monkeypatch) -> None:
    monkeypatch.setattr(live, "HEARTBEAT_SECONDS", 0.0)  # force one beat per tick
    generator = live._state_events(SESSION, pace=0.01)
    frames = [next(generator) for _ in range(3)]
    generator.close()

    assert frames[0].startswith("event: state\n")
    assert frames[1] == ": keep-alive\n\n"  # a comment: EventSource ignores it
    assert frames[2].startswith("event: state\n")


def test_stream_paces_itself_instead_of_busy_looping(camera) -> None:
    generator = live._state_events(SESSION, pace=0.05)
    started = time.monotonic()
    for _ in range(4):
        next(generator)
    elapsed = time.monotonic() - started
    generator.close()

    assert elapsed >= 0.12  # three 50 ms sleeps really happened
    assert elapsed < 2.0  # and the generator is not spinning
