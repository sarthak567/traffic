"""Application settings (spec §1).

Values come from environment variables or an optional `.env` file at the repo
root. Paths default to folders inside the repository so the app works out of
the box on a fresh clone.
"""
from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

REPO_ROOT = Path(__file__).resolve().parents[2]
MODELS_DIR = REPO_ROOT / "models"
PLOTS_DIR = MODELS_DIR / "plots"
MODEL_CARD_PATH = MODELS_DIR / "model_card.json"
FINE_TUNED_WEIGHTS = MODELS_DIR / "traffic_yolov8n.pt"
FALLBACK_WEIGHTS = MODELS_DIR / "yolov8n.pt"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=REPO_ROOT / ".env", env_file_encoding="utf-8", extra="ignore"
    )

    database_url: str = f"sqlite:///{(REPO_ROOT / 'data' / 'traffic.db').as_posix()}"
    storage_backend: Literal["local", "supabase"] = "local"
    storage_dir: Path = REPO_ROOT / "storage"
    # Scratch space for uploads being processed and temporary video files.
    work_dir: Path = REPO_ROOT / "data" / "work"
    supabase_url: str = ""
    supabase_service_key: str = ""
    supabase_bucket: str = "traffic-media"
    # Empty = automatic: fine-tuned weights if present, else COCO yolov8n.
    model_path: str = ""
    # Empty = automatic: "0" (first CUDA GPU) if available, else "cpu".
    device: str = ""
    cors_origins: str = "*"
    max_upload_mb: int = 500

    @field_validator("storage_dir", "work_dir")
    @classmethod
    def _repo_relative(cls, value: Path) -> Path:
        return value if value.is_absolute() else (REPO_ROOT / value).resolve()

    @field_validator("database_url")
    @classmethod
    def _psycopg_driver(cls, value: str) -> str:
        # Supabase/Heroku style URLs name no driver; psycopg (v3) is the one installed.
        for prefix in ("postgres://", "postgresql://"):
            if value.startswith(prefix):
                return "postgresql+psycopg://" + value[len(prefix):]
        return value

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()] or ["*"]

    @property
    def db_kind(self) -> str:
        return "sqlite" if self.database_url.startswith("sqlite") else "postgresql"

    @property
    def max_upload_bytes(self) -> int:
        return self.max_upload_mb * 1024 * 1024


@lru_cache
def get_settings() -> Settings:
    return Settings()


def resolve_model_path() -> Path:
    """Detector weights, decided at call time so newly trained weights are picked up."""
    configured = get_settings().model_path
    if configured:
        path = Path(configured)
        return path if path.is_absolute() else REPO_ROOT / path
    return FINE_TUNED_WEIGHTS if FINE_TUNED_WEIGHTS.exists() else FALLBACK_WEIGHTS


@lru_cache
def resolve_device() -> str:
    configured = get_settings().device
    if configured:
        return configured
    import torch  # deferred: importing torch costs a few seconds

    return "0" if torch.cuda.is_available() else "cpu"
