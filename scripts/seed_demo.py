"""Seed the local database with demo material so the UI is not empty.

    .venv\\Scripts\\python.exe scripts\\seed_demo.py            # scenarios + one video session + one signal run
    .venv\\Scripts\\python.exe scripts\\seed_demo.py --no-video   # skip the (slower) video analysis

Run it from the repository root. It talks to the app through the same FastAPI
routes the browser uses, so everything it creates is exactly what a user would
create: a few generated scenarios, a signal-control run on one of them, and
(unless --no-video) an analysis of `sample_data/videos/detrac_MVI_39501_cloudy.mp4`.

The data goes to the normal location (`data/traffic.db`, `storage/`); delete those
two folders to start empty again.
"""
from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient  # noqa: E402

import backend.app.main as app_module  # noqa: E402

SCENARIOS = [
    ("doc_example", "Doc example - 60/10/20/5 then smooth continuation", 300),
    ("rush_hour", "Rush hour - demand ramps up and down", 300),
    ("changing", "Changing peak - N then S then E then W", 300),
]
VIDEO = ROOT / "sample_data" / "videos" / "detrac_MVI_39501_cloudy.mp4"


def wait_for_session(client: TestClient, session_id: str, timeout: float = 900.0) -> dict:
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        session = client.get(f"/api/sessions/{session_id}").json()
        state = (session["status"], round(session["progress"], 0))
        if state != last:
            print(f"    video {session_id}: {state[0]} {state[1]:.0f}%", flush=True)
            last = state
        if session["status"] in ("completed", "failed"):
            return session
        time.sleep(2)
    raise TimeoutError(f"session {session_id} did not finish in {timeout:.0f} s")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--no-video", action="store_true", help="only create scenarios and a signal run")
    args = parser.parse_args()

    with TestClient(app_module.app) as client:
        print("Generating scenarios:")
        created = []
        for preset, description, duration in SCENARIOS:
            response = client.post(
                "/api/scenarios/generate",
                json={"preset": preset, "duration_seconds": duration, "interval_seconds": 5,
                      "seed": 7, "scenario_name": description},
            )
            response.raise_for_status()
            scenario = response.json()["scenario"]
            created.append(scenario)
            print(f"  {preset:12s} -> {scenario['scenario_id']}  {scenario['record_count']} records")

        target = next(s for s in created if s["scenario_name"].startswith("Rush hour"))
        response = client.post(
            "/api/signal-control",
            json={"source_type": "scenario", "source_id": target["scenario_id"],
                  "compare_baseline": True, "save": True},
        )
        response.raise_for_status()
        run = response.json()
        metrics = run["metrics"]
        print(f"\nSignal run {run['run']['run_id']}: {len(run['decisions'])} decisions, "
              f"safety {'pass' if metrics['safety']['passed'] else 'FAIL'}, "
              f"avg wait {metrics['avg_wait_s']} s vs {run['baseline_metrics']['avg_wait_s']} s fixed "
              f"({run['improvement']['avg_wait_pct']:+.1f}%)")

        if not args.no_video:
            if not VIDEO.exists():
                print(f"\nSkipping video: {VIDEO} not found")
            else:
                print(f"\nAnalysing {VIDEO.name} (about 30 s on a GPU, a few minutes on CPU):")
                with VIDEO.open("rb") as handle:
                    response = client.post(
                        "/api/analyze-video",
                        files={"file": (VIDEO.name, handle, "video/mp4")},
                        data={"mode": "intersection", "interval_seconds": "5", "conf": "0.30",
                              "imgsz": "640", "frame_stride": "1", "count_line": "0.55"},
                    )
                response.raise_for_status()
                session = wait_for_session(client, response.json()["session_id"])
                summary = session.get("summary") or {}
                records = client.get(f"/api/sessions/{session['session_id']}/measurements").json()
                print(f"  {session['status']}: {summary.get('total_unique_vehicles')} tracks "
                      f"({summary.get('moving_vehicles')} moving), {summary.get('alerts_count')} alerts, "
                      f"{len(records)} records")

        dashboard = client.get("/api/dashboard").json()
        print("\nDashboard counts:", dashboard["counts"])
        print("\nOpen http://localhost:5173 (or http://127.0.0.1:8000 if the frontend is built).")


if __name__ == "__main__":
    main()
