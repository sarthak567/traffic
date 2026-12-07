# Demo walkthrough (for the project review)

A 10-minute path through the system, in the order that tells the story: video → records →
database → adaptive control → 3D simulation. Every number quoted below is either measured on this
machine or explicitly marked synthetic input (the controller percentages replay generated demand);
the full tables and caveats are in `docs/BENCHMARKS.md`.

## 0. Prepare (once, before the review)

```powershell
.\setup.ps1            # first time only (or .\setup.ps1 -Cpu)
.venv\Scripts\python.exe scripts\seed_demo.py   # optional: fills the dashboard with demo data
.\start.ps1            # backend :8000 + frontend :5173, opens the browser
```

`seed_demo.py` creates three scenarios, one saved signal run and (unless `--no-video`) analyses
`sample_data/videos/detrac_MVI_39501_cloudy.mp4` through the real API. Delete `data\` and `storage\`
to start empty again.

The two clip files are gitignored (UA-DETRAC redistribution terms), so if this checkout has no
`sample_data/videos/*.mp4`, drop any traffic-camera MP4 into that folder or upload it straight from
the Monitor page — the pipeline is identical. `ground_truth.json` keeps the counting-benchmark
numbers reproducible from the original sequences.

Useful fallbacks: `.\start.ps1` needs the venv and `frontend\node_modules`; the backend alone is
`.venv\Scripts\python.exe -m uvicorn backend.app.main:app --port 8000` and then
<http://127.0.0.1:8000> serves the built UI, <http://127.0.0.1:8000/docs> the API.

## 1. Dashboard — `/` (30 s)

- KPI tiles: sessions, vehicles counted, measurements, scenarios, signal runs, alerts.
- Pipeline diagram "camera → detector → tracker → records → controller → 3D".
- Recent sessions / runs / alerts.
- **Say:** the video is the input; everything else in the system is driven by the records it produces.

## 2. Monitor — `/monitor` (2 min)

- Drag `sample_data/videos/detrac_MVI_39501_cloudy.mp4`; keep `intersection`, interval 5 s, conf 0.30,
  inference size `0` (auto: 640 for this SD clip, 1280 for HD footage such as the downloaded 720p
  intersection clip).
- Upload progress, then live processing progress (the job runs in one background worker).
- On a GPU the 21.6 s clip takes ~22 s; on CPU it takes minutes — do not wait in silence, explain
  the pipeline while it runs.
- When it completes the page opens the session automatically.

### Live camera instead of a file — `/live` (1 min, optional)

- Source `0` = the computer's webcam, `rtsp://…` = a phone IP-camera app, or the path of a clip to
  replay. Pick the interval (1 s writes one database row per second) and press **Start camera**.
- The preview shows boxes, track IDs, the four zones and the live counters; the right-hand table is
  the last 30 seconds, i.e. exactly the rows being written to `traffic_measurements`.
- **Say:** "this is the same detector and the same table as the uploaded video — the only difference
  is that frames arrive from a camera, so `/api/live/status` shows fps instead of progress."
- Point the camera at traffic (window, road, or a phone walking a car past it) before the review; a
  room with no vehicles legitimately reports 0. Stop it and open the session to show the stored
  per-second rows.
- If the demo machine has no camera, use a file: `source = sample_data/videos/detrac_MVI_39501_cloudy.mp4`
  replays the clip at native speed through the identical code path.

## 3. Session analytics — `/sessions/<id>` (2 min)

- Original vs annotated video: boxes with track IDs, classes, confidence, the four approach zones,
  the counting line, live counts in the HUD.
- KPIs: unique vehicles **split into moving vs static** (parked cars are not hidden), line crossings,
  peak interval, alerts, processing speed, inference time, duration, frames.
- Class distribution, per-approach counts over time, density/occupancy chart, records table.
- Alerts are rule-based: high density, congestion after two consecutive high intervals, and a
  stopped vehicle that *had moved before stopping* (parked cars are not reported).
- Download CSV (same format as the scenario upload → can be re-used as a test file).
- Buttons: **Run adaptive signal control**, **Open 3D simulation**.

## 4. Scenarios — `/scenarios` (1.5 min)

- Drag `sample_data/scenarios/doc_example.csv`: validation report (row numbers), preview table/chart,
  status `valid`, 60 records. The first record is exactly the example from the project document
  (N 60, S 10, E 20, W 5).
- Generate a preset (`rush_hour`, seed 7, 300 s, 5 s) — deterministic: the same seed gives the same file.
- Combine: pick single-approach sessions per direction to build a four-way scenario.
- **Two-file mode (module 2 of the document).** Upload
  `sample_data/scenarios/pair/horizontal_traffic.csv` (East-West) and
  `sample_data/scenarios/pair/vertical_traffic.csv` (North-South). The backend joins them on the
  shared timestamps — 5 matched, 0 missing — and stores one scenario with all four directions. The
  result card shows the preview and a button that opens `/signal` with the **two-phase** plan already
  selected, so the controller decides *East-West vs North-South* like the document asks: at 10:00:00
  the vertical road is heavier (75 vs 13), at 10:00:30 the horizontal road is (38 vs 27).
- Say clearly which inputs are yours and which are synthetic: the seven CSVs in
  `sample_data/scenarios/` come from the seeded preset generator ("Synthetic input" badge), the two
  `pair/` files are hand-written fixtures of the document's example table, and the **measurements
  from a video are always YOLO+ByteTrack output**.

## 5. Adaptive control — `/signal` (2.5 min)

- Source: the `rush_hour` scenario, defaults (four-phase, 10/60 s green, 3 s yellow, 2 s all-red).
- Run: intersection status, per-approach priorities, green allocation vs fixed-time, decision table
  with a reason on every row (initial / extend / gap-out / early termination / switch / starvation guard).
- Metrics vs fixed-time on the same demand: **+9.9 % average-wait improvement on `rush_hour`,
  +41 % on `doc_example`, +49 % on `changing`** (see `docs/BENCHMARKS.md`).
- Safety checks pass: never two conflicting greens, yellow + all-red between phases, greens within
  min/max, every approach served within `max_wait`.
- **Say:** the controller is deterministic — the same records and config always produce the same
  decisions and the same `decision_hash` (this is asserted in the test suite).

## 6. 3D simulation — `/simulation/<run_id>` (2 min)

- The scene replays the saved run: lamps come from the stored signal history, vehicle counts from
  the records, scaled 1:N above 14 models per approach.
- Start/pause, speed 0.5–8×, seek slider, decision stepping; a sync panel compares the record,
  the displayed vehicles and the backend signal at the current second.
- **Say:** the simulation never decides signals; it renders the decisions produced by the controller.
  The engine has a 46-check self-test (`node frontend/src/simulation/engine.selftest.mjs`) covering
  determinism, seek identity and zero red-light crossings.

## 7. Signal history — `/signal-history` (30 s)

- Saved runs with source and improvement; detail view with the decision log and a Gantt chart of
  signal states per direction.

## 8. Model and dataset — `/model` (1 min)

- Fine-tuned YOLOv8n on UA-DETRAC + COCO motorcycles, four classes; test mAP@0.5 **0.6435**
  (COCO baseline 0.600), mAP@0.5:0.95 **0.4522** (0.4182), precision **0.837**, ~2.5 ms/image.
- Per-class table (car 0.856, bus 0.863, motorcycle 0.603, truck 0.251 mAP@0.5 — truck is data-limited).
- Counting benchmark on two held-out clips, with the parked-vehicle caveat stated.
- Training plots served from `models/plots`; dataset composition from `dataset_stats.json`.

### Showing the data itself (optional, 1 min)

**The database, live in the browser** — read-only, so it cannot disturb the app:

```powershell
uv tool run --from datasette datasette data/traffic.db --host 127.0.0.1 --port 8001
# open http://127.0.0.1:8001/traffic — every table, row counts, and a SQL box
```

Good tables to open: `traffic_sessions` (one row per analysed video, with the JSON `summary`,
`params` and the storage keys), `traffic_measurements` (however many rows your own runs created: counts, density, occupancy,
`class_counts`), `signal_runs` (config + metrics + `decision_hash`), `signal_decisions`
(the *why* of every decision), `signal_history` (green/yellow/red spans) and `traffic_alerts`.
The same data is what `/api/sessions/<id>/measurements` and `/api/signal-runs/<id>` return, so the
database, the API and the UI cannot tell different stories. `--setting sql_time_limit_ms 8000` and
`?_size=100` help with the bigger tables; append `.json` to any table URL for the raw rows.

**Second-by-second proof** — upload the clip with **measurement interval = 1 s** (Monitor form), then
`traffic_measurements` holds one row per second of video: `offset_seconds = 12` answers "how many
vehicles were on screen at second 12", `offset_seconds` steps by 1, and `class_counts` splits it into
car/bus/truck/motorcycle. `docs/demo_queries.sql` has the ready-made statements (per-second listing,
"at second N", time window, peak second, vehicle-seconds, a time-accuracy check that proves every
step equals the interval with zero clock drift, alerts by second, and the signal history by clock
time) — paste them into Datasette. The default 5 s interval uses the same schema, just coarser rows.

**The dataset images with ground-truth boxes** — a self-contained HTML gallery (nothing uploaded):

```powershell
.venv\Scripts\python.exe ml\scripts\dataset_gallery.py --split test --n 24 --open
# writes ml/runs/dataset_gallery.html and opens it; --split train|val|test, --n, --seed
```

It draws the YOLO labels (not predictions) with per-class colours and prints the split size, which
is the honest way to show "this is what the model was trained on" right after the `/model` page.

## 9. If something goes wrong

| Symptom | Fix |
|---|---|
| "Cannot reach the backend" | start uvicorn from the repository root (`backend.app.main:app`) |
| Video stuck in `queued` | another job is running (one worker by design); wait or restart the backend |
| Very slow processing | CPU inference; lower `imgsz` to 480 or raise `frame_stride` to 2 |
| Model page empty | run `evaluate.py`; it writes `models/model_card.json` and the plots |
| 3D page blank | a WebGL-capable browser; the page shows an explicit error otherwise |

## 10. Honest limitations (say them before the examiner asks)

- Detection/counting accuracy is measured on held-out data, not a field trial; parked vehicles
  inflate live counts (the UI shows the moving/static split).
- The controller is a deterministic simulation of a four-way intersection; the improvement
  percentages compare two policies on the same recorded demand.
- The 3D scene is a visualisation, not a traffic simulator.
- Nothing here controls real signals or replaces traffic-engineering validation.
