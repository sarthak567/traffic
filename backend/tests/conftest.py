"""Pytest configuration: every run is isolated from the real database and storage.

`backend.app.db` creates the SQLAlchemy engine while it is imported and
`backend.app.main` reads the settings at import time (`app = create_app()`), so
the environment has to be redirected *before* any `backend.app` module is
imported. That is what this module does at import time; the fixtures then hand
the isolated application to the tests.

*DATABASE_URL -> temporary SQLite file, STORAGE_DIR -> temporary folder,
WORK_DIR -> temporary folder, DEVICE=cpu, and the `lru_cache`s of
`get_settings` / `resolve_device` / `get_storage` are cleared so the app picks
the temporary configuration up. The temp tree is removed when the session ends;
`data/traffic.db` and `storage/` are never touched.
"""
from __future__ import annotations

import logging
import os
import shutil
import tempfile
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parents[2]
REAL_DB_FILE = REPO_ROOT / "data" / "traffic.db"
REAL_STORAGE_DIR = REPO_ROOT / "storage"

# One temp root per pytest process, removed again at the end of the session.
TMP_ROOT = Path(tempfile.mkdtemp(prefix="traffic-ai-tests-")).resolve()
TEST_DB_PATH = TMP_ROOT / "traffic_test.db"
TEST_STORAGE_DIR = TMP_ROOT / "storage"
TEST_WORK_DIR = TMP_ROOT / "work"

os.environ["DATABASE_URL"] = f"sqlite:///{TEST_DB_PATH.as_posix()}"
os.environ["STORAGE_BACKEND"] = "local"
os.environ["STORAGE_DIR"] = str(TEST_STORAGE_DIR)
os.environ["WORK_DIR"] = str(TEST_WORK_DIR)
os.environ["DEVICE"] = "cpu"
os.environ["CORS_ORIGINS"] = "*"

# Imported only now: config.py reads nothing at import time, storage.py only
# defines classes. Both need their caches cleared after the environment change.
from backend.app.config import get_settings, resolve_device  # noqa: E402
from backend.app.services.storage import get_storage  # noqa: E402

get_settings.cache_clear()
resolve_device.cache_clear()
get_storage.cache_clear()

_settings = get_settings()
if (
    _settings.database_url != f"sqlite:///{TEST_DB_PATH.as_posix()}"
    or Path(_settings.storage_dir) != TEST_STORAGE_DIR
    or _settings.device != "cpu"
):
    raise RuntimeError(
        "Test isolation failed: the app settings do not point at the temporary "
        f"database/storage ({_settings.database_url}, {_settings.storage_dir}, "
        f"device {_settings.device!r}). Refusing to run against project data."
    )
if _settings.database_url.endswith(REAL_DB_FILE.as_posix()) or Path(_settings.storage_dir) == REAL_STORAGE_DIR:
    raise RuntimeError("Test isolation failed: the real database or storage folder is in use.")

logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpx2").setLevel(logging.WARNING)


@pytest.fixture(scope="session", autouse=True)
def _temporary_environment() -> Iterator[None]:
    """Keep the temporary database/storage for the whole session, then delete it."""
    yield
    try:  # release the SQLite file before deleting it (Windows keeps it locked)
        from backend.app import db as db_module

        db_module.engine.dispose()
    except Exception:  # pragma: no cover - best-effort cleanup only
        pass
    shutil.rmtree(TMP_ROOT, ignore_errors=True)


@pytest.fixture()
def tmp_settings():
    """The settings (and the objects they produced) must all live in the temp tree."""
    from backend.app import db as db_module

    settings = get_settings()
    assert settings.database_url == f"sqlite:///{TEST_DB_PATH.as_posix()}"
    assert Path(settings.storage_dir) == TEST_STORAGE_DIR
    assert Path(settings.work_dir) == TEST_WORK_DIR
    assert settings.storage_backend == "local"
    assert settings.device == "cpu"
    # the engine and the storage backend were built from those settings
    assert Path(str(db_module.engine.url.database)) == TEST_DB_PATH
    assert Path(get_storage().root) == TEST_STORAGE_DIR
    assert TMP_ROOT.is_dir()
    return settings


@pytest.fixture()
def client() -> Iterator[TestClient]:
    """TestClient used as a context manager, so lifespan startup runs `init_db`."""
    from backend.app.main import app

    with TestClient(app) as test_client:
        yield test_client
