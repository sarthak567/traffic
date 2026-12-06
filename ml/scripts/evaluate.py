"""
Evaluate the fine-tuned detector and write models/model_card.json + models/plots/.

Measures (all on data the model never trained on):
  1. Detection metrics on the held-out TEST split (precision, recall, mAP@0.5, mAP@0.5:0.95,
     per class, speed) for the fine-tuned model.
  2. The same metrics for the original COCO-pretrained YOLOv8n (baseline, classes remapped).
  3. Counting benchmark on the held-out UA-DETRAC demo videos: per-frame vehicle-count MAE and
     unique-vehicle count (ByteTrack) versus the ground-truth track IDs.

    .venv\\Scripts\\python ml\\scripts\\evaluate.py
"""
from __future__ import annotations

import csv
import json
import os
import pickle
import shutil
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DS = ROOT / "ml" / "datasets"
DATA = DS / "traffic4" / "data.yaml"
RUNS = ROOT / "ml" / "runs"
MODELS = ROOT / "models"
PLOTS = MODELS / "plots"
VIDEOS = ROOT / "sample_data" / "videos"
CLASSES = ["car", "motorcycle", "bus", "truck"]
COCO_IDS = {0: 2, 1: 3, 2: 5, 3: 7}          # our class -> COCO class id


def det_metrics(m, names: dict[int, str], keep: dict[int, str] | None = None) -> dict:
    """Turn an ultralytics DetMetrics into plain JSON. keep maps model class id -> our name."""
    box = m.box
    per = []
    for j, ci in enumerate(box.ap_class_index):
        ci = int(ci)
        name = keep.get(ci) if keep else names[ci]
        if name is None:
            continue
        per.append({"class": name, "precision": round(float(box.p[j]), 4), "recall": round(float(box.r[j]), 4),
                    "map50": round(float(box.ap50[j]), 4), "map50_95": round(float(box.ap[j]), 4)})
    per.sort(key=lambda x: CLASSES.index(x["class"]))
    return {"overall": {"precision": round(float(box.mp), 4), "recall": round(float(box.mr), 4),
                        "map50": round(float(box.map50), 4), "map50_95": round(float(box.map), 4)},
            "per_class": per,
            "speed_ms": {k: round(float(v), 2) for k, v in m.speed.items()}}


def build_coco_id_dataset() -> Path:
    """Copy of the test split with labels remapped to COCO class ids (images hard-linked)."""
    src = DS / "traffic4"
    dst = DS / "traffic4_cocoids"
    (dst / "images" / "test").mkdir(parents=True, exist_ok=True)
    (dst / "labels" / "test").mkdir(parents=True, exist_ok=True)
    for img in (src / "images" / "test").glob("*.jpg"):
        t = dst / "images" / "test" / img.name
        if not t.exists():
            try:
                os.link(img, t)
            except OSError:
                shutil.copy2(img, t)
    for lbl in (src / "labels" / "test").glob("*.txt"):
        lines = []
        for line in lbl.read_text().splitlines():
            p = line.split()
            if p:
                lines.append(" ".join([str(COCO_IDS[int(p[0])])] + p[1:]))
        (dst / "labels" / "test" / lbl.name).write_text("\n".join(lines) + ("\n" if lines else ""))
    from ultralytics import YOLO
    names = YOLO(str(MODELS / "yolov8n.pt")).names
    yaml = f"path: {dst.as_posix()}\ntrain: images/test\nval: images/test\ntest: images/test\nnames:\n" + \
        "".join(f"  {i}: {n}\n" for i, n in names.items())
    (dst / "data.yaml").write_text(yaml)
    return dst / "data.yaml"


def in_boxes(x: float, y: float, boxes) -> bool:
    return any(l <= x <= l + w and t <= y <= t + h for (l, t, w, h) in boxes)


def counting_benchmark(weights: Path, label: str, coco: bool) -> list[dict]:
    import cv2
    from ultralytics import YOLO
    gt_all = json.loads((VIDEOS / "ground_truth.json").read_text())
    meta = pickle.load(open(DS / "cache" / "detrac_meta.pkl", "rb"))
    out = []
    for vid_name, gt in gt_all.items():
        model = YOLO(str(weights))              # fresh tracker per video
        names = model.names
        allowed = [2, 3, 5, 7] if coco else [0, 1, 2, 3]
        to_ours = {2: "car", 3: "motorcycle", 5: "bus", 7: "truck"} if coco else {i: n for i, n in names.items()}
        seq_meta = meta[gt["sequence"]]
        ign = seq_meta["ignored"]
        cap = cv2.VideoCapture(str(VIDEOS / vid_name))
        frame_i = 0
        track_frames: dict[int, int] = {}
        track_cls: dict[int, dict] = {}
        track_pts: dict[int, list[tuple[float, float]]] = {}
        abs_err = 0.0
        n_frames = 0
        t0 = time.time()
        inf_ms = 0.0
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            frame_i += 1
            r = model.track(frame, persist=True, tracker="bytetrack.yaml", conf=0.3, iou=0.5,
                            classes=allowed, verbose=False, imgsz=640)[0]
            inf_ms += r.speed.get("inference", 0.0)
            pred_in_frame = 0
            if r.boxes is not None and len(r.boxes):
                xyxy = r.boxes.xyxy.cpu().numpy()
                cls = r.boxes.cls.cpu().numpy().astype(int)
                ids = r.boxes.id.cpu().numpy().astype(int) if r.boxes.id is not None else [None] * len(cls)
                for (x1, y1, x2, y2), c, tid in zip(xyxy, cls, ids):
                    cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
                    if in_boxes(cx, cy, ign):
                        continue
                    pred_in_frame += 1
                    if tid is not None:
                        track_frames[tid] = track_frames.get(tid, 0) + 1
                        track_cls.setdefault(tid, {}).setdefault(to_ours.get(c, "car"), 0)
                        track_cls[tid][to_ours.get(c, "car")] += 1
                        track_pts.setdefault(tid, []).append((cx, cy))
            gt_boxes = seq_meta["frames"].get(frame_i, [])
            gt_in_frame = sum(1 for t in gt_boxes
                              if not in_boxes(t["box"][0] + t["box"][2] / 2, t["box"][1] + t["box"][3] / 2, ign))
            abs_err += abs(pred_in_frame - gt_in_frame)
            n_frames += 1
        cap.release()
        el = time.time() - t0
        confirmed = [t for t, n in track_frames.items() if n >= 3]   # ignore 1-2 frame flickers
        width, height = gt.get("width") or 960, gt.get("height") or 540
        diag = float((width ** 2 + height ** 2) ** 0.5)

        def travel(tid: int) -> float:
            pts = track_pts[tid]
            xs, ys = [p[0] for p in pts], [p[1] for p in pts]
            return float(((max(xs) - min(xs)) ** 2 + (max(ys) - min(ys)) ** 2) ** 0.5)

        moving = [t for t in confirmed if travel(t) >= 0.03 * diag]   # mirrors MOVED_FRACTION in the analyzer
        by_cls: dict[str, int] = {}
        for t in confirmed:
            c = max(track_cls[t].items(), key=lambda kv: kv[1])[0]
            by_cls[c] = by_cls.get(c, 0) + 1
        pred_u = len(confirmed)
        gt_u = gt["gt_unique_vehicles"]
        out.append({
            "model": label, "video": vid_name, "weather": gt["weather"], "frames": n_frames,
            "gt_unique_vehicles": gt_u, "pred_unique_vehicles": pred_u,
            "pred_unique_moving": len(moving),
            "unique_moving_abs_error": abs(len(moving) - gt_u),
            "unique_moving_pct_error": round(100 * abs(len(moving) - gt_u) / max(gt_u, 1), 1),
            "unique_abs_error": abs(pred_u - gt_u), "unique_pct_error": round(100 * abs(pred_u - gt_u) / max(gt_u, 1), 1),
            "frame_count_mae": round(abs_err / max(n_frames, 1), 3),
            "pred_unique_by_class": by_cls, "gt_unique_by_class": gt.get("gt_unique_by_class", {}),
            "end_to_end_fps": round(n_frames / el, 1), "avg_inference_ms": round(inf_ms / max(n_frames, 1), 2),
        })
        print(f"[count] {label} {vid_name}: GT {gt_u} vs pred {pred_u} (moving {len(moving)}), "
              f"frame MAE {out[-1]['frame_count_mae']}, {out[-1]['end_to_end_fps']} fps")
    return out


# Only the plots that explain the result; ultralytics also writes many batch previews.
KEEP_PLOTS = {"results.png", "labels.jpg", "confusion_matrix.png", "confusion_matrix_normalized.png",
              "train_batch0.jpg", "train_batch1.jpg", "train_batch2.jpg"}
KEEP_PREFIXES = ("val_batch0_", "val_batch1_", "val_batch2_")


def keep_plot(name: str) -> bool:
    return name in KEEP_PLOTS or name.endswith("curve.png") or name.startswith(KEEP_PREFIXES)


def copy_plots(train_dir: Path, test_dir: Path | None):
    PLOTS.mkdir(parents=True, exist_ok=True)
    for f in PLOTS.glob("*"):
        f.unlink()
    for src_dir, prefix in ((train_dir, "train_"), (test_dir, "test_")):
        if not src_dir or not src_dir.exists():
            continue
        for f in sorted(src_dir.iterdir()):
            if f.suffix.lower() in (".png", ".jpg") and keep_plot(f.name):
                shutil.copy2(f, PLOTS / f"{prefix}{f.name}")


def training_history(train_dir: Path) -> list[dict]:
    p = train_dir / "results.csv"
    if not p.exists():
        return []
    rows = []
    with open(p, newline="") as fh:
        for r in csv.DictReader(fh):
            r = {k.strip(): v for k, v in r.items()}
            g = lambda k: round(float(r[k]), 5) if k in r and r[k] not in ("", None) else None  # noqa: E731
            rows.append({"epoch": int(float(r["epoch"])), "time": g("time"), "train_box_loss": g("train/box_loss"),
                         "train_cls_loss": g("train/cls_loss"), "val_box_loss": g("val/box_loss"),
                         "val_cls_loss": g("val/cls_loss"), "precision": g("metrics/precision(B)"),
                         "recall": g("metrics/recall(B)"), "map50": g("metrics/mAP50(B)"),
                         "map50_95": g("metrics/mAP50-95(B)")})
    return rows


def main():
    import argparse
    import torch
    import ultralytics
    from ultralytics import YOLO

    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--run", default="traffic_yolov8n", help="training run under ml/runs to score (history + plots)")
    ap.add_argument("--weights", default=str(MODELS / "traffic_yolov8n.pt"), help="weights file to evaluate")
    args = ap.parse_args()

    weights = Path(args.weights)
    train_dir = RUNS / args.run
    model = YOLO(str(weights))
    model.info(verbose=False)
    n_params = int(sum(prm.numel() for prm in model.model.parameters()))
    try:
        from ultralytics.utils.torch_utils import get_flops

        gflops = round(float(get_flops(model.model, 640)), 2)
    except Exception:  # noqa: BLE001 - informational only
        gflops = None

    print("== fine-tuned: val split")
    m_val = model.val(data=str(DATA), split="val", imgsz=640, batch=16, plots=False, verbose=False,
                      project=str(RUNS), name="eval_val", exist_ok=True)
    print("== fine-tuned: test split")
    m_test = model.val(data=str(DATA), split="test", imgsz=640, batch=16, plots=True, verbose=False,
                       project=str(RUNS), name="eval_test", exist_ok=True)
    print("== COCO baseline: test split")
    coco_yaml = build_coco_id_dataset()
    base = YOLO(str(MODELS / "yolov8n.pt"))
    m_base = base.val(data=str(coco_yaml), split="test", imgsz=640, batch=16, plots=False, verbose=False,
                      classes=[2, 3, 5, 7], project=str(RUNS), name="eval_test_coco_baseline", exist_ok=True)
    keep = {2: "car", 3: "motorcycle", 5: "bus", 7: "truck"}

    counting = []
    if (VIDEOS / "ground_truth.json").exists():
        counting += counting_benchmark(weights, "fine-tuned YOLOv8n", coco=False)
        counting += counting_benchmark(MODELS / "yolov8n.pt", "COCO YOLOv8n (baseline)", coco=True)

    stats = json.loads((DS / "traffic4" / "dataset_stats.json").read_text())
    tinfo = json.loads((train_dir / "train_info.json").read_text()) if (train_dir / "train_info.json").exists() else {}
    args_yaml = (train_dir / "args.yaml").read_text() if (train_dir / "args.yaml").exists() else ""
    hist = training_history(train_dir)
    train_minutes = None
    if (train_dir / "results.csv").exists():
        train_minutes = round(float((hist[-1].get("time") or 0)) / 60, 1) if hist and hist[-1].get("time") else None
    best = max(hist, key=lambda r: (0.1 * (r["map50"] or 0) + 0.9 * (r["map50_95"] or 0))) if hist else {}

    def arg(k, default=None):
        for line in args_yaml.splitlines():
            if line.startswith(k + ":"):
                return line.split(":", 1)[1].strip()
        return default

    det = {"val": det_metrics(m_val, model.names), "test": det_metrics(m_test, model.names)}
    infer_ms = (det["test"]["speed_ms"] or {}).get("inference")
    card = {
        "trained": True,
        "model_name": "traffic_yolov8n",
        "architecture": "YOLOv8n (CNN backbone CSPDarknet + PAN neck + decoupled anchor-free head)",
        "base_weights": "yolov8n.pt — COCO-2017 pretrained (Ultralytics)",
        "finetune_started_from": arg("model", "models/yolov8n.pt"),
        "framework": f"Ultralytics {ultralytics.__version__} / PyTorch {torch.__version__}",
        "parameters": n_params, "gflops": gflops,
        "weights_size_mb": round(weights.stat().st_size / 1e6, 2),
        "classes": CLASSES,
        "dataset": {
            "name": "traffic4 — UA-DETRAC (sequence-level split) + COCO-2017 motorcycle subset",
            "sources": [
                {"name": "UA-DETRAC", "url": "https://detrac-db.rit.albany.edu/", "license": "CC BY-NC-SA 3.0",
                 "use": "traffic-camera frames 960x540 from 100 sequences (Beijing/Tianjin); classes car+van->car, bus->bus, others->truck; ignored regions masked"},
                {"name": "COCO 2017", "url": "https://cocodataset.org/", "license": "CC BY 4.0 (annotations)",
                 "use": "images containing motorcycles (UA-DETRAC has no motorcycle class); car/bus/truck boxes kept too"},
            ],
            "split_policy": "UA-DETRAC train sequences -> train; the 40 official UA-DETRAC test sequences are split "
                            "by sequence (weather-stratified) into val and test, so no camera clip is in two splits. "
                            "COCO: train2017 images -> train, val2017 images -> val/test.",
            **stats,
        },
        "training": {
            "epochs_requested": int(arg("epochs", 0) or 0), "epochs_completed": len(hist),
            "best_epoch": best.get("epoch"), "imgsz": int(arg("imgsz", 640) or 640), "batch": int(arg("batch", 16) or 16),
            "optimizer": arg("optimizer", "auto"), "patience": arg("patience"),
            "augmentation": (f"Ultralytics defaults: mosaic (off for the last {arg('close_mosaic', '10')} epochs), "
                             "HSV jitter, random scale/translate, horizontal flip"),
            "train_minutes": round(tinfo["train_seconds"] / 60, 1) if tinfo else train_minutes,
            "hardware": torch.cuda.get_device_name(0) if torch.cuda.is_available() else "CPU",
            "history": hist,
        },
        "metrics": det,
        "speed": {
            "inference_ms": infer_ms,
            "fps": round(1000 / infer_ms, 1) if infer_ms else None,
            "measured_on": "test split, imgsz 640, batch 16 (GPU)",
        },
        "baseline_coco_yolov8n": {"test": det_metrics(m_base, base.names, keep)},
        "counting_benchmark": counting,
        "notes": [
            "All numbers are measured on held-out data (test split / held-out video sequences) on the machine listed under hardware.",
            "UA-DETRAC labels van as its own class; here vans are merged into 'car'. The COCO baseline sometimes calls vans 'truck', which lowers its car/truck scores.",
            "Motorcycle metrics come only from COCO images (no traffic-camera motorcycle data was available), so motorcycle performance on CCTV footage may be lower.",
            "Unique-vehicle counts use ByteTrack tracks seen in >= 3 frames, excluding UA-DETRAC ignored regions (which have no ground truth).",
        ],
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    (MODELS / "model_card.json").write_text(json.dumps(card, indent=2))
    copy_plots(train_dir, RUNS / "eval_test")
    print(json.dumps({"test": card["metrics"]["test"]["overall"],
                      "baseline_test": card["baseline_coco_yolov8n"]["test"]["overall"]}, indent=2))
    print("wrote", MODELS / "model_card.json")


if __name__ == "__main__":
    main()
