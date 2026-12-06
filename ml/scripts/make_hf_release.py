"""
Assemble the Hugging Face model release folder (ml/hf_release/) from the trained weights,
model_card.json and plots. Upload it with the hf CLI:

    .venv\\Scripts\\python ml\\scripts\\make_hf_release.py
    hf repos create <user>/traffic-yolov8n-vehicles --type model
    hf upload <user>/traffic-yolov8n-vehicles ml/hf_release .
"""
from __future__ import annotations

import json
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MODELS = ROOT / "models"
OUT = ROOT / "ml" / "hf_release"


def table(rows, cols):
    head = "| " + " | ".join(c[1] for c in cols) + " |\n|" + "---|" * len(cols) + "\n"
    return head + "".join("| " + " | ".join(str(r.get(c[0], "")) for c in cols) + " |\n" for r in rows)


def main():
    card = json.loads((MODELS / "model_card.json").read_text())
    if OUT.exists():
        shutil.rmtree(OUT)
    (OUT / "plots").mkdir(parents=True)
    shutil.copy2(MODELS / "traffic_yolov8n.pt", OUT / "traffic_yolov8n.pt")
    if (MODELS / "traffic_yolov8n.onnx").exists():
        shutil.copy2(MODELS / "traffic_yolov8n.onnx", OUT / "traffic_yolov8n.onnx")
    shutil.copy2(MODELS / "model_card.json", OUT / "metrics.json")
    wanted = ["train_results.png", "test_confusion_matrix_normalized.png", "test_BoxPR_curve.png",
              "test_val_batch0_pred.jpg", "train_labels.jpg"]
    for f in (MODELS / "plots").iterdir():
        if f.name in wanted:
            shutil.copy2(f, OUT / "plots" / f.name)

    t = card["metrics"]["test"]
    b = card["baseline_coco_yolov8n"]["test"]
    ds = card["dataset"]["splits"]
    per = [{**r, "baseline_map50": next((x["map50"] for x in b["per_class"] if x["class"] == r["class"]), "")}
           for r in t["per_class"]]
    counting = card.get("counting_benchmark", [])
    sp = t.get("speed_ms") or {}
    speed_md = " · ".join(f"{k} {sp[k]:.2f} ms" for k in ("preprocess", "inference", "postprocess")
                          if isinstance(sp.get(k), (int, float)))
    plots_md = "".join(f"![{p.stem}](plots/{p.name})\n\n" for p in sorted((OUT / "plots").iterdir()))

    readme = f"""---
license: cc-by-nc-sa-3.0
library_name: ultralytics
pipeline_tag: object-detection
tags:
  - yolov8
  - object-detection
  - vehicle-detection
  - traffic
  - ua-detrac
  - ultralytics
datasets:
  - ShantyCam/ua-detrac
---

# Traffic vehicle detector — fine-tuned YOLOv8n (car, motorcycle, bus, truck)

Small, fast CNN detector for traffic-camera video, part of the project
**"AI-Powered Intelligent Traffic Monitoring and Adaptive Signal Control System Using CNN"**.
It powers vehicle detection, ByteTrack tracking/counting and traffic-density estimation; the counts feed an
adaptive four-way traffic-signal controller and a 3D simulation.

- **Architecture:** {card['architecture']}
- **Parameters:** {card['parameters']:,} · **GFLOPs:** {card['gflops']} · **Weights:** {card['weights_size_mb']} MB
- **Start point:** {card['base_weights']}
- **Classes:** {', '.join(card['classes'])}
- **Trained on:** {card['training']['hardware']}, {card['training']['epochs_completed']} epochs (best epoch {card['training']['best_epoch']}), imgsz {card['training']['imgsz']}, batch {card['training']['batch']}, {card['training']['train_minutes']} min

## Results on the held-out test split

The test split contains UA-DETRAC sequences that never appear in training (sequence-level split) plus COCO val2017 motorcycle images.

| model | precision | recall | mAP@0.5 | mAP@0.5:0.95 |
|---|---|---|---|---|
| **this model (fine-tuned)** | {t['overall']['precision']} | {t['overall']['recall']} | **{t['overall']['map50']}** | **{t['overall']['map50_95']}** |
| COCO YOLOv8n (no fine-tuning) | {b['overall']['precision']} | {b['overall']['recall']} | {b['overall']['map50']} | {b['overall']['map50_95']} |

Per class (fine-tuned) with the COCO baseline's mAP@0.5 for comparison:

{table(per, [("class", "class"), ("precision", "precision"), ("recall", "recall"), ("map50", "mAP@0.5"), ("map50_95", "mAP@0.5:0.95"), ("baseline_map50", "baseline mAP@0.5")])}
Inference speed per image at {card['training']['imgsz']} px (test split, {card['training']['hardware']}): {speed_md} — NMS is counted inside postprocess.

## Vehicle counting on held-out videos (ByteTrack)

{table(counting, [("model", "model"), ("video", "video"), ("weather", "weather"), ("gt_unique_vehicles", "GT vehicles"), ("pred_unique_vehicles", "all tracks"), ("pred_unique_moving", "moving"), ("unique_moving_pct_error", "moving error %"), ("frame_count_mae", "per-frame count MAE"), ("end_to_end_fps", "FPS")]) if counting else "_not run_"}

UA-DETRAC ground truth counts vehicles it annotates (parked cars along the kerb are not annotated), so "all tracks" is larger than the GT; "moving" keeps tracks that travelled at least 3% of the frame diagonal and is the number to compare.

## Dataset

{card['dataset']['name']}

| split | images | boxes |
|---|---|---|
| train | {ds['train']['images']} | {ds['train']['total_boxes']} |
| val | {ds['val']['images']} | {ds['val']['total_boxes']} |
| test | {ds['test']['images']} | {ds['test']['total_boxes']} |

{card['dataset']['split_policy']}

Sources: UA-DETRAC (CC BY-NC-SA 3.0) — class mapping car+van→car, bus→bus, others→truck, ignored regions masked;
COCO 2017 (CC BY 4.0 annotations) — images containing motorcycles.

## Usage

```python
from ultralytics import YOLO
model = YOLO("traffic_yolov8n.pt")
results = model.track("traffic.mp4", tracker="bytetrack.yaml", conf=0.3)
```

## Limitations

""" + "".join(f"- {n}\n" for n in card["notes"]) + f"""- Trained for research/education. Not validated for real-world traffic-signal control.
- Because UA-DETRAC is CC BY-NC-SA, use of these weights should stay non-commercial.

## Training curves and evaluation plots

{plots_md}"""
    (OUT / "README.md").write_text(readme, encoding="utf-8")
    print("release folder:", OUT)
    for f in sorted(OUT.rglob("*")):
        if f.is_file():
            print(f"  {f.relative_to(OUT)}  {f.stat().st_size / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
