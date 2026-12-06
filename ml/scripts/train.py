"""
Fine-tune a COCO-pretrained YOLOv8n on the traffic dataset (car, motorcycle, bus, truck).

    .venv\\Scripts\\python ml\\scripts\\train.py                 # defaults from the project document
    .venv\\Scripts\\python ml\\scripts\\train.py --epochs 30 --batch 16

The best checkpoint is copied to models/traffic_yolov8n.pt, which the FastAPI
backend loads automatically.
"""
from __future__ import annotations

import argparse
import json
import shutil
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DATA = ROOT / "ml" / "datasets" / "traffic4" / "data.yaml"
RUNS = ROOT / "ml" / "runs"
MODELS = ROOT / "models"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default=str(MODELS / "yolov8n.pt"), help="pretrained starting weights")
    ap.add_argument("--data", default=str(DATA))
    ap.add_argument("--epochs", type=int, default=50)
    ap.add_argument("--imgsz", type=int, default=640)
    ap.add_argument("--batch", type=int, default=16)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--patience", type=int, default=15)
    ap.add_argument("--device", default="0")
    ap.add_argument("--name", default="traffic_yolov8n")
    ap.add_argument("--resume", action="store_true")
    args = ap.parse_args()

    from ultralytics import YOLO

    t0 = time.time()
    if args.resume:
        last = RUNS / args.name / "weights" / "last.pt"
        model = YOLO(str(last))
        model.train(resume=True)
    else:
        model = YOLO(args.model)
        model.train(
            data=args.data,
            epochs=args.epochs,
            imgsz=args.imgsz,
            batch=args.batch,
            workers=args.workers,
            device=args.device,
            patience=args.patience,
            project=str(RUNS),
            name=args.name,
            exist_ok=True,
            pretrained=True,
            optimizer="auto",       # Ultralytics default (SGD/AdamW chosen automatically)
            seed=0,
            deterministic=True,
            cos_lr=False,
            close_mosaic=10,
            amp=True,
            plots=True,
            verbose=True,
        )
    run_dir = RUNS / args.name
    best = run_dir / "weights" / "best.pt"
    MODELS.mkdir(exist_ok=True)
    shutil.copy2(best, MODELS / "traffic_yolov8n.pt")
    info = {
        "run_dir": str(run_dir.relative_to(ROOT)),
        "train_seconds": round(time.time() - t0, 1),
        "args": vars(args),
        "finished_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    (run_dir / "train_info.json").write_text(json.dumps(info, indent=2))
    print(f"Saved fine-tuned weights to {MODELS / 'traffic_yolov8n.pt'}  ({info['train_seconds'] / 60:.1f} min)")


if __name__ == "__main__":
    main()
