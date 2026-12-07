"""Pure-function tests for the video analyzer (zones, class maps, measurements, alerts)."""
from __future__ import annotations

from datetime import datetime
from pathlib import Path

import numpy as np
import pytest

from backend.app.services.video_analyzer import (
    AnalysisParams,
    _Interval,
    _alerts,
    _measurements,
    _Track,
    default_zones,
    is_fine_tuned,
    track_displacement,
    validate_zones,
    vehicle_class_map,
)

FRAME = (960, 540)
ZONE = np.array([[0, 0], [960, 0], [960, 540], [0, 540]], np.float32)


def params(**overrides) -> AnalysisParams:
    base = dict(video_path=Path("clip.mp4"), recording_start=datetime(2026, 1, 1, 10, 0, 0),
                interval_seconds=5.0)
    base.update(overrides)
    return AnalysisParams(**base)


# ---- geometry ---------------------------------------------------------------


def test_track_displacement_is_box_diagonal_in_pixels():
    assert track_displacement([]) == 0.0
    assert track_displacement([(0.0, 10.0, 10.0, None)]) == 0.0
    assert track_displacement([(0.0, 0.0, 0.0, None), (1.0, 3.0, 4.0, None)]) == pytest.approx(5.0)


def test_default_zones_split_the_frame_into_four_triangles():
    zones = default_zones("intersection", None)
    assert set(zones) == {"north", "south", "east", "west"}
    for poly in zones.values():
        assert len(poly) == 3 and [0.5, 0.5] in poly


def test_default_zones_single_approach_is_the_whole_frame():
    zones = default_zones("single_approach", "east")
    assert list(zones) == ["east"]
    assert zones["east"] == [[0, 0], [1, 0], [1, 1], [0, 1]]


def test_default_zones_single_approach_needs_a_direction():
    with pytest.raises(ValueError):
        default_zones("single_approach", None)


def test_validate_zones_accepts_normalized_polygons_and_rejects_bad_input():
    assert validate_zones({"North": [[0, 0], [1, 0], [0.5, 0.5]]}) == {
        "north": [[0.0, 0.0], [1.0, 0.0], [0.5, 0.5]]
    }
    for bad in (
        {},
        {"up": [[0, 0], [1, 0], [1, 1]]},
        {"north": [[0, 0], [1, 1]]},
        {"north": [[0, 0], [1, 0], [1.5, 1]]},
        {"north": [[0, 0], [1, 0], [1, "x"]]},
        "north",
    ):
        with pytest.raises(ValueError):
            validate_zones(bad)


# ---- detector class mapping -------------------------------------------------


def test_class_map_fine_tuned_and_coco():
    tuned = {0: "car", 1: "motorcycle", 2: "bus", 3: "truck"}
    assert vehicle_class_map(tuned) == tuned
    assert is_fine_tuned(tuned)
    coco = {2: "car", 3: "motorcycle", 5: "bus", 7: "truck", 0: "person", 9: "traffic light"}
    assert vehicle_class_map(coco) == {2: "car", 3: "motorcycle", 5: "bus", 7: "truck"}
    assert not is_fine_tuned(coco)


# ---- per-interval measurements ---------------------------------------------


def test_measurements_count_only_confirmed_tracks_and_average_occupancy():
    interval = _Interval(frames=4)
    interval.zone_ids["north"].update({1, 2, 99})  # 99 is a rejected 1-frame flicker
    interval.all_ids.update({1, 2})
    interval.crossings.update({2})
    interval.occ_sum["north"] = 0.8
    result = _measurements(params(), {0: interval}, {"north": ZONE}, {1, 2}, {1: "car", 2: "bus"})
    assert len(result) == 1
    record = result[0]
    assert record["counts"] == {"north": 2, "south": 0, "east": 0, "west": 0}
    assert record["occupancy"]["north"] == pytest.approx(0.2)
    assert record["occupancy"]["south"] is None  # no zone for that direction
    assert record["class_counts"] == {"car": 1, "motorcycle": 0, "bus": 1, "truck": 0}
    assert record["line_crossings"] == 1
    assert record["timestamp"] == datetime(2026, 1, 1, 10, 0, 0)
    assert record["densities"]["north"] in {"low", "medium", "high"}


def test_measurements_keep_empty_intervals_between_records():
    first = _Interval(frames=2)
    first.zone_ids["east"].add(5)
    last = _Interval(frames=2)
    last.zone_ids["east"].add(6)
    result = _measurements(params(), {0: first, 2: last}, {"east": ZONE}, {5, 6}, {5: "car", 6: "truck"})
    assert [r["counts"]["east"] for r in result] == [1, 0, 1]
    assert result[1]["offset_seconds"] == 5.0


# ---- alerts -----------------------------------------------------------------


def stationary_track(track_id: int, points: list[tuple[float, float, float]]) -> _Track:
    track = _Track(first_t=points[0][0])
    track.positions = [(t, x, y, "north") for t, x, y in points]
    track.frames = len(points)
    track.zones.add("north")
    return track


def test_stopped_vehicle_alert_only_after_the_vehicle_has_moved():
    parked = stationary_track(1, [(0, 100, 100), (6, 100, 100), (14, 101, 100), (20, 101, 100)])
    drove_then_stopped = stationary_track(2, [(0, 20, 20), (4, 200, 200), (10, 200, 200), (20, 201, 200)])
    alerts = _alerts(params(), [], {"north": ZONE}, {1: parked, 2: drove_then_stopped}, {1, 2},
                     {1: "car", 2: "truck"}, *FRAME, 30.0)
    stopped = [a for a in alerts if a["alert_type"] == "stopped_vehicle"]
    assert [a["track_id"] for a in stopped] == [2]
    assert stopped[0]["severity"] == "info"
    assert "not moved" in stopped[0]["message"]


def test_no_stopped_alert_when_the_video_ends_too_soon():
    # Stationary from t=4 s onwards, but the 10 s mark is reached only 2 s before the end.
    late = stationary_track(3, [(0, 20, 20), (4, 200, 200), (17, 200, 200)])
    alerts = _alerts(params(), [], {"north": ZONE}, {3: late}, {3}, {3: "car"}, *FRAME, 18.0)
    assert not [a for a in alerts if a["alert_type"] == "stopped_vehicle"]


def test_high_density_and_congestion_alerts_follow_the_interval_records():
    measurements = [
        {"timestamp": datetime(2026, 1, 1, 10, 0, 0), "offset_seconds": 0.0, "counts": {"north": 42},
         "densities": {"north": "high"}, "occupancy": {"north": 0.4}},
        {"timestamp": datetime(2026, 1, 1, 10, 0, 5), "offset_seconds": 5.0, "counts": {"north": 40},
         "densities": {"north": "high"}, "occupancy": {"north": 0.35}},
        {"timestamp": datetime(2026, 1, 1, 10, 0, 10), "offset_seconds": 10.0, "counts": {"north": 3},
         "densities": {"north": "low"}, "occupancy": {"north": 0.05}},
    ]
    alerts = _alerts(params(), measurements, {"north": ZONE}, {}, set(), {}, *FRAME, 15.0)
    kinds = [a["alert_type"] for a in alerts]
    assert kinds.count("high_density") == 2
    assert kinds.count("congestion") == 1
    congestion = next(a for a in alerts if a["alert_type"] == "congestion")
    assert congestion["severity"] == "critical"
    assert congestion["direction"] == "north"


# ---- automatic inference size (added with the HD fix) ----------------------
def test_auto_imgsz_scales_with_frame_size() -> None:
    from backend.app.services.video_analyzer import auto_imgsz

    assert auto_imgsz(640, 480) == 640      # SD camera / UA-DETRAC clips
    assert auto_imgsz(960, 540) == 640      # HD-ready stays at the trained size
    assert auto_imgsz(1280, 720) == 1280    # 720p drone / phone footage
    assert auto_imgsz(1920, 1080) == 1280
    assert auto_imgsz(2560, 1440) == 1600   # 4K/downscaled 1440p
    assert auto_imgsz(0, 0) == 640          # unknown size falls back to training size
