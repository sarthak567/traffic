"""Background video-analysis worker (spec §2): one thread, one job at a time.

Session status goes queued -> processing -> completed | failed. Deleting a
session while its job runs cancels the job at the next progress update.
"""
from __future__ import annotations

import logging
import queue
import shutil
import threading
from dataclasses import dataclass
from pathlib import Path

from sqlalchemy import select

from ..config import get_settings, resolve_device, resolve_model_path
from ..crud import build_measurement, delete_stored, session_storage_keys
from ..db import session_scope
from ..models import TrafficAlert, TrafficSession, now_local
from .scenario_io import records_to_csv
from .storage import get_storage
from .video_analyzer import AnalysisParams, analyze_video

log = logging.getLogger(__name__)

ANALYSIS_SHARE = 95.0  # progress % reserved for the frame loop; the rest covers saving


@dataclass
class VideoJob:
    session_id: str
    video_key: str  # storage key of the original upload
    staged_path: Path  # local copy that the analyzer reads
    content_type: str
    params: AnalysisParams


class JobCancelled(Exception):
    """The session row disappeared (deleted by the user) while the job was running."""


class _ProgressReporter:
    """Writes progress to the session row at most once per percentage point."""

    def __init__(self, session_id: str) -> None:
        self.session_id = session_id
        self.last = -1.0

    def __call__(self, fraction: float) -> None:
        self.set(fraction * ANALYSIS_SHARE)

    def set(self, pct: float) -> None:
        if pct - self.last < 1.0:
            return
        with session_scope() as db:
            session = db.get(TrafficSession, self.session_id)
            if session is None:
                raise JobCancelled
            session.progress = round(pct, 1)
        self.last = pct


class VideoJobQueue:
    def __init__(self) -> None:
        self._queue: queue.Queue[VideoJob] = queue.Queue()
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()

    def submit(self, job: VideoJob) -> None:
        self._ensure_worker()
        self._queue.put(job)

    def join(self) -> None:
        """Block until every submitted job has finished (used by tests)."""
        self._queue.join()

    def _ensure_worker(self) -> None:
        with self._lock:
            if self._thread is None or not self._thread.is_alive():
                self._thread = threading.Thread(target=self._run, name="video-worker", daemon=True)
                self._thread.start()

    def _run(self) -> None:
        while True:
            job = self._queue.get()
            try:
                process_job(job)
            except Exception:  # noqa: BLE001 - the worker must survive any job failure
                log.exception("Video job %s crashed", job.session_id)
            finally:
                self._queue.task_done()


job_queue = VideoJobQueue()


def process_job(job: VideoJob) -> None:
    storage = get_storage()
    sid = job.session_id
    work_dir = get_settings().work_dir / sid
    model_path = resolve_model_path()
    with session_scope() as db:
        session = db.get(TrafficSession, sid)
        if session is None:  # deleted while queued
            _discard_staged(job, storage.kind)
            return
        session.status, session.progress = "processing", 0.0
        session.start_time, session.model_name = now_local(), model_path.name

    try:
        original_url = storage.save_file(job.video_key, job.staged_path, job.content_type)
        with session_scope() as db:
            session = db.get(TrafficSession, sid)
            if session is None:
                raise JobCancelled
            session.original_video_url = session.video_url = original_url

        progress = _ProgressReporter(sid)
        result = analyze_video(job.params, work_dir, model_path, resolve_device(), progress=progress)
        progress.set(ANALYSIS_SHARE + 1)

        annotated_url = storage.save_file(f"annotated/{sid}.mp4", result.annotated_path, "video/mp4")
        thumbnail_url = storage.save_bytes(f"thumbs/{sid}.jpg", result.thumbnail, "image/jpeg")
        csv_url = storage.save_bytes(f"csv/{sid}.csv", records_to_csv(result.measurements).encode(), "text/csv")
        video_url = original_url
        if result.playable_path is not None:
            video_url = storage.save_file(f"videos/{sid}/playable.mp4", result.playable_path, "video/mp4")

        with session_scope() as db:
            session = db.get(TrafficSession, sid)
            if session is None:
                raise JobCancelled
            db.add_all(
                build_measurement(m, source_type="video_generated", offset_seconds=m["offset_seconds"], session_id=sid)
                for m in result.measurements
            )
            db.add_all(TrafficAlert(session_id=sid, **alert) for alert in result.alerts)
            session.video_url = video_url
            session.annotated_video_url = annotated_url
            session.thumbnail_url = thumbnail_url
            session.records_csv_url = csv_url
            session.summary = result.summary
            session.status, session.progress, session.end_time = "completed", 100.0, now_local()
        log.info("Session %s completed: %s unique vehicles", sid, result.summary["total_unique_vehicles"])
    except JobCancelled:
        log.info("Session %s was deleted during processing; discarding its files", sid)
        delete_stored(session_storage_keys(sid, job.video_key))
    except Exception as exc:  # noqa: BLE001 - reported to the user through the session row
        log.exception("Session %s failed", sid)
        with session_scope() as db:
            session = db.get(TrafficSession, sid)
            if session is not None:
                session.status, session.end_time = "failed", now_local()
                session.error = f"{type(exc).__name__}: {exc}"[:2000]
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
        _discard_staged(job, storage.kind)


def _discard_staged(job: VideoJob, storage_kind: str) -> None:
    # Local storage stages uploads at their final location, so only remote backends discard them.
    if storage_kind != "local":
        job.staged_path.unlink(missing_ok=True)


def fail_interrupted_jobs() -> int:
    """At startup, jobs left queued/processing by a previous server process can never finish."""
    with session_scope() as db:
        stale = list(db.scalars(select(TrafficSession).where(TrafficSession.status.in_(("queued", "processing")))))
        for session in stale:
            session.status, session.end_time = "failed", now_local()
            session.error = "Interrupted: the server restarted before processing finished. Please upload again."
        return len(stale)
