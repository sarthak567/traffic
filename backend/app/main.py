"""FastAPI application entry point (spec §8).

Run from the repository root::

    .venv\\Scripts\\python -m uvicorn backend.app.main:app --host 127.0.0.1 --port 8000

Besides the JSON API (prefix ``/api``) the app serves uploaded media at
``/media`` (local storage backend) and the training plots at ``/static/model``.
When ``frontend/dist`` exists — after ``npm run build`` — the built single-page
app is served from ``/`` as well, so one process can host everything.
"""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from collections.abc import AsyncIterator

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .config import PLOTS_DIR, REPO_ROOT, get_settings, resolve_device, resolve_model_path
from .crud import InvalidInput, NotFound
from .db import init_db
from .routers import live, records, scenarios, sessions, signal, system
from .services.jobs import fail_interrupted_jobs
from .services.storage import get_storage

log = logging.getLogger(__name__)

FRONTEND_DIST = REPO_ROOT / "frontend" / "dist"
API_PREFIX = "/api"

DESCRIPTION = """
AI-powered traffic monitoring and adaptive signal control.

* **Monitoring** — upload a traffic video; YOLOv8 + ByteTrack count vehicles per
  approach, derive density/occupancy time series and raise alerts.
* **Scenarios** — upload, generate or combine CSV/TXT traffic scenarios.
* **Adaptive control** — replay the records through a deterministic
  priority-based signal controller and compare it with a fixed-time plan.
* **3D simulation** — replay a signal run in a three.js intersection.
"""


def _configure_logging() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)-7s %(name)s: %(message)s",
        datefmt="%H:%M:%S",
    )
    logging.getLogger("uvicorn.access").setLevel(logging.WARNING)


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    init_db()
    interrupted = fail_interrupted_jobs()
    if interrupted:
        log.warning("Marked %d interrupted video session(s) as failed", interrupted)
    log.info("Detector weights: %s (device %s)", resolve_model_path(), resolve_device())
    log.info("Storage backend: %s", get_settings().storage_backend)
    yield


def create_app() -> FastAPI:
    _configure_logging()
    settings = get_settings()

    app = FastAPI(
        title="AI Traffic Monitoring & Adaptive Signal Control",
        description=DESCRIPTION,
        version="1.0.0",
        lifespan=lifespan,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_credentials="*" not in settings.cors_origin_list,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["Content-Disposition"],
    )

    for module in (system, sessions, records, scenarios, signal, live):
        app.include_router(module.router, prefix=API_PREFIX)

    @app.exception_handler(NotFound)
    async def _not_found(_request: Request, exc: NotFound) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, status_code=404)

    @app.exception_handler(InvalidInput)
    async def _invalid(_request: Request, exc: InvalidInput) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, status_code=422)

    # Static media: uploaded videos / annotated videos / thumbnails from local storage.
    if settings.storage_backend == "local":
        settings.storage_dir.mkdir(parents=True, exist_ok=True)
        app.mount("/media", StaticFiles(directory=settings.storage_dir), name="media")
    PLOTS_DIR.mkdir(parents=True, exist_ok=True)
    app.mount("/static/model", StaticFiles(directory=PLOTS_DIR), name="model-plots")

    if FRONTEND_DIST.is_dir():
        assets = FRONTEND_DIST / "assets"
        if assets.is_dir():
            app.mount("/assets", StaticFiles(directory=assets), name="frontend-assets")
        index_file = FRONTEND_DIST / "index.html"

        @app.get("/{path:path}", include_in_schema=False, response_model=None)
        def single_page_app(path: str):
            """Serve the built SPA (client-side routes fall back to index.html)."""
            if path.startswith(("api/", "media/", "static/")):
                return JSONResponse({"detail": "Not Found"}, status_code=404)
            if path:
                candidate = (FRONTEND_DIST / path).resolve()
                if candidate.is_relative_to(FRONTEND_DIST.resolve()) and candidate.is_file():
                    return FileResponse(candidate)
            return FileResponse(index_file)
    else:

        @app.get("/", include_in_schema=False)
        def root() -> dict[str, str]:
            return {
                "service": "traffic-ai-system",
                "docs": "/docs",
                "hint": "Build the frontend (cd frontend && npm run build) to serve the UI here, "
                        "or run npm run dev and open http://localhost:5173.",
            }

    return app


app = create_app()
