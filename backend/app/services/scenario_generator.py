"""Deterministic synthetic traffic scenarios (spec §5).

Counts = base level per direction + smooth sinusoidal variation + seeded noise,
clipped to the level's band. The same (preset, duration, interval, seed,
start_time) always yields identical records.
"""
from __future__ import annotations

import math
import random
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta

from .levels import DIRECTIONS, level_from_count
from .scenario_io import ScenarioRecord

DEFAULT_START = datetime(2026, 12, 5, 10, 0, 0)
DEFAULT_DURATION_S = 300
DEFAULT_INTERVAL_S = 5
DEFAULT_SEED = 42

# (low, high) vehicle-count bands per demand level.
BANDS: dict[str, tuple[int, int]] = {"heavy": (45, 70), "medium": (15, 35), "low": (0, 12)}
DOC_EXAMPLE_RECORDS: tuple[dict[str, int], ...] = (
    {"north": 60, "south": 10, "east": 20, "west": 5},
    {"north": 65, "south": 12, "east": 15, "west": 3},
    {"north": 10, "south": 55, "east": 20, "west": 15},
)
# Compass angle of each approach, used by the rotating rush-hour peak.
_ANGLE = {"north": 0.0, "east": math.pi / 2, "south": math.pi, "west": 3 * math.pi / 2}

# A level function returns the count for (direction, record index k, time fraction 0..1).
LevelFn = Callable[[str, int, float], float]


@dataclass(frozen=True)
class Preset:
    name: str
    description: str
    build: Callable[[random.Random, int], LevelFn]


def _banded(levels: dict[str, str]) -> Callable[[random.Random, int], LevelFn]:
    """Each direction stays inside its band: centre + sinusoid (own phase) + noise."""

    def build(rng: random.Random, n: int) -> LevelFn:
        phase = {d: rng.uniform(0, 2 * math.pi) for d in DIRECTIONS}
        period = {d: rng.uniform(0.6, 1.4) for d in DIRECTIONS}  # cycles over the scenario

        def level(d: str, k: int, frac: float) -> float:
            lo, hi = BANDS[levels[d]]
            centre, amp = (lo + hi) / 2, (hi - lo) * 0.3
            value = centre + amp * math.sin(2 * math.pi * period[d] * frac + phase[d])
            value += rng.gauss(0, (hi - lo) * 0.1)
            return min(hi, max(lo, value))

        return level

    return build


def _rush_hour(rng: random.Random, n: int) -> LevelFn:
    """Demand ramps up then down (sin envelope); the heaviest approach rotates N -> E -> S -> W."""

    def level(d: str, k: int, frac: float) -> float:
        envelope = math.sin(math.pi * frac)
        weight = 0.5 + 0.5 * math.cos(2 * math.pi * frac - _ANGLE[d])
        value = 4 + 62 * envelope * (0.45 + 0.55 * weight) + rng.gauss(0, 2.5)
        return min(70.0, max(0.0, value))

    return level


def _changing(rng: random.Random, n: int) -> LevelFn:
    """The heavy approach moves N -> S -> E -> W, one quarter of the scenario each."""
    order = ("north", "south", "east", "west")
    heavy, low = _banded(dict.fromkeys(DIRECTIONS, "heavy"))(rng, n), _banded(dict.fromkeys(DIRECTIONS, "low"))(rng, n)

    def level(d: str, k: int, frac: float) -> float:
        active = order[min(3, int(frac * 4))]
        return heavy(d, k, frac) if d == active else low(d, k, frac)

    return level


def _random_walk(rng: random.Random, n: int) -> LevelFn:
    """Each approach performs an independent bounded random walk."""
    state = {d: rng.uniform(5, 50) for d in DIRECTIONS}
    last_k = {d: -1 for d in DIRECTIONS}

    def level(d: str, k: int, frac: float) -> float:
        if k != last_k[d]:
            if last_k[d] >= 0:
                state[d] = min(70.0, max(0.0, state[d] + rng.uniform(-6, 6)))
            last_k[d] = k
        return state[d]

    return level


def _doc_example(rng: random.Random, n: int) -> LevelFn:
    """The three records of the project document, then a smooth continuation of the third one."""
    base = DOC_EXAMPLE_RECORDS[-1]
    amp = {"north": 6, "south": 8, "east": 5, "west": 4}

    def level(d: str, k: int, frac: float) -> float:
        if k < len(DOC_EXAMPLE_RECORDS):
            return DOC_EXAMPLE_RECORDS[k][d]
        step = k - (len(DOC_EXAMPLE_RECORDS) - 1)
        value = base[d] + amp[d] * math.sin(2 * math.pi * step / 24) + rng.gauss(0, 1.5)
        return min(70.0, max(0.0, value))

    return level


def _heavy(*heavy_dirs: str) -> Callable[[random.Random, int], LevelFn]:
    return _banded({d: "heavy" if d in heavy_dirs else "low" for d in DIRECTIONS})


PRESETS: dict[str, Preset] = {
    "heavy_north": Preset("Heavy north", "North approach heavy (45-70 veh), the other three light (0-12).",
                          _heavy("north")),
    "heavy_south": Preset("Heavy south", "South approach heavy (45-70 veh), the other three light (0-12).",
                          _heavy("south")),
    "heavy_east": Preset("Heavy east", "East approach heavy (45-70 veh), the other three light (0-12).",
                         _heavy("east")),
    "heavy_west": Preset("Heavy west", "West approach heavy (45-70 veh), the other three light (0-12).",
                         _heavy("west")),
    "heavy_north_south": Preset("Heavy north-south", "North and south heavy, east and west light: a main road.",
                                _heavy("north", "south")),
    "heavy_east_west": Preset("Heavy east-west", "East and west heavy, north and south light: a main road.",
                              _heavy("east", "west")),
    "low_all": Preset("Low traffic", "All approaches light (0-12 veh): night-time traffic.",
                      _banded(dict.fromkeys(DIRECTIONS, "low"))),
    "balanced_medium": Preset("Balanced medium", "All approaches medium (15-35 veh): evenly loaded junction.",
                              _banded(dict.fromkeys(DIRECTIONS, "medium"))),
    "rush_hour": Preset("Rush hour", "Demand ramps up then down; the heaviest approach rotates N->E->S->W.",
                        _rush_hour),
    "changing": Preset("Changing peak", "The heavy approach moves N->S->E->W, a quarter of the time each.",
                       _changing),
    "doc_example": Preset("Document example",
                          "Starts with the three records of the project document (10:00:00 N60 S10 E20 W5, "
                          "10:00:05 N65 S12 E15 W3, 10:00:10 N10 S55 E20 W15), then continues smoothly.",
                          _doc_example),
    "random_walk": Preset("Random walk", "Each approach follows an independent bounded random walk (0-70 veh).",
                          _random_walk),
}


def list_presets() -> list[dict[str, str]]:
    return [{"id": key, "name": p.name, "description": p.description} for key, p in PRESETS.items()]


def generate_scenario(
    preset: str,
    duration_seconds: int = DEFAULT_DURATION_S,
    interval_seconds: int = DEFAULT_INTERVAL_S,
    seed: int = DEFAULT_SEED,
    start_time: datetime | None = None,
) -> list[ScenarioRecord]:
    """Records at start, start+interval, ... (< start+duration)."""
    if preset not in PRESETS:
        raise ValueError(f"Unknown preset '{preset}'. Available: {', '.join(PRESETS)}")
    if interval_seconds <= 0 or duration_seconds <= 0:
        raise ValueError("duration_seconds and interval_seconds must be positive")
    start = start_time or DEFAULT_START
    n = max(1, math.ceil(duration_seconds / interval_seconds))
    rng = random.Random(f"{preset}:{seed}")  # string seeds are stable across runs/platforms
    level = PRESETS[preset].build(rng, n)
    records = []
    for k in range(n):
        frac = k / max(1, n - 1)
        counts = {d: int(round(level(d, k, frac))) for d in DIRECTIONS}
        records.append(ScenarioRecord(
            timestamp=start + timedelta(seconds=k * interval_seconds),
            counts=counts,
            densities={d: level_from_count(counts[d]) for d in DIRECTIONS},
            occupancy=dict.fromkeys(DIRECTIONS),
            row=k + 1,
        ))
    return records
