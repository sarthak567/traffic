"""Live camera tests: source parsing, the record builder and the HTTP contract.

The camera thread itself is not started here (no hardware in CI); the endpoints are
exercised with a stubbed registry so the validation and error mapping are covered.
"""
from __future__ import annotations

from datetime import datetime
from pathlib import Path

import pytest

from backend.app.services import live_camera
from backend.app.services.live_camera import LiveConfig, live_record, parse_source


# ---- source parsing --------------------------------------------------------
def test_parse_source_accepts_index_url_and_file(tmp_path: Path) -> None:
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"\x00" * 16)
    assert parse_source("0") == 0
    assert parse_source(3) == 3
    assert parse_source(" 12 ") == 12
    assert parse_source("rtsp://192.168.1.20:554/live") == "rtsp://192.168.1.20:554/live"
    assert parse_source("http://phone.local:8080/video") == "http://phone.local:8080/video"
    assert parse_source(str(clip)) == str(clip)


@pytest.mark.parametrize("bad", ["", "   ", "front-door", "-1", "camera_0"])
def test_parse_source_rejects_unknown_text(bad: str) -> None:
    with pytest.raises(ValueError):
        parse_source(bad)


def test_is_file_source_distinguishes_streams() -> None:
    assert live_camera.is_file_source("C:/clips/a.mp4") is True
    assert live_camera.is_file_source("rtsp://host/stream") is False
    assert live_camera.is_file_source(0) is False


# ---- per-second record -----------------------------------------------------
def test_live_record_matches_measurement_shape() -> None:
    started = datetime(2026, 12, 7, 10, 0, 0)
    record = live_record(
        offset_seconds=12.0,
        started_at=started,
        counts={"north": 7, "south": 3, "east": 23, "west": 0},
        densities={"north": "low", "south": "low", "east": "high", "west": "low"},
        occupancy={"north": 0.1, "south": 0.05, "east": 0.35, "west": None},
        class_counts={"car": 28, "motorcycle": 0, "bus": 5, "truck": 0},
        line_crossings=4,
    )
    assert record["timestamp"] == datetime(2026, 12, 7, 10, 0, 12)
    assert record["offset_seconds"] == 12.0
    assert record["counts"]["east"] == 23
    assert record["class_counts"]["car"] == 28
    assert record["line_crossings"] == 4
    assert record["overall_occupancy"] is not None


def test_live_record_congestion_follows_density() -> None:
    started = datetime(2026, 12, 7, 10, 0, 0)
    quiet = live_record(0, started, dict.fromkeys(["north", "south", "east", "west"], 0),
                        dict.fromkeys(["north", "south", "east", "west"], "low"),
                        dict.fromkeys(["north", "south", "east", "west"], 0.0),
                        {"car": 0, "motorcycle": 0, "bus": 0, "truck": 0}, 0)
    busy = live_record(0, started, {"north": 41, "south": 0, "east": 0, "west": 0},
                       {"north": "high", "south": "low", "east": "low", "west": "low"},
                       {"north": 0.4, "south": 0.0, "east": 0.0, "west": 0.0},
                       {"car": 41, "motorcycle": 0, "bus": 0, "truck": 0}, 0)
    assert quiet["congestion_status"] == "free_flow"
    assert busy["congestion_status"] == "congested"
    assert busy["traffic_density"] == "high"


# ---- HTTP contract ---------------------------------------------------------
def test_status_of_unknown_session_is_404(client) -> None:
    response = client.get("/api/live/status/sess_doesnotexist")
    assert response.status_code == 404
    assert "not running" in response.json()["detail"]


def test_preview_of_unknown_session_is_404(client) -> None:
    assert client.get("/api/live/preview/sess_doesnotexist").status_code == 404


def test_stop_of_unknown_session_is_404(client) -> None:
    assert client.post("/api/live/stop/sess_doesnotexist").status_code == 404


def test_start_rejects_unknown_source(client) -> None:
    response = client.post("/api/live/start", json={"source": "not-a-camera"})
    assert response.status_code == 422
    assert "Unknown camera source" in response.json()["detail"]


def test_start_validates_body(client) -> None:
    assert client.post("/api/live/start", json={"interval_seconds": 0}).status_code == 422
    assert client.post("/api/live/start", json={"imgsz": 10}).status_code == 422
    assert client.post("/api/live/start", json={"conf": 1.5}).status_code == 422
    assert (
        client.post("/api/live/start", json={"mode": "single_approach"}).status_code == 422
    )  # single approach needs a direction


def test_start_maps_busy_camera_to_409(client, monkeypatch) -> None:
    def boom(config: LiveConfig) -> None:
        raise RuntimeError("Another live camera is already running (session sess_x); stop it first.")

    monkeypatch.setattr(live_camera, "start", boom)
    response = client.post("/api/live/start", json={"source": "0"})
    assert response.status_code == 409
    assert "already running" in response.json()["detail"]


def test_start_maps_unopenable_camera_to_422(client, monkeypatch) -> None:
    def boom(config: LiveConfig) -> None:
        raise RuntimeError("Cannot open camera source '0'. Is the camera free?")

    monkeypatch.setattr(live_camera, "start", boom)
    response = client.post("/api/live/start", json={"source": "0"})
    assert response.status_code == 422
    assert "Cannot open camera" in response.json()["detail"]


def test_live_start_accepts_auto_imgsz(client, monkeypatch) -> None:
    """imgsz 0 means auto; the schema must accept it (HD cameras then use 1280)."""
    captured = {}

    class FakeCamera:
        session_id = "sess_fake"
        model_name = "traffic_yolov8n.pt"

        def snapshot(self):
            return {"session_id": self.session_id, "running": True, "error": None}

    def fake_start(config: LiveConfig):
        captured["imgsz"] = config.imgsz
        return FakeCamera()

    monkeypatch.setattr(live_camera, "start", fake_start)
    response = client.post("/api/live/start", json={"source": "0"})
    assert response.status_code == 201
    assert captured["imgsz"] == 0
