"""Pydantic request bodies (responses are built by serializers.py in the spec's shapes)."""
from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator


class TrafficRecordIn(BaseModel):
    timestamp: Any = Field(description="ISO datetime, HH:MM[:SS] or seconds offset")
    traffic_counts: dict[str, Any] = Field(description="{north, south, east, west} vehicle counts")
    traffic_density: dict[str, Any] | None = Field(default=None, description="optional low|medium|high per direction")
    occupancy: dict[str, Any] | None = Field(default=None, description="optional 0-1 (or 0-100) per direction")


class TrafficRecordsIn(BaseModel):
    scenario_name: str = Field(default="API records", min_length=1, max_length=255)
    source_type: Literal["api"] = "api"
    description: str | None = None
    records: list[TrafficRecordIn] = Field(min_length=1)


class GenerateScenarioIn(BaseModel):
    preset: str
    duration_seconds: int = Field(default=300, ge=10, le=86_400)
    interval_seconds: int = Field(default=5, ge=1, le=3_600)
    seed: int = 42
    scenario_name: str | None = Field(default=None, max_length=255)
    start_time: datetime | None = None


class CombineScenarioIn(BaseModel):
    scenario_name: str = Field(min_length=1, max_length=255)
    north_session_id: str | None = None
    south_session_id: str | None = None
    east_session_id: str | None = None
    west_session_id: str | None = None


class LiveStartIn(BaseModel):
    """Start a live camera run (webcam index, RTSP/HTTP stream, or a replay file)."""

    source: str = Field(default="0", description="camera index, rtsp:// or http:// URL, or a video file path")
    interval_seconds: float = Field(default=1.0, gt=0, le=600)
    conf: float = Field(default=0.30, ge=0.01, le=0.95)
    imgsz: int = Field(default=0, ge=0, le=1920, description="0 = auto from the frame size")
    mode: str = Field(default="intersection", pattern="^(intersection|single_approach)$")
    direction: str | None = Field(default=None, pattern="^(north|south|east|west)$")
    count_line: float = Field(default=0.55, ge=0.05, le=0.95)

    @model_validator(mode="after")
    def _direction_required(self) -> "LiveStartIn":
        if self.mode == "single_approach" and not self.direction:
            raise ValueError("single_approach mode requires a direction")
        return self

    @model_validator(mode="after")
    def _imgsz_range(self) -> "LiveStartIn":
        if self.imgsz and not 160 <= self.imgsz <= 1920:
            raise ValueError("imgsz must be 0 (auto) or within [160, 1920]")
        return self


class SignalControlIn(BaseModel):
    source_type: Literal["session", "scenario"]
    source_id: str
    config: dict[str, Any] | None = None
    compare_baseline: bool = True
    save: bool = True
