"""Density thresholds and record-level summaries shared by every component (spec §6)."""
from __future__ import annotations

from collections.abc import Mapping

DIRECTIONS: tuple[str, ...] = ("north", "south", "east", "west")
LEVELS: tuple[str, ...] = ("low", "medium", "high")
LEVEL_SCORE: dict[str, int] = {"low": 0, "medium": 1, "high": 2}

COUNT_MEDIUM = 15  # vehicles on an approach in one record
COUNT_HIGH = 40
OCCUPANCY_MEDIUM = 0.12  # fraction of the zone covered by vehicles
OCCUPANCY_HIGH = 0.30

CONGESTION_BY_LEVEL: dict[str, str] = {
    "low": "free_flow",
    "medium": "moderate",
    "high": "congested",
}


def level_from_count(count: float) -> str:
    if count >= COUNT_HIGH:
        return "high"
    if count >= COUNT_MEDIUM:
        return "medium"
    return "low"


def level_from_occupancy(occupancy: float | None) -> str:
    if occupancy is None:
        return "low"
    if occupancy >= OCCUPANCY_HIGH:
        return "high"
    if occupancy >= OCCUPANCY_MEDIUM:
        return "medium"
    return "low"


def max_level(*levels: str) -> str:
    return max(levels, key=LEVEL_SCORE.__getitem__, default="low")


def summarize_record(
    counts: Mapping[str, int],
    densities: Mapping[str, str],
    occupancy: Mapping[str, float | None],
) -> dict[str, object]:
    """Overall fields of a measurement: total, overall level, mean occupancy, congestion."""
    present = [v for v in (occupancy.get(d) for d in DIRECTIONS) if v is not None]
    overall = max_level(*(densities[d] for d in DIRECTIONS))
    return {
        "total_vehicles": int(sum(counts[d] for d in DIRECTIONS)),
        "traffic_density": overall,
        "occupancy": round(sum(present) / len(present), 4) if present else None,
        "congestion_status": CONGESTION_BY_LEVEL[overall],
    }
