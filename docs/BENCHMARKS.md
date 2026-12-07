# Benchmarks

Every number on this page was measured on the machine described below from the code in this
repository. `docs/benchmarks.json` holds the machine-readable version (controller runs + a copy of
the model metrics); regenerate it with

```powershell
.venv\Scripts\python.exe ml\scripts\benchmarks.py
```

Nothing here is a claim about a real intersection: the controller numbers replay **generated**
demand (the seeded presets in `sample_data/scenarios`, reproducible from the preset name and seed),
and the detector numbers are measured on held-out datasets and on the demo clips.

## Environment

| Item | Value |
|---|---|
| CPU / RAM | Windows 11, 15.4 GB RAM |
| GPU | NVIDIA GeForce RTX 3060 Laptop GPU, 6 GB |
| Python / PyTorch | 3.13 / 2.11.0+cu128 |
| Ultralytics | 8.4.227 |
| Weights | `models/traffic_yolov8n.pt` — 6.5 MB, 3,138,732 parameters, 8.75 GFLOPs @ 640 |

## Dataset

UA-DETRAC (traffic-camera frames, Beijing/Tianjin) plus the COCO-2017 motorcycle subset, remapped to
four classes. The split is by UA-DETRAC sequence (no clip appears in two splits), weather-stratified
into val/test; COCO train2017 images go to train, val2017 to val/test.

| Split | Images | car | motorcycle | bus | truck | Total boxes |
|---|---|---|---|---|---|---|
| train | 7,695 | 42,469 | 4,115 | 2,602 | 725 | 49,911 |
| val | 1,236 | 12,341 | 154 | 1,485 | 400 | 14,380 |
| test | 1,156 | 11,175 | 145 | 1,404 | 308 | 13,032 |

Trucks are ~1.5 % of the training boxes, which is why truck recall is the weakest class (below).

## Model performance

Training was fine-tuned from COCO-pretrained YOLOv8n in three stages (2 + 12 + 30 epochs) on the
same dataset; the final run is `ml/runs/traffic_yolov8n_stage3` (30 epochs requested, 30 completed,
best epoch 29, 33.3 min). Image size 640, batch 16, AdamW chosen by Ultralytics, cosine LR,
mosaic disabled for the last 8 epochs, seed 0.

### Held-out test split (1,156 images, 13,032 instances)

| Model | Precision | Recall | mAP@0.5 | mAP@0.5:0.95 |
|---|---|---|---|---|
| **Fine-tuned YOLOv8n (this project)** | **0.837** | 0.553 | **0.6435** | **0.4522** |
| COCO-pretrained YOLOv8n, vehicle classes only (baseline) | 0.6253 | 0.5878 | 0.6000 | 0.4182 |

Per class (fine-tuned, test split):

| Class | Precision | Recall | mAP@0.5 | mAP@0.5:0.95 |
|---|---|---|---|---|
| car | 0.9538 | 0.7513 | 0.8558 | 0.6029 |
| bus | 0.9427 | 0.7389 | 0.8634 | 0.6225 |
| motorcycle | 0.7002 | 0.5172 | 0.6033 | 0.3936 |
| truck | 0.7513 | 0.2045 | 0.2514 | 0.1899 |

Validation split (1,236 images): precision 0.7587, recall 0.6597, mAP@0.5 0.7128, mAP@0.5:0.95 0.4991.

**Interpretation.** The fine-tune is clearly ahead of COCO YOLOv8n on mAP and precision, slightly
behind on recall. The precision/recall trade-off is visible in the demo: fewer false positives,
slightly fewer very small/far vehicles. Truck recall (0.20) is limited by the 725 training boxes and
by UA-DETRAC folding vans and other vehicles into "others→truck"; it is the first class to improve
with more truck data.

### Speed

| Measurement | Value |
|---|---|
| Inference on the test split (batch 16, GPU, NMS excluded) | 2.5 ms / image (`metrics.test.speed_ms`) |
| Detection + ByteTrack on the two demo clips (960×540) | 37–42 fps end-to-end, ~14 ms/frame inference |
| Video pipeline on a 21.6 s / 540-frame clip | 23.48 s processing at 23.0 fps including annotation, plus 1.25 s H.264 transcode (session `summary.processing_seconds` / `processing_fps` / `transcode_seconds`) |

Image size trade-off (same weights, validation split): at `imgsz=640` mAP@0.5 is 0.7128 and inference
2.47 ms/image; at `imgsz=800` mAP@0.5 is 0.7181 (+0.0053) and inference 3.06 ms/image (+24 %).
The app defaults to 640 and lets the upload form choose up to 1920, so a demo can trade speed for
accuracy without retraining.

## Counting benchmark (held-out video clips)

Two UA-DETRAC sequences that are not in training, with ground-truth track IDs
(`sample_data/videos/ground_truth.json`). "Moving" counts tracks whose bottom-centre travelled at
least 3 % of the frame diagonal (mirrors `MOVED_FRACTION` in the analyzer); "all tracks" also counts
parked vehicles and static false positives. Ignored regions are excluded, as in the dataset.

| Model | Clip | GT unique | Moving | Moving error | All tracks | Frame count MAE | FPS |
|---|---|---|---|---|---|---|---|
| Fine-tuned | MVI_39501 (cloudy) | 28 | 39 | +39.3 % | 93 | 2.55 | 37.2 |
| Fine-tuned | MVI_40774 (night) | 17 | 26 | +52.9 % | 38 | 0.58 | 40.4 |
| COCO baseline | MVI_39501 (cloudy) | 28 | 33 | +17.9 % | 52 | 3.25 | 41.6 |
| COCO baseline | MVI_40774 (night) | 17 | 19 | +11.8 % | 32 | 0.51 | 42.5 |

**Caveats, stated plainly.**

- UA-DETRAC ground truth annotates vehicles it tracks; parked cars along the kerb are not annotated.
  Our pipeline counts them, which is why "all tracks" is much larger than the GT and why frame-count
  MAE is positive on the cloudy clip (the scene has parked vehicles).
- The benchmark excludes UA-DETRAC's ignored regions; the live app has no such mask, so a session in
  the UI reports even more tracks than the benchmark (e.g. 171 on the cloudy clip).
- The moving-vehicle count is the number to compare with the GT. It is systematically high because a
  parked car that jitters by more than 3 % of the diagonal over its lifetime is classified as moving.
- On the live app the per-interval direction counts are unique track IDs in that zone, so parked
  vehicles contribute to demand as well. Occupancy reflects them too.
- COCO baseline happens to count moving vehicles closer to GT here (fewer detections overall), while
  its detection quality is worse (higher frame MAE, lower mAP). Both facts are reported, not hidden.

This is a small, honest benchmark: 2 clips, 45 ground-truth vehicles. It is enough to show the
pipeline works end to end, not enough to claim a general counting accuracy.

## Adaptive signal control

Method: the deterministic controller (1 s ticks, four-phase plan, defaults below) replays a 300 s
scenario generated by the project's seeded presets (60 records at 5 s). The same records are replayed
through the fixed-time plan (`mode=fixed`, 30 s green per phase) as the baseline. Improvement is
`(fixed − adaptive) / fixed`; positive is better.

| Scenario | Adaptive avg wait | Fixed avg wait | Improvement | Adaptive max wait | Fixed max wait | Switches (adaptive/fixed) | Total delay (veh·s) | Safety |
|---|---|---|---|---|---|---|---|---|
| doc_example | 41.72 s | 70.89 s | +41.1 % | 125 s | 110 s | 11 / 8 | 19,655 vs 24,062 | pass |
| rush_hour | 85.28 s | 94.67 s | +9.9 % | 125 s | 110 s | 10 / 8 | 29,555 vs 30,652 | pass |
| heavy_north_south | 71.78 s | 81.33 s | +11.7 % | 140 s | 110 s | 8 / 8 | 25,099 vs 29,575 | pass |
| changing | 38.82 s | 75.94 s | +48.9 % | 125 s | 110 s | 7 / 8 | 8,567 vs 14,642 | pass |

Controller configuration: `four_phase`, min green 10 s, max green 60 s, yellow 3 s, all-red 2 s,
2 lanes, saturation flow 0.5 veh/s/lane, weights count 1.0 / density 8.0 / occupancy 20.0 / wait 0.4,
`max_wait` 120 s, `preempt_ratio` 2.0.

- Determinism: each scenario was run twice; the `decision_hash` matched in all four cases and in both
  modes (also enforced by `backend/tests/test_signal_controller.py`).
- Safety: no conflicting greens, every green→red transition passes through yellow and all-red, greens
  stay within min/max while another approach waits — re-checked from the recorded signal trace.
- Max wait is slightly **higher** than fixed-time in these runs: the adaptive controller holds green
  for a heavy approach up to `max_green`, and the fixed plan rotates every 30 s. Average wait and
  total delay are lower in every scenario. This is the honest trade-off; the starvation guard caps
  any approach's wait at ~`max_wait` (125–140 s here, slightly above 120 s because a phase cannot be
  interrupted mid-green).

## 3D simulation

`node frontend/src/simulation/engine.selftest.mjs` → **46/46 checks pass** on a fixed step of 0.1 s:

- determinism: the same run + config reproduces the same frame states and decisions;
- seek identity: jumping to `t` equals replaying from 0 (forward and backward);
- no red-light crossing, no junction-box entry on red, no conflicting green pairs;
- at most 14 rendered vehicles per approach, displayed counts match the scaled record;
- displayed lamps match the stored signal history; timeline record index matches the record.

Performance measured by the self-test: a 3600 s run (36,000 steps) seeks in ~170 ms forward and
~86 ms backward on the development machine (measured 168–176 ms and 85–89 ms over repeated runs);
playback itself runs at 60 fps because it advances the engine incrementally.

## Not measured

| Benchmark from the project document | Status |
|---|---|
| Density-classification accuracy (low/medium/high) | **Not measured** — the demo clips have no labelled density levels. The thresholds are documented in `docs/SPEC.md` §6 |
| Tracking reliability (ID switches per vehicle) | Not measured directly; the counting benchmark above is the proxy |
| Real-world deployment latency | Not measured — the benchmarks use a laptop GPU; a CPU deployment is 10–20× slower |
| Field validation of signal timings | Out of scope: the controller is simulated on recorded demand |
| Database write throughput | Not benchmarked; SQLite/Postgres are used transactionally, one video job at a time |
