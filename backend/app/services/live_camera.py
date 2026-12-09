"""Live camera ingestion (webcam, phone camera or RTSP stream).

A live run is an ordinary session row (`traffic_sessions.params["live"] = true`) with
one measurement per `interval_seconds` (1 s by default), written while the camera runs.
That means the uploaded-video pages, the measurements API, the CSV download and the SQL
tables work unchanged — the camera simply never stops producing records until `/stop`.

A `source` is one of:
  0 / 1 / ...            local camera index (DirectShow on Windows: fast open)
  rtsp://…, http://…     network camera / phone app stream
  path/to/clip.mp4       a file replayed as a fake camera (loops), used by tests and
                         by demos where no camera is available

The thread keeps the newest annotated JPEG in memory for the preview endpoint and the
newest counters for the status endpoint; everything durable goes through the database.
"""
from __future__ import annotations

import logging
import math
import os
import threading
import time
from collections import Counter, deque
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from ..config import resolve_device, resolve_model_path
from ..crud import build_measurement, new_id
from ..db import session_scope
from ..models import TrafficSession, now_local
from .levels import DIRECTIONS, level_from_count, level_from_occupancy, max_level, summarize_record
from .video_analyzer import (
    MIN_TRACK_FRAMES,
    MOVED_FRACTION,
    VEHICLE_CLASSES,
    _Annotator,
    _Track,
    auto_imgsz,
    _tracked_boxes,
    default_zones,
    is_fine_tuned,
    track_displacement,
    vehicle_class_map,
)

log = logging.getLogger(__name__)

MAX_ELAPSED_S = 24 * 3600  # a live run is finalised after a day so a forgotten camera stops
PREVIEW_MIN_INTERVAL = 0.15  # seconds between preview JPEG encodes
RECENT_KEEP = 120  # per-second records kept in memory for the status endpoint


def parse_source(raw: str | int) -> int | str:
    """`"0"` -> camera index 0; a URL or an existing file stays a string."""
    if isinstance(raw, int):
        if raw < 0:
            raise ValueError("camera index must be >= 0")
        return raw
    text = str(raw).strip()
    if not text:
        raise ValueError("camera source is empty")
    if text.lstrip("-").isdigit():
        index = int(text)
        if index < 0:
            raise ValueError("camera index must be >= 0")
        return index
    if "://" in text or text.startswith(r"\\"):
        return text  # rtsp://…, http(s)://…, rtmp://…
    path = Path(text).expanduser()
    if path.is_file():
        return str(path)
    raise ValueError(
        f"Unknown camera source '{raw}'. Use a camera index (0), an rtsp:// or http:// stream URL, "
        "or the path of a video file to replay."
    )


def is_file_source(source: int | str) -> bool:
    return isinstance(source, str) and "://" not in source


def live_record(
    offset_seconds: float,
    started_at: datetime,
    counts: dict[str, int],
    densities: dict[str, str],
    occupancy: dict[str, float | None],
    class_counts: dict[str, int],
    line_crossings: int,
) -> dict[str, Any]:
    """One measurement dict in the same shape the video analyzer produces."""
    summary = summarize_record(counts, densities, occupancy)
    return {
        "timestamp": started_at + timedelta(seconds=offset_seconds),
        "offset_seconds": float(offset_seconds),
        "counts": counts,
        "densities": densities,
        "occupancy": occupancy,
        "overall_occupancy": summary["occupancy"],
        "class_counts": class_counts,
        "line_crossings": line_crossings,
        "total_vehicles": summary["total_vehicles"],
        "traffic_density": summary["traffic_density"],
        "congestion_status": summary["congestion_status"],
    }


@dataclass
class LiveConfig:
    source: str = "0"
    interval_seconds: float = 1.0
    conf: float = 0.30
    imgsz: int = 640
    mode: str = "intersection"
    direction: str | None = None
    count_line: float = 0.55

    def as_dict(self) -> dict[str, Any]:
        return {
            "source": self.source,
            "interval_seconds": self.interval_seconds,
            "conf": self.conf,
            "imgsz": self.imgsz,
            "mode": self.mode,
            "direction": self.direction,
            "count_line": self.count_line,
        }


class LiveCamera:
    """Reads one camera in a background thread and writes one row per interval."""

    def __init__(self, session_id: str, config: LiveConfig) -> None:
        self.session_id = session_id
        self.config = config
        self.started_at: datetime = now_local()
        self.model_name = resolve_model_path().name
        self.device = resolve_device()
        self.error: str | None = None
        self.running = False

        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self._cap: cv2.VideoCapture | None = None
        self._jpeg: bytes | None = None
        self._recent: deque[dict[str, Any]] = deque(maxlen=RECENT_KEEP)
        self._latest: dict[str, Any] = {}
        self._unique = 0
        self._crossings = 0
        self._frames = 0
        self._fps = 0.0
        self._inference_ms = 0.0
        self._elapsed = 0.0
        self._next_offset = 0.0
        self._emitted = 0
        self._fine_tuned = False
        self._width = 0
        self._height = 0
        self._imgsz = 0

    # -- lifecycle ---------------------------------------------------------
    def open(self) -> None:
        """Open the capture device now, so a bad source fails before the thread starts."""
        source = parse_source(self.config.source)
        if isinstance(source, int) and os.name == "nt":
            cap = cv2.VideoCapture(source, cv2.CAP_DSHOW)
        else:
            cap = cv2.VideoCapture(source)
        if not cap.isOpened():
            cap.release()
            raise RuntimeError(
                f"Cannot open camera source '{self.config.source}'. Is the camera free, "
                "and is the URL reachable?"
            )
        if is_file_source(source):
            fps = cap.get(cv2.CAP_PROP_FPS) or 0.0
            self._file_period = 1.0 / (fps if 1.0 < fps <= 120.0 else 25.0)
        else:
            self._file_period = 0.0
        cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        self._cap = cap

    def start(self) -> None:
        if self._cap is None:
            self.open()
        self.running = True
        self._thread = threading.Thread(target=self._run, name=f"live-{self.session_id}", daemon=True)
        self._thread.start()

    def stop(self, timeout: float = 8.0) -> dict[str, Any]:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=timeout)
        self.running = False
        return self.snapshot()

    # -- views -------------------------------------------------------------
    def jpeg(self) -> bytes | None:
        with self._lock:
            return self._jpeg

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            data = dict(self._latest)
            data.update(
                session_id=self.session_id,
                running=self.running,
                error=self.error,
                source=self.config.source,
                mode=self.config.mode,
                interval_seconds=self.config.interval_seconds,
                model_name=self.model_name,
                elapsed_s=round(self._elapsed, 1),
                frames=self._frames,
                fps=round(self._fps, 1),
                inference_ms=round(self._inference_ms, 2),
                unique_vehicles=self._unique,
                line_crossings=self._crossings,
                recent=list(self._recent)[-30:],
            )
            return data

    # -- worker ------------------------------------------------------------
    def _run(self) -> None:
        from ultralytics import YOLO  # deferred: heavy import

        cap = self._cap
        assert cap is not None
        tracks: dict[int, _Track] = {}
        try:
            width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)) or 640
            height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)) or 480
            model = YOLO(str(resolve_model_path()))
            self._fine_tuned = is_fine_tuned(model.names)
            class_map = vehicle_class_map(model.names)
            if not class_map:
                raise RuntimeError(f"{self.model_name} has no car/motorcycle/bus/truck classes")

            cfg = self.config
            zones_norm = default_zones(cfg.mode, cfg.direction)
            zone_px = {d: np.array([[x * width, y * height] for x, y in pts], np.float32)
                       for d, pts in zones_norm.items()}
            zone_area = {d: max(1.0, float(cv2.contourArea(p))) for d, p in zone_px.items()}
            imgsz = cfg.imgsz if cfg.imgsz and cfg.imgsz > 0 else auto_imgsz(width, height)
            self._imgsz = imgsz
            annotator = _Annotator(width, height, zone_px, cfg.count_line * height, self.model_name)

            t0: float | None = None  # set after the first inference (model warm-up excluded)
            last_preview = 0.0
            fps_win: list[tuple[float, int]] = []
            self._width, self._height = width, height

            while not self._stop.is_set():
                ok, frame = cap.read()
                if not ok:
                    if self._file_period:  # a replay file loops, a live stream just retries
                        cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                        continue
                    if self._stop.wait(0.2):
                        break
                    continue

                now = time.monotonic()
                warming = t0 is None
                elapsed = 0.0 if warming else now - t0
                self._elapsed = elapsed
                self._frames += 1
                if elapsed > MAX_ELAPSED_S:
                    log.warning("live session %s reached the %.0f h limit", self.session_id, MAX_ELAPSED_S / 3600)
                    break

                result = model.track(
                    frame, persist=True, tracker="bytetrack.yaml", conf=cfg.conf, iou=0.5,
                    imgsz=imgsz, device=self.device, verbose=False, classes=list(class_map),
                )[0]
                self._inference_ms = float(result.speed.get("inference") or 0.0)
                if warming:  # the first inference pays the CUDA/ONNX warm-up; time from here
                    t0 = time.monotonic()
                    now = t0
                    self.started_at = now_local()
                    last_preview = 0.0
                    fps_win = [(t0, self._frames)]
                    elapsed = 0.0

                detections = _tracked_boxes(result, class_map, width, height)
                frame_area = dict.fromkeys(zone_px, 0.0)
                counts = dict.fromkeys(zone_px, 0)
                class_counts = dict.fromkeys(VEHICLE_CLASSES, 0)
                for tid, cls, _conf, x1, y1, x2, y2 in detections:
                    bx, by = (x1 + x2) / 2, y2  # bottom-centre: where the vehicle meets the road
                    zone = next((d for d, p in zone_px.items()
                                 if cv2.pointPolygonTest(p, (bx, by), False) >= 0), None)
                    track = tracks.get(tid)
                    if track is None:
                        track = tracks[tid] = _Track(first_t=elapsed)
                    track.last_t = elapsed
                    track.frames += 1
                    track.votes[cls] += 1
                    track.positions.append((elapsed, bx, by, zone))
                    if track.last_y is not None and (track.last_y < cfg.count_line * height) != (by < cfg.count_line * height):
                        track.crossed = True
                    track.last_y = by
                    if track.frames >= MIN_TRACK_FRAMES:
                        class_counts[cls] = class_counts.get(cls, 0) + 1
                        if zone is not None:
                            track.zones.add(zone)
                            counts[zone] += 1
                            frame_area[zone] += (x2 - x1) * (y2 - y1)

                occupancy = {d: (round(min(1.0, frame_area[d] / zone_area[d]), 4) if d in zone_px else None)
                             for d in DIRECTIONS}
                densities = {d: (max_level(level_from_count(counts[d]), level_from_occupancy(occupancy[d]))
                                 if d in zone_px else "low") for d in DIRECTIONS}

                self._unique = sum(1 for tr in tracks.values() if tr.frames >= MIN_TRACK_FRAMES)
                self._crossings = sum(1 for tr in tracks.values()
                                      if tr.crossed and tr.frames >= MIN_TRACK_FRAMES)

                # one durable row per interval, even if the stream stalls around the boundary
                full_counts = {d: counts.get(d, 0) for d in DIRECTIONS}
                full_densities = {d: densities.get(d, "low") for d in DIRECTIONS}
                full_occupancy = {d: occupancy.get(d) for d in DIRECTIONS}
                full_classes = {c: class_counts.get(c, 0) for c in VEHICLE_CLASSES}
                while self._next_offset <= elapsed:
                    record = live_record(self._next_offset, self.started_at, full_counts, full_densities,
                                         full_occupancy, full_classes, self._crossings)
                    self._store(record)
                    self._next_offset += cfg.interval_seconds

                total = sum(full_counts.values())
                summary = summarize_record(full_counts, full_densities, full_occupancy)
                with self._lock:
                    self._latest = {
                        "offset_seconds": round(self._next_offset - cfg.interval_seconds, 1),
                        "timestamp": (self.started_at + timedelta(
                            seconds=self._next_offset - cfg.interval_seconds)).isoformat(),
                        "counts": dict(full_counts),
                        "total": total,
                        "class_counts": dict(full_classes),
                        "densities": dict(full_densities),
                        "occupancy": summary["occupancy"],
                        "congestion_status": summary["congestion_status"],
                        "traffic_density": summary["traffic_density"],
                        "width": width,
                        "height": height,
                    }

                if now - last_preview >= PREVIEW_MIN_INTERVAL:
                    last_preview = now
                    if fps_win and now - fps_win[0][0] >= 1.0:
                        d_frames = self._frames - fps_win[0][1]
                        self._fps = d_frames / max(1e-6, now - fps_win[0][0])
                        fps_win = [(now, self._frames)]
                    hud = [
                        f"LIVE  {self.started_at + timedelta(seconds=elapsed):%Y-%m-%d %H:%M:%S}  "
                        f"t={elapsed:6.1f}s  {self._fps:4.1f} fps",
                        "  ".join(f"{d[0].upper()} {counts[d]} {densities[d]}" for d in DIRECTIONS if d in zone_px),
                        f"in view {total}  unique {self._unique}  crossed {self._crossings}",
                        f"{self.model_name}  {self.config.source}",
                    ]
                    drawn = annotator.draw(frame.copy(), detections, counts, densities, hud)
                    ok, buf = cv2.imencode(".jpg", drawn, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
                    if ok:
                        with self._lock:
                            self._jpeg = buf.tobytes()

                if self._file_period:  # replay at native speed, like a camera would deliver
                    sleep_for = self._file_period - (time.monotonic() - now)
                    if sleep_for > 0:
                        self._stop.wait(sleep_for)
        except Exception as exc:  # keep the error for /status and fail the session
            log.exception("live session %s failed", self.session_id)
            self.error = f"{type(exc).__name__}: {exc}"
        finally:
            self.running = False
            cap.release()
            self._finalize(tracks)

    # -- persistence -------------------------------------------------------
    def _store(self, record: dict[str, Any]) -> None:
        try:
            with session_scope() as db:
                session = db.get(TrafficSession, self.session_id)
                if session is None:
                    self._stop.set()
                    return
                db.add(build_measurement(record, source_type="video_generated",
                                         offset_seconds=record["offset_seconds"],
                                         session_id=self.session_id))
            self._emitted += 1
            with self._lock:
                self._recent.append({
                    "offset_seconds": record["offset_seconds"],
                    "timestamp": record["timestamp"].isoformat(),
                    "total": int(sum(record["counts"].values())),
                    "counts": dict(record["counts"]),
                    "class_counts": dict(record["class_counts"]),
                    "congestion_status": summarize_record(
                        record["counts"], record["densities"], record["occupancy"])["congestion_status"],
                })
        except Exception:
            log.exception("live session %s could not store a measurement", self.session_id)

    def _finalize(self, tracks: dict[int, _Track]) -> None:
        valid = [tid for tid, tr in tracks.items() if tr.frames >= MIN_TRACK_FRAMES]
        cls_of = {tid: tracks[tid].votes.most_common(1)[0][0] for tid in valid}
        by_class = dict.fromkeys(VEHICLE_CLASSES, 0)
        for tid in valid:
            by_class[cls_of[tid]] += 1
        travel = {tid: track_displacement(tracks[tid].positions) for tid in valid}
        diagonal = math.hypot(self._width or 1, self._height or 1)
        moving = sum(1 for tid in valid if travel[tid] >= MOVED_FRACTION * diagonal)
        elapsed = max(self._elapsed, 1e-6)
        summary = {
            "live": True,
            "source": self.config.source,
            "total_unique_vehicles": len(valid),
            "moving_vehicles": moving,
            "stationary_vehicles": len(valid) - moving,
            "by_class": by_class,
            "by_direction": {d: sum(1 for tid in valid if d in tracks[tid].zones) for d in DIRECTIONS},
            "line_crossings": self._crossings,
            "avg_occupancy": None,
            "frames_processed": self._frames,
            "frame_count": self._frames,
            "frame_stride": 1,
            "processing_seconds": round(elapsed, 2),
            "processing_fps": round(self._frames / elapsed, 1),
            "avg_inference_ms": round(self._inference_ms, 2),
            "transcode_seconds": None,
            "video_fps": round(self._frames / elapsed, 1),
            "duration_s": round(elapsed, 2),
            "width": self._latest.get("width"),
            "height": self._latest.get("height"),
            "model_name": self.model_name,
            "fine_tuned": self._fine_tuned,
            "device": self.device,
            "conf": self.config.conf,
            "imgsz": self._imgsz,
            "intervals": self._emitted,
            "interval_seconds": self.config.interval_seconds,
            "zones": default_zones(self.config.mode, self.config.direction),
            "count_line": self.config.count_line,
            "min_track_frames": MIN_TRACK_FRAMES,
            "alerts_count": 0,  # live runs do not raise alerts; the counters are the signal source
            "alerts_enabled": False,
        }
        try:
            with session_scope() as db:
                session = db.get(TrafficSession, self.session_id)
                if session is None:
                    return
                session.status = "failed" if self.error else "completed"
                session.progress = 100.0
                session.error = self.error
                session.end_time = now_local()
                session.summary = summary
        except Exception:
            log.exception("live session %s could not be finalised", self.session_id)


# ---------------------------------------------------------------------------
# Registry: one live camera per session id, at most one camera running at a time
# ---------------------------------------------------------------------------
_LIVE: dict[str, LiveCamera] = {}
_REGISTRY_LOCK = threading.RLock()


def running_session() -> str | None:
    with _REGISTRY_LOCK:
        for session_id, cam in _LIVE.items():
            if cam.running:
                return session_id
    return None


def get(session_id: str) -> LiveCamera | None:
    with _REGISTRY_LOCK:
        return _LIVE.get(session_id)


def start(config: LiveConfig, model_name: str | None = None) -> LiveCamera:
    """Create the session row and start the camera thread. Raises if a camera is busy."""
    parse_source(config.source)  # validate before touching the database
    session_id = new_id("sess")
    camera = LiveCamera(session_id, config)
    if model_name:
        camera.model_name = model_name
    with _REGISTRY_LOCK:
        busy = running_session()
        if busy:
            raise RuntimeError(f"Another live camera is already running (session {busy}); stop it first.")
        camera.open()  # fail fast on a wrong index / unreachable stream
        with session_scope() as db:
            db.add(TrafficSession(
                session_id=session_id,
                video_name=f"live:{config.source}",
                status="processing",
                progress=0.0,
                mode=config.mode,
                direction=config.direction,
                interval_seconds=config.interval_seconds,
                model_name=camera.model_name,
                recording_start=camera.started_at,
                start_time=camera.started_at,
                params={**config.as_dict(), "live": True, "device": camera.device},
            ))
        camera.start()
        _LIVE[session_id] = camera
    log.info("live session %s started from source %s", session_id, config.source)
    return camera


def stop(session_id: str) -> dict[str, Any] | None:
    camera = get(session_id)
    if camera is None:
        return None
    camera.stop()
    with _REGISTRY_LOCK:
        _LIVE.pop(session_id, None)
    return camera.snapshot()
