"""GET /api/health, /api/model, /api/dashboard."""
from __future__ import annotations

import json
import threading
from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..config import MODEL_CARD_PATH, PLOTS_DIR, REPO_ROOT, get_settings, resolve_device, resolve_model_path
from ..db import get_db
from ..models import SignalRun, TrafficAlert, TrafficMeasurement, TrafficScenario, TrafficSession
from ..serializers import alert_dict, run_list_dict, session_dict
from ..services.video_analyzer import VEHICLE_CLASSES, is_fine_tuned, vehicle_class_map

router = APIRouter(tags=["system"])

PLOT_EXTENSIONS = {".png", ".jpg", ".jpeg", ".svg", ".webp"}
_model_cache: dict[tuple[str, float], dict[str, Any]] = {}
_model_lock = threading.Lock()


def model_info() -> dict[str, Any]:
    """Describe the active detector; loading it once per weights file (cached by path + mtime)."""
    path = resolve_model_path()
    shown = path.relative_to(REPO_ROOT).as_posix() if path.is_relative_to(REPO_ROOT) else str(path)
    base = {"path": shown, "name": path.name, "device": resolve_device()}
    if not path.exists():
        return {**base, "classes": [], "fine_tuned": False, "error": "weights file not found"}
    key = (str(path), path.stat().st_mtime)
    with _model_lock:
        if key not in _model_cache:
            from ultralytics import YOLO  # deferred: heavy import

            names = YOLO(str(path)).names
            class_map = vehicle_class_map(names)
            _model_cache.clear()
            _model_cache[key] = {
                "classes": [class_map[i] for i in sorted(class_map)],
                "class_ids": {str(i): n for i, n in sorted(class_map.items())},
                "fine_tuned": is_fine_tuned(names),
            }
    return {**base, **_model_cache[key]}


@router.get("/health")
def health() -> dict[str, Any]:
    settings = get_settings()
    return {
        "status": "ok",
        "model": model_info(),
        "db": {"url_kind": settings.db_kind},
        "storage": settings.storage_backend,
    }


@router.get("/model")
def model_card() -> dict[str, Any]:
    card: dict[str, Any] = {"trained": False}
    if MODEL_CARD_PATH.exists():
        try:
            card = json.loads(MODEL_CARD_PATH.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            card = {"trained": False, "error": f"model_card.json could not be read: {exc}"}
    plots = [
        {"name": p.name, "url": f"/static/model/{p.name}"}
        for p in sorted(PLOTS_DIR.iterdir()) if p.suffix.lower() in PLOT_EXTENSIONS
    ] if PLOTS_DIR.exists() else []
    return {**card, "plots": plots}


@router.get("/dashboard")
def dashboard(db: Session = Depends(get_db)) -> dict[str, Any]:
    def count(model: type, *where: Any) -> int:
        return db.scalar(select(func.count()).select_from(model).where(*where)) or 0

    completed = list(db.scalars(select(TrafficSession).where(TrafficSession.status == "completed")))
    class_totals = dict.fromkeys(VEHICLE_CLASSES, 0)
    vehicles_total = 0
    for s in completed:
        summary = s.summary or {}
        vehicles_total += int(summary.get("total_unique_vehicles") or 0)
        for cls, n in (summary.get("by_class") or {}).items():
            class_totals[cls] = class_totals.get(cls, 0) + int(n)

    recent_sessions = db.scalars(select(TrafficSession).order_by(TrafficSession.created_at.desc()).limit(5))
    recent_runs = db.scalars(select(SignalRun).order_by(SignalRun.created_at.desc()).limit(5))
    recent_alerts = db.scalars(
        select(TrafficAlert).order_by(TrafficAlert.alert_id.desc()).limit(10)
    )
    return {
        "counts": {
            "sessions": count(TrafficSession),
            "completed_sessions": len(completed),
            "measurements": count(TrafficMeasurement),
            "scenarios": count(TrafficScenario),
            "signal_runs": count(SignalRun),
            "alerts": count(TrafficAlert),
        },
        "vehicles_total": vehicles_total,
        "class_totals": class_totals,
        "recent_sessions": [session_dict(s) for s in recent_sessions],
        "recent_runs": [run_list_dict(r) for r in recent_runs],
        "recent_alerts": [alert_dict(a) for a in recent_alerts],
    }
