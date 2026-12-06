"""
Measured benchmarks for the adaptive controller (docs §7) and a summary of the
model metrics written by evaluate.py.

    .venv\\Scripts\\python.exe ml\\scripts\\benchmarks.py

Writes docs/benchmarks.json and prints the tables used in docs/BENCHMARKS.md.
Every number is measured here or read from models/model_card.json; nothing is
invented. Sources are the deterministic sample scenarios, so the controller
numbers are reproducible (the seeded generator produces the same records).
"""
from __future__ import annotations

import json
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from backend.app.services.scenario_generator import generate_scenario  # noqa: E402
from backend.app.services.signal_controller import (  # noqa: E402
    compare_metrics,
    resolve_config,
    run_controller,
)

DOCS = ROOT / "docs"
CARD = ROOT / "models" / "model_card.json"
START = datetime(2026, 12, 5, 10, 0, 0)
SOURCES = {
    "doc_example": "Project-document example, then smooth continuation (12 presets list this one)",
    "rush_hour": "Demand ramps up and down with a rotating peak",
    "heavy_north_south": "Two approaches heavy, the other two light",
    "changing": "Peak moves N -> S -> E -> W over the run",
}


def records_for(preset: str, duration: int = 300, interval: int = 5, seed: int = 7) -> list[dict]:
    return [
        {"timestamp": r.timestamp, "counts": r.counts, "densities": r.densities, "occupancy": r.occupancy}
        for r in generate_scenario(preset, duration_seconds=duration, interval_seconds=interval,
                                   seed=seed, start_time=START)
    ]


def controller_rows() -> list[dict]:
    rows = []
    for preset, description in SOURCES.items():
        recs = records_for(preset)
        cfg = resolve_config(None)
        adaptive = run_controller(recs, cfg)
        fixed = run_controller(recs, {**cfg, "mode": "fixed"})
        again = run_controller(recs, cfg)
        rows.append({
            "scenario": preset,
            "description": description,
            "records": len(recs),
            "sim_duration_s": adaptive["metrics"]["sim_duration_s"],
            "adaptive": adaptive["metrics"],
            "fixed_time": fixed["metrics"],
            "improvement_pct": compare_metrics(adaptive["metrics"], fixed["metrics"]),
            "deterministic": adaptive["decision_hash"] == again["decision_hash"],
            "adaptive_hash": adaptive["decision_hash"],
            "fixed_hash": fixed["decision_hash"],
        })
    return rows


def main() -> None:
    controller = controller_rows()
    card = json.loads(CARD.read_text(encoding="utf-8")) if CARD.exists() else {"trained": False}
    payload = {
        "generated_at": datetime.now().replace(microsecond=0).isoformat(),
        "controller": {
            "config": resolve_config(None),
            "sources": controller,
        },
        "model": {
            "trained": card.get("trained"),
            "weights_size_mb": card.get("weights_size_mb"),
            "parameters": card.get("parameters"),
            "gflops": card.get("gflops"),
            "test": ((card.get("metrics") or {}).get("test") or {}).get("overall"),
            "test_per_class": ((card.get("metrics") or {}).get("test") or {}).get("per_class"),
            "val": ((card.get("metrics") or {}).get("val") or {}).get("overall"),
            "baseline_coco_test": (((card.get("baseline_coco_yolov8n") or {}).get("test")) or {}).get("overall"),
            "speed": card.get("speed"),
            "counting_benchmark": card.get("counting_benchmark"),
            "training": {k: (card.get("training") or {}).get(k)
                         for k in ("epochs_requested", "epochs_completed", "best_epoch", "hardware")},
        },
    }
    DOCS.mkdir(exist_ok=True)
    (DOCS / "benchmarks.json").write_text(json.dumps(payload, indent=2), encoding="utf-8")

    print("| scenario | records | adaptive avg wait | fixed avg wait | improvement | max wait (adaptive) | safety |")
    print("|---|---|---|---|---|---|---|")
    for row in controller:
        a, f, imp = row["adaptive"], row["fixed_time"], row["improvement_pct"]
        print(f"| {row['scenario']} | {row['records']} | {a['avg_wait_s']} s | {f['avg_wait_s']} s | "
              f"{imp['avg_wait_pct']:+.1f}% | {a['max_wait_s']} s | {'pass' if a['safety']['passed'] else 'FAIL'} |")
    print()
    test = payload["model"]["test"] or {}
    print("model:", {k: test.get(k) for k in ("precision", "recall", "map50", "map50_95")})
    print("wrote", DOCS / "benchmarks.json")


if __name__ == "__main__":
    main()
