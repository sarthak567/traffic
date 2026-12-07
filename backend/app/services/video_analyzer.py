"""Video monitoring pipeline (spec §3): YOLOv8 detection + ByteTrack tracking -> per-interval records.

For every processed frame the detector finds vehicles, ByteTrack gives each one
a persistent ID, and the bottom-centre of the box (where the vehicle touches the
road) decides which approach zone it is in. Per measurement interval we count
unique IDs per zone, average the zone occupancy and derive density levels.

This module touches no database: `analyze_video` returns plain data plus files
in `out_dir`; the job runner (services/jobs.py) stores them.
"""
from __future__ import annotations

import math
import re
import subprocess
import time
from collections import Counter, defaultdict
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import cv2
import imageio_ffmpeg
import numpy as np

from .levels import DIRECTIONS, level_from_count, level_from_occupancy, max_level, summarize_record

VEHICLE_CLASSES: tuple[str, ...] = ("car", "motorcycle", "bus", "truck")
VIDEO_EXTENSIONS = {".mp4", ".avi", ".mov", ".mkv", ".webm"}
MIN_TRACK_FRAMES = 3  # tracks seen in fewer processed frames are flicker, not vehicles
STOP_SECONDS = 10.0  # stopped-vehicle alert: stationary this long...
STOP_MOVE_FRACTION = 0.015  # ...moving less than this fraction of the frame diagonal
STOP_END_MARGIN_S = 2.0  # ...and detected at least this long before the video ends
MOVED_FRACTION = 0.03  # a track that covered this much of the frame drove through the scene;
                       # parked cars and false positives on fixed objects stay well below it

# BGR colours.
CLASS_COLORS = {"car": (240, 176, 0), "motorcycle": (0, 200, 255), "bus": (80, 220, 60), "truck": (60, 60, 240)}
ZONE_COLORS = {"north": (255, 140, 60), "south": (90, 200, 90), "east": (40, 170, 255), "west": (210, 90, 220)}
LEVEL_COLORS = {"low": (90, 220, 90), "medium": (0, 200, 255), "high": (60, 60, 255)}

ProgressFn = Callable[[float], None]


@dataclass
class AnalysisParams:
    video_path: Path
    recording_start: datetime
    mode: str = "intersection"  # intersection | single_approach
    direction: str | None = None  # required for single_approach
    interval_seconds: float = 5.0
    conf: float = 0.30
    imgsz: int = 640
    frame_stride: int = 1
    zones: dict[str, list[list[float]]] | None = None  # normalized polygons
    count_line: float = 0.55  # normalized y of the counting line


@dataclass
class AnalysisResult:
    measurements: list[dict[str, Any]]
    alerts: list[dict[str, Any]]
    summary: dict[str, Any]
    annotated_path: Path  # H.264 mp4
    thumbnail: bytes  # JPEG
    playable_path: Path | None  # H.264 copy of the original when it is not browser-playable


@dataclass
class _Track:
    first_t: float
    last_t: float = 0.0
    frames: int = 0
    votes: Counter[str] = field(default_factory=Counter)
    zones: set[str] = field(default_factory=set)
    positions: list[tuple[float, float, float, str | None]] = field(default_factory=list)  # t, x, y, zone
    last_y: float | None = None
    crossed: bool = False


@dataclass
class _Interval:
    frames: int = 0
    zone_ids: dict[str, set[int]] = field(default_factory=lambda: defaultdict(set))
    all_ids: set[int] = field(default_factory=set)
    crossings: set[int] = field(default_factory=set)
    occ_sum: dict[str, float] = field(default_factory=lambda: defaultdict(float))


# ---------------------------------------------------------------------------
# Zones and model helpers
# ---------------------------------------------------------------------------


def default_zones(mode: str, direction: str | None) -> dict[str, list[list[float]]]:
    """Intersection: the two diagonals split the frame into N (top), S, E (right), W triangles.
    Single approach: the whole frame belongs to the chosen direction."""
    if mode == "single_approach":
        if direction not in DIRECTIONS:
            raise ValueError("single_approach mode requires direction north|south|east|west")
        return {direction: [[0, 0], [1, 0], [1, 1], [0, 1]]}
    centre = [0.5, 0.5]
    return {
        "north": [[0, 0], [1, 0], centre],
        "south": [[0, 1], [1, 1], centre],
        "west": [[0, 0], [0, 1], centre],
        "east": [[1, 0], [1, 1], centre],
    }


def validate_zones(raw: Any) -> dict[str, list[list[float]]]:
    """Check a user zone mapping {direction: [[x, y], ...]} with normalized coordinates."""
    if not isinstance(raw, Mapping) or not raw:
        raise ValueError("zones must be a non-empty object like {\"north\": [[x,y],...]}")
    zones: dict[str, list[list[float]]] = {}
    for key, points in raw.items():
        d = str(key).lower()
        if d not in DIRECTIONS:
            raise ValueError(f"Unknown zone direction '{key}'")
        if not isinstance(points, list) or len(points) < 3:
            raise ValueError(f"Zone '{d}' needs at least 3 points")
        poly = []
        for point in points:
            if not isinstance(point, (list, tuple)) or len(point) != 2:
                raise ValueError(f"Zone '{d}' points must be [x, y] pairs")
            x, y = float(point[0]), float(point[1])
            if not (0 <= x <= 1 and 0 <= y <= 1):
                raise ValueError(f"Zone '{d}' coordinates must be normalized to 0..1")
            poly.append([x, y])
        zones[d] = poly
    return zones


def auto_imgsz(width: int, height: int = 0) -> int:
    """Inference size for a frame.

    Vehicles in a 640-wide clip are ~40 px, which is what the model was trained on.
    A 1280x720 drone shot makes them ~20 px, so YOLO has to see the frame at 1280 to
    find them: measured on a 720p intersection clip, one frame gives 2 detections at
    640 and 9-10 at 1280. Small frames therefore stay at 640 and HD frames get 1280.
    """
    longest = max(width or 0, height or 0)
    if longest <= 960:
        return 640
    if longest <= 1920:
        return 1280
    return 1600


def vehicle_class_map(names: Mapping[int, str]) -> dict[int, str]:
    """Detector class id -> our class name. Works for the fine-tuned 4-class model
    ({0: car, 1: motorcycle, 2: bus, 3: truck}) and COCO ({2: car, 3: motorcycle, 5: bus, 7: truck})."""
    return {int(i): str(n) for i, n in names.items() if str(n) in VEHICLE_CLASSES}


def is_fine_tuned(names: Mapping[int, str]) -> bool:
    return sorted(str(n) for n in names.values()) == sorted(VEHICLE_CLASSES)


# ---------------------------------------------------------------------------
# ffmpeg helpers
# ---------------------------------------------------------------------------


def probe_video(path: Path) -> tuple[str | None, str | None]:
    """(codec, pixel format) of the first video stream, parsed from `ffmpeg -i` output."""
    proc = subprocess.run(
        [imageio_ffmpeg.get_ffmpeg_exe(), "-hide_banner", "-i", str(path)],
        capture_output=True, text=True, errors="replace",
    )
    match = re.search(r"Stream #\S+.*?Video: (\w+)[^,]*,\s*(\w+)", proc.stderr)
    return (match.group(1), match.group(2)) if match else (None, None)


def is_browser_playable(path: Path) -> bool:
    codec, pix_fmt = probe_video(path)
    return path.suffix.lower() in {".mp4", ".m4v"} and codec == "h264" and pix_fmt in {"yuv420p", "yuvj420p"}


def transcode_h264(src: Path, dst: Path, keep_audio: bool = False) -> None:
    """Re-encode to browser-friendly H.264 (yuv420p, even dimensions, moov atom first)."""
    cmd = [
        imageio_ffmpeg.get_ffmpeg_exe(), "-y", "-loglevel", "error", "-i", str(src),
        "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
    ]
    cmd += ["-c:a", "aac", "-b:a", "128k"] if keep_audio else ["-an"]
    proc = subprocess.run([*cmd, str(dst)], capture_output=True, text=True, errors="replace")
    if proc.returncode != 0 or not dst.exists():
        raise RuntimeError(f"ffmpeg transcode failed: {proc.stderr.strip()[-500:]}")


# ---------------------------------------------------------------------------
# Drawing
# ---------------------------------------------------------------------------


class _Annotator:
    def __init__(self, width: int, height: int, zone_px: dict[str, np.ndarray], line_y: float, model_name: str):
        self.w, self.h = width, height
        self.line_y = int(round(line_y))
        self.model_name = model_name
        self.scale = max(0.4, min(1.2, width / 1600))
        self.thick = 1 if width < 1280 else 2
        self.polys = {d: p.astype(np.int32) for d, p in zone_px.items()}
        # Static translucent zone layer, blended into every frame.
        self.layer = np.zeros((height, width, 3), np.uint8)
        self.mask = np.zeros((height, width), np.uint8)
        for d, poly in self.polys.items():
            cv2.fillPoly(self.layer, [poly], ZONE_COLORS[d])
            cv2.fillPoly(self.mask, [poly], 255)
        self.full_cover = bool(self.mask.all())  # default intersection zones tile the whole frame
        self.label_pos = {}
        for d, poly in self.polys.items():
            m = cv2.moments(poly)
            big = cv2.contourArea(poly) > 0.5 * width * height
            if big or not m["m00"]:
                self.label_pos[d] = (int(width * 0.72), int(height * 0.08))
            else:
                self.label_pos[d] = (int(m["m10"] / m["m00"]) - 40, int(m["m01"] / m["m00"]))

    def _text(self, img: np.ndarray, text: str, org: tuple[int, int], color: tuple[int, int, int],
              bg: tuple[int, int, int] | None = (0, 0, 0), scale: float | None = None) -> None:
        s = scale or self.scale
        (tw, th), base = cv2.getTextSize(text, cv2.FONT_HERSHEY_SIMPLEX, s, self.thick)
        x, y = org
        if bg is not None:
            cv2.rectangle(img, (x - 2, y - th - 3), (x + tw + 2, y + base), bg, -1)
        cv2.putText(img, text, (x, y), cv2.FONT_HERSHEY_SIMPLEX, s, color, self.thick, cv2.LINE_AA)

    def draw(self, frame: np.ndarray, detections: list[tuple[int, str, float, float, float, float, float]],
             live: dict[str, int], levels: dict[str, str], hud: list[str]) -> np.ndarray:
        blended = cv2.addWeighted(frame, 0.82, self.layer, 0.18, 0)
        frame = blended if self.full_cover else np.where(self.mask[..., None] > 0, blended, frame)
        for d, poly in self.polys.items():
            cv2.polylines(frame, [poly], True, ZONE_COLORS[d], self.thick, cv2.LINE_AA)
            self._text(frame, f"{d[0].upper()}: {live.get(d, 0)} ({levels.get(d, 'low')})", self.label_pos[d],
                       (255, 255, 255), bg=ZONE_COLORS[d])
        cv2.line(frame, (0, self.line_y), (self.w, self.line_y), (0, 255, 255), max(2, self.thick), cv2.LINE_AA)
        for tid, cls, conf, x1, y1, x2, y2 in detections:
            color = CLASS_COLORS[cls]
            p1, p2 = (int(x1), int(y1)), (int(x2), int(y2))
            cv2.rectangle(frame, p1, p2, color, max(2, self.thick), cv2.LINE_AA)
            cv2.circle(frame, (int((x1 + x2) / 2), int(y2)), 3, color, -1)
            self._text(frame, f"#{tid} {cls} {conf:.2f}", (p1[0], max(12, p1[1] - 4)), (0, 0, 0), bg=color,
                       scale=self.scale * 0.85)
        # HUD panel (top-left).
        line_h = int(26 * self.scale / 0.6)
        panel_w = int(max(cv2.getTextSize(t, cv2.FONT_HERSHEY_SIMPLEX, self.scale, self.thick)[0][0] for t in hud)) + 16
        roi = frame[0:line_h * len(hud) + 10, 0:min(self.w, panel_w)]
        roi[:] = (roi * 0.35).astype(np.uint8)
        for i, text in enumerate(hud):
            self._text(frame, text, (8, line_h * (i + 1)), (255, 255, 255), bg=None)
        return frame


# ---------------------------------------------------------------------------
# Main pipeline
# ---------------------------------------------------------------------------


def analyze_video(
    params: AnalysisParams,
    out_dir: Path,
    model_path: Path,
    device: str,
    progress: ProgressFn | None = None,
) -> AnalysisResult:
    from ultralytics import YOLO  # deferred: heavy import

    out_dir.mkdir(parents=True, exist_ok=True)
    cap = cv2.VideoCapture(str(params.video_path))
    if not cap.isOpened():
        raise ValueError(f"Cannot open video {params.video_path.name}")
    fps = cap.get(cv2.CAP_PROP_FPS) or 0.0
    fps = fps if 1.0 < fps <= 240.0 else 25.0
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    width, height = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    stride = max(1, params.frame_stride)
    interval = params.interval_seconds
    imgsz = params.imgsz if params.imgsz and params.imgsz > 0 else auto_imgsz(width, height)

    zones_norm = params.zones or default_zones(params.mode, params.direction)
    zone_px = {d: np.array([[x * width, y * height] for x, y in pts], np.float32) for d, pts in zones_norm.items()}
    zone_area = {d: max(1.0, float(cv2.contourArea(p))) for d, p in zone_px.items()}
    line_y = params.count_line * height

    model = YOLO(str(model_path))  # fresh model => fresh ByteTrack state for this video
    class_map = vehicle_class_map(model.names)
    if not class_map:
        raise ValueError(f"Model {model_path.name} has no car/motorcycle/bus/truck classes")
    annotator = _Annotator(width, height, zone_px, line_y, model_path.name)

    raw_video = out_dir / "annotated_raw.mp4"
    writer = cv2.VideoWriter(str(raw_video), cv2.VideoWriter_fourcc(*"mp4v"), fps / stride, (width, height))
    if not writer.isOpened():
        raise RuntimeError("OpenCV could not open the mp4v video writer")

    tracks: dict[int, _Track] = {}
    intervals: dict[int, _Interval] = {}
    inference_ms: list[float] = []
    thumbnail, thumb_score = b"", -1
    frame_idx, processed = -1, 0
    started = time.perf_counter()
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            frame_idx += 1
            if frame_idx % stride:
                continue
            t = frame_idx / fps
            acc = intervals.setdefault(int(t // interval), _Interval())
            result = model.track(
                frame, persist=True, tracker="bytetrack.yaml", conf=params.conf, iou=0.5,
                imgsz=imgsz, device=device, verbose=False, classes=list(class_map),
            )[0]
            inference_ms.append(float(result.speed.get("inference") or 0.0))

            detections = _tracked_boxes(result, class_map, width, height)
            frame_area = dict.fromkeys(zone_px, 0.0)
            for tid, cls, _conf, x1, y1, x2, y2 in detections:
                bx, by = (x1 + x2) / 2, y2  # bottom-centre: where the vehicle meets the road
                zone = next((d for d, p in zone_px.items() if cv2.pointPolygonTest(p, (bx, by), False) >= 0), None)
                track = tracks.get(tid)
                if track is None:
                    track = tracks[tid] = _Track(first_t=t)
                track.last_t = t
                track.frames += 1
                track.votes[cls] += 1
                track.positions.append((t, bx, by, zone))
                if track.last_y is not None and (track.last_y < line_y) != (by < line_y):
                    track.crossed = True
                    acc.crossings.add(tid)
                track.last_y = by
                acc.all_ids.add(tid)
                if zone is not None:
                    track.zones.add(zone)
                    acc.zone_ids[zone].add(tid)
                    frame_area[zone] += (x2 - x1) * (y2 - y1)
            acc.frames += 1
            frame_occ = {d: min(1.0, frame_area[d] / zone_area[d]) for d in zone_px}
            for d in zone_px:
                acc.occ_sum[d] += frame_occ[d]

            live = {d: sum(1 for i in acc.zone_ids[d] if tracks[i].frames >= MIN_TRACK_FRAMES) for d in zone_px}
            levels = {d: max_level(level_from_count(live[d]), level_from_occupancy(frame_occ[d])) for d in zone_px}
            unique = sum(1 for tr in tracks.values() if tr.frames >= MIN_TRACK_FRAMES)
            crossed = sum(1 for tr in tracks.values() if tr.crossed and tr.frames >= MIN_TRACK_FRAMES)
            stamp = params.recording_start + timedelta(seconds=t)
            hud = [
                f"{stamp:%Y-%m-%d %H:%M:%S}  t={t:5.1f}s",
                "  ".join(f"{d[0].upper()} {live[d]} {levels[d]}" for d in DIRECTIONS if d in zone_px),
                f"in view {len(detections)}  unique {unique}  crossed {crossed}",
                f"{model_path.name}  frame {frame_idx + 1}" + (f"/{total_frames}" if total_frames else ""),
            ]
            frame = annotator.draw(frame, detections, live, levels, hud)
            writer.write(frame)
            processed += 1
            if len(detections) > thumb_score:  # thumbnail = the busiest annotated frame
                thumb_score = len(detections)
                thumbnail = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 85])[1].tobytes()
            if progress and total_frames:
                progress(min(1.0, (frame_idx + 1) / total_frames))
    finally:
        cap.release()
        writer.release()
    processing_seconds = time.perf_counter() - started
    if processed == 0:
        raise ValueError("The video contains no readable frames")
    duration_s = (frame_idx + 1) / fps

    transcode_started = time.perf_counter()
    annotated = out_dir / "annotated.mp4"
    transcode_h264(raw_video, annotated)
    raw_video.unlink(missing_ok=True)
    playable = None
    if not is_browser_playable(params.video_path):
        playable = out_dir / "playable.mp4"
        transcode_h264(params.video_path, playable, keep_audio=True)
    transcode_seconds = time.perf_counter() - transcode_started

    valid = {tid for tid, tr in tracks.items() if tr.frames >= MIN_TRACK_FRAMES}
    cls_of = {tid: tracks[tid].votes.most_common(1)[0][0] for tid in valid}  # majority vote
    travel = {tid: track_displacement(tracks[tid].positions) for tid in valid}
    moving_threshold = MOVED_FRACTION * math.hypot(width, height)
    moving = {tid for tid in valid if travel[tid] >= moving_threshold}
    measurements = _measurements(params, intervals, zone_px, valid, cls_of)
    alerts = _alerts(params, measurements, zone_px, tracks, valid, cls_of, width, height, duration_s)

    by_class = dict.fromkeys(VEHICLE_CLASSES, 0)
    for tid in valid:
        by_class[cls_of[tid]] += 1
    peak = max(measurements, key=lambda m: sum(m["counts"].values()))
    occupancies = [m["overall_occupancy"] for m in measurements if m["overall_occupancy"] is not None]
    summary = {
        "total_unique_vehicles": len(valid),
        "moving_vehicles": len(moving),
        "stationary_vehicles": len(valid) - len(moving),
        "by_class": by_class,
        "by_direction": {d: sum(1 for tid in valid if d in tracks[tid].zones) for d in DIRECTIONS},
        "line_crossings": sum(1 for tid in valid if tracks[tid].crossed),
        "peak_interval": {
            "timestamp": peak["timestamp"].isoformat(),
            "offset_seconds": peak["offset_seconds"],
            "total": sum(peak["counts"].values()),
        },
        "avg_occupancy": round(sum(occupancies) / len(occupancies), 4) if occupancies else None,
        "frames_processed": processed,
        "frame_count": frame_idx + 1,
        "frame_stride": stride,
        "processing_seconds": round(processing_seconds, 2),
        "processing_fps": round(processed / processing_seconds, 2) if processing_seconds > 0 else None,
        "avg_inference_ms": round(sum(inference_ms) / len(inference_ms), 2),
        "transcode_seconds": round(transcode_seconds, 2),
        "video_fps": round(fps, 3),
        "duration_s": round(duration_s, 2),
        "width": width,
        "height": height,
        "model_name": model_path.name,
        "fine_tuned": is_fine_tuned(model.names),
        "device": device,
        "conf": params.conf,
        "imgsz": imgsz,
        "intervals": len(measurements),
        "interval_seconds": interval,
        "zones": zones_norm,
        "count_line": params.count_line,
        "min_track_frames": MIN_TRACK_FRAMES,
        "alerts_count": len(alerts),
    }
    return AnalysisResult(measurements, alerts, summary, annotated, thumbnail, playable)


def _tracked_boxes(result: Any, class_map: dict[int, str], width: int, height: int
                   ) -> list[tuple[int, str, float, float, float, float, float]]:
    """(track id, class, conf, x1, y1, x2, y2) for boxes that carry a track id, clipped to the frame."""
    boxes = result.boxes
    if boxes is None or boxes.id is None or len(boxes) == 0:
        return []
    xyxy = boxes.xyxy.cpu().numpy()
    ids = boxes.id.int().cpu().tolist()
    classes = boxes.cls.int().cpu().tolist()
    confs = boxes.conf.cpu().tolist()
    out = []
    for (x1, y1, x2, y2), tid, c, conf in zip(xyxy, ids, classes, confs):
        if c not in class_map:
            continue
        x1, x2 = float(np.clip(x1, 0, width - 1)), float(np.clip(x2, 0, width - 1))
        y1, y2 = float(np.clip(y1, 0, height - 1)), float(np.clip(y2, 0, height - 1))
        out.append((int(tid), class_map[c], float(conf), x1, y1, x2, y2))
    return out


def _measurements(params: AnalysisParams, intervals: dict[int, _Interval], zone_px: dict[str, np.ndarray],
                  valid: set[int], cls_of: dict[int, str]) -> list[dict[str, Any]]:
    out = []
    for k in range(max(intervals) + 1):
        acc = intervals.get(k) or _Interval()
        counts: dict[str, int] = {}
        occupancy: dict[str, float | None] = {}
        densities: dict[str, str] = {}
        for d in DIRECTIONS:
            if d in zone_px:
                counts[d] = len(acc.zone_ids[d] & valid)
                occupancy[d] = round(acc.occ_sum[d] / acc.frames, 4) if acc.frames else 0.0
                densities[d] = max_level(level_from_count(counts[d]), level_from_occupancy(occupancy[d]))
            else:
                counts[d], occupancy[d], densities[d] = 0, None, "low"
        class_counts = dict.fromkeys(VEHICLE_CLASSES, 0)
        for tid in acc.all_ids & valid:
            class_counts[cls_of[tid]] += 1
        summary = summarize_record(counts, densities, occupancy)
        out.append({
            "timestamp": params.recording_start + timedelta(seconds=k * params.interval_seconds),
            "offset_seconds": float(k * params.interval_seconds),
            "counts": counts,
            "densities": densities,
            "occupancy": occupancy,
            "overall_occupancy": summary["occupancy"],
            "class_counts": class_counts,
            "line_crossings": len(acc.crossings & valid),
        })
    return out


def _alerts(params: AnalysisParams, measurements: list[dict[str, Any]], zone_px: dict[str, np.ndarray],
            tracks: dict[int, _Track], valid: set[int], cls_of: dict[int, str],
            width: int, height: int, duration_s: float) -> list[dict[str, Any]]:
    alerts: list[dict[str, Any]] = []

    def add(offset: float, alert_type: str, severity: str, message: str,
            direction: str | None = None, track_id: int | None = None) -> None:
        alerts.append({
            "timestamp": params.recording_start + timedelta(seconds=offset), "offset_seconds": round(offset, 2),
            "alert_type": alert_type, "severity": severity, "direction": direction, "track_id": track_id,
            "message": message,
        })

    run_length = dict.fromkeys(DIRECTIONS, 0)
    for m in measurements:
        clock = f"{m['timestamp']:%H:%M:%S}"
        for d in zone_px:
            if m["densities"][d] != "high":
                run_length[d] = 0
                continue
            run_length[d] += 1
            occ = m["occupancy"][d] or 0.0
            add(m["offset_seconds"], "high_density", "warning",
                f"{d.capitalize()} approach density high at {clock}: {m['counts'][d]} vehicles, "
                f"{occ * 100:.0f}% zone occupancy", d)
            if run_length[d] == 2:
                add(m["offset_seconds"], "congestion", "critical",
                    f"{d.capitalize()} approach congested: high density for 2 consecutive intervals "
                    f"(since {m['timestamp'] - timedelta(seconds=params.interval_seconds):%H:%M:%S})", d)

    threshold = STOP_MOVE_FRACTION * math.hypot(width, height)
    for tid in sorted(valid):
        pos = tracks[tid].positions
        found = _stationary_since(pos, threshold)
        if found is None:
            continue
        start_index, t_alert = found
        if t_alert > duration_s - STOP_END_MARGIN_S:
            continue
        if track_displacement(pos[:start_index + 1]) < threshold:
            continue  # parked from the start: a vehicle standing still, not an incident
        zone = pos[start_index][3]
        where = f"on the {zone} approach" if zone else "in view"
        add(t_alert, "stopped_vehicle", "info",
            f"Vehicle #{tid} ({cls_of[tid]}) has not moved for {STOP_SECONDS:.0f} s {where}", zone, tid)
    alerts.sort(key=lambda a: (a["offset_seconds"], a["alert_type"]))
    return alerts


def track_displacement(positions: list[tuple[float, float, float, str | None]]) -> float:
    """Diagonal of the bounding box of the track's bottom-centre points, in pixels.

    A parked car or a false positive on a fixed object stays near zero; a vehicle
    driving through the scene covers a large part of the frame.
    """
    if len(positions) < 2:
        return 0.0
    xs = [p[1] for p in positions]
    ys = [p[2] for p in positions]
    return math.hypot(max(xs) - min(xs), max(ys) - min(ys))


def _stationary_since(positions: list[tuple[float, float, float, str | None]], threshold: float
                      ) -> tuple[int, float] | None:
    """First (start index, alert time) where the track stays within `threshold` px of a point for STOP_SECONDS."""
    for i, (ti, xi, yi, _) in enumerate(positions):
        if positions[-1][0] - ti < STOP_SECONDS:
            return None
        for tj, xj, yj, _ in positions[i + 1:]:
            if math.hypot(xj - xi, yj - yi) >= threshold:
                break
            if tj - ti >= STOP_SECONDS:
                return i, tj
    return None
