"""ORM models (spec §4). Portable types only so SQLite and PostgreSQL both work.

`database/schema.sql` is the hand-written PostgreSQL equivalent of these tables.
"""
from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import JSON, DateTime, Float, ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .db import Base


def now_local() -> datetime:
    """Naive local time with seconds precision (the API never emits time zones)."""
    return datetime.now().replace(microsecond=0)


class TrafficSession(Base):
    __tablename__ = "traffic_sessions"

    session_id: Mapped[str] = mapped_column(String(32), primary_key=True)
    video_name: Mapped[str] = mapped_column(String(255))
    video_url: Mapped[str | None] = mapped_column(String(1024))
    original_video_url: Mapped[str | None] = mapped_column(String(1024))
    annotated_video_url: Mapped[str | None] = mapped_column(String(1024))
    thumbnail_url: Mapped[str | None] = mapped_column(String(1024))
    records_csv_url: Mapped[str | None] = mapped_column(String(1024))
    start_time: Mapped[datetime | None] = mapped_column(DateTime)  # processing start
    end_time: Mapped[datetime | None] = mapped_column(DateTime)  # processing end
    recording_start: Mapped[datetime | None] = mapped_column(DateTime)
    status: Mapped[str] = mapped_column(String(16), default="queued")
    progress: Mapped[float] = mapped_column(Float, default=0.0)
    error: Mapped[str | None] = mapped_column(Text)
    mode: Mapped[str] = mapped_column(String(32), default="intersection")
    direction: Mapped[str | None] = mapped_column(String(8))
    interval_seconds: Mapped[float] = mapped_column(Float, default=5.0)
    model_name: Mapped[str | None] = mapped_column(String(255))
    params: Mapped[dict[str, Any] | None] = mapped_column(JSON)  # conf, imgsz, stride, zones, line
    summary: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.now)  # full precision: stable ordering

    measurements: Mapped[list[TrafficMeasurement]] = relationship(
        back_populates="session", cascade="all, delete-orphan", passive_deletes=True
    )
    alerts: Mapped[list[TrafficAlert]] = relationship(
        back_populates="session", cascade="all, delete-orphan", passive_deletes=True
    )


class TrafficScenario(Base):
    __tablename__ = "traffic_scenarios"

    scenario_id: Mapped[str] = mapped_column(String(32), primary_key=True)
    file_name: Mapped[str | None] = mapped_column(String(255))
    scenario_name: Mapped[str] = mapped_column(String(255))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.now)  # full precision: stable ordering
    source_type: Mapped[str] = mapped_column(String(16))  # manual|generated|combined|api
    status: Mapped[str] = mapped_column(String(24))  # valid|valid_with_warnings|invalid
    file_url: Mapped[str | None] = mapped_column(String(1024))
    record_count: Mapped[int] = mapped_column(Integer, default=0)
    start_ts: Mapped[datetime | None] = mapped_column(DateTime)
    end_ts: Mapped[datetime | None] = mapped_column(DateTime)
    validation: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    description: Mapped[str | None] = mapped_column(Text)
    params: Mapped[dict[str, Any] | None] = mapped_column(JSON)

    measurements: Mapped[list[TrafficMeasurement]] = relationship(
        back_populates="scenario", cascade="all, delete-orphan", passive_deletes=True
    )


class TrafficMeasurement(Base):
    __tablename__ = "traffic_measurements"
    __table_args__ = (
        Index("ix_measurements_session_ts", "session_id", "timestamp"),
        Index("ix_measurements_scenario_ts", "scenario_id", "timestamp"),
    )

    measurement_id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    session_id: Mapped[str | None] = mapped_column(
        ForeignKey("traffic_sessions.session_id", ondelete="CASCADE")
    )
    scenario_id: Mapped[str | None] = mapped_column(
        ForeignKey("traffic_scenarios.scenario_id", ondelete="CASCADE")
    )
    source_type: Mapped[str] = mapped_column(String(24))
    timestamp: Mapped[datetime] = mapped_column(DateTime)
    offset_seconds: Mapped[float] = mapped_column(Float, default=0.0)
    north_count: Mapped[int] = mapped_column(Integer, default=0)
    south_count: Mapped[int] = mapped_column(Integer, default=0)
    east_count: Mapped[int] = mapped_column(Integer, default=0)
    west_count: Mapped[int] = mapped_column(Integer, default=0)
    north_density: Mapped[str] = mapped_column(String(8), default="low")
    south_density: Mapped[str] = mapped_column(String(8), default="low")
    east_density: Mapped[str] = mapped_column(String(8), default="low")
    west_density: Mapped[str] = mapped_column(String(8), default="low")
    north_occupancy: Mapped[float | None] = mapped_column(Float)
    south_occupancy: Mapped[float | None] = mapped_column(Float)
    east_occupancy: Mapped[float | None] = mapped_column(Float)
    west_occupancy: Mapped[float | None] = mapped_column(Float)
    total_vehicles: Mapped[int] = mapped_column(Integer, default=0)
    traffic_density: Mapped[str] = mapped_column(String(8), default="low")
    occupancy: Mapped[float | None] = mapped_column(Float)
    congestion_status: Mapped[str] = mapped_column(String(16), default="free_flow")
    class_counts: Mapped[dict[str, int] | None] = mapped_column(JSON)
    line_crossings: Mapped[int | None] = mapped_column(Integer)

    session: Mapped[TrafficSession | None] = relationship(back_populates="measurements")
    scenario: Mapped[TrafficScenario | None] = relationship(back_populates="measurements")


class SignalRun(Base):
    __tablename__ = "signal_runs"

    run_id: Mapped[str] = mapped_column(String(32), primary_key=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.now)  # full precision: stable ordering
    source_type: Mapped[str] = mapped_column(String(24))  # video_generated|test_file
    source_id: Mapped[str] = mapped_column(String(32))
    source_name: Mapped[str | None] = mapped_column(String(255))
    mode: Mapped[str] = mapped_column(String(16))
    config: Mapped[dict[str, Any]] = mapped_column(JSON)
    metrics: Mapped[dict[str, Any]] = mapped_column(JSON)
    baseline_metrics: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    decision_hash: Mapped[str] = mapped_column(String(64))
    num_decisions: Mapped[int] = mapped_column(Integer, default=0)
    start_ts: Mapped[datetime | None] = mapped_column(DateTime)
    end_ts: Mapped[datetime | None] = mapped_column(DateTime)
    timeline: Mapped[list[dict[str, Any]] | None] = mapped_column(JSON)

    decisions: Mapped[list[SignalDecision]] = relationship(
        back_populates="run",
        cascade="all, delete-orphan",
        passive_deletes=True,
        order_by="SignalDecision.seq",
    )
    history: Mapped[list[SignalHistory]] = relationship(
        back_populates="run", cascade="all, delete-orphan", passive_deletes=True
    )


class SignalDecision(Base):
    __tablename__ = "signal_decisions"
    __table_args__ = (Index("ix_decisions_run_seq", "run_id", "seq"),)

    decision_id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("signal_runs.run_id", ondelete="CASCADE"))
    seq: Mapped[int] = mapped_column(Integer)
    timestamp: Mapped[datetime] = mapped_column(DateTime)
    sim_offset: Mapped[float] = mapped_column(Float)
    source_type: Mapped[str] = mapped_column(String(24))
    source_id: Mapped[str] = mapped_column(String(32))
    decision_type: Mapped[str] = mapped_column(String(24))
    selected_direction: Mapped[str] = mapped_column(String(16))
    green_duration: Mapped[float] = mapped_column(Float)
    north_signal: Mapped[str] = mapped_column(String(8))
    south_signal: Mapped[str] = mapped_column(String(8))
    east_signal: Mapped[str] = mapped_column(String(8))
    west_signal: Mapped[str] = mapped_column(String(8))
    decision_reason: Mapped[str] = mapped_column(Text)
    priorities: Mapped[dict[str, float]] = mapped_column(JSON)
    counts: Mapped[dict[str, float]] = mapped_column(JSON)
    waiting: Mapped[dict[str, float]] = mapped_column(JSON)
    densities: Mapped[dict[str, str]] = mapped_column(JSON)
    record_index: Mapped[int] = mapped_column(Integer)

    run: Mapped[SignalRun] = relationship(back_populates="decisions")


class SignalHistory(Base):
    __tablename__ = "signal_history"
    __table_args__ = (Index("ix_history_run_start", "run_id", "start_timestamp"),)

    history_id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("signal_runs.run_id", ondelete="CASCADE"))
    decision_id: Mapped[int | None] = mapped_column(
        ForeignKey("signal_decisions.decision_id", ondelete="SET NULL")
    )
    direction: Mapped[str] = mapped_column(String(8))
    signal_state: Mapped[str] = mapped_column(String(8))
    start_timestamp: Mapped[datetime] = mapped_column(DateTime)
    end_timestamp: Mapped[datetime] = mapped_column(DateTime)
    duration: Mapped[float] = mapped_column(Float)

    run: Mapped[SignalRun] = relationship(back_populates="history")
    decision: Mapped[SignalDecision | None] = relationship()


class TrafficAlert(Base):
    __tablename__ = "traffic_alerts"
    __table_args__ = (Index("ix_alerts_session_ts", "session_id", "timestamp"),)

    alert_id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    session_id: Mapped[str] = mapped_column(
        ForeignKey("traffic_sessions.session_id", ondelete="CASCADE")
    )
    timestamp: Mapped[datetime] = mapped_column(DateTime)
    offset_seconds: Mapped[float] = mapped_column(Float)
    alert_type: Mapped[str] = mapped_column(String(24))
    severity: Mapped[str] = mapped_column(String(8))
    direction: Mapped[str | None] = mapped_column(String(8))
    track_id: Mapped[int | None] = mapped_column(Integer)
    message: Mapped[str] = mapped_column(Text)

    session: Mapped[TrafficSession] = relationship(back_populates="alerts")
