# Technical Specification — AI Traffic Monitoring & Adaptive Signal Control

This file is the contract between the ML pipeline, the FastAPI backend and the
React frontend. Every component must follow it exactly. Source requirements:
the project document (summarised in README). Keep it honest: never present a
number that was not measured.

## 0. Repository layout

```
traffic-ai-system/
  .venv/                     Python 3.13 venv (CUDA torch 2.11, ultralytics 8.4) — already installed
  ml/                        dataset + training scripts (owned by lead)
    scripts/build_dataset.py, train.py, evaluate.py, benchmarks.py,
            make_hf_release.py, remote_zip.py
    datasets/traffic4/       YOLO dataset (gitignored)
  models/
    yolov8n.pt               COCO-pretrained fallback weights
    traffic_yolov8n.pt       fine-tuned weights (appears when training finishes)
    model_card.json          training/eval metrics written by ml/scripts/evaluate.py
    plots/                   train_*/test_* copies of results.png, labels.jpg,
                             confusion_matrix*.png, Box*_curve.png, val_batch*_pred.jpg ...
  backend/                   FastAPI app (owned by backend agent)
    app/main.py, config.py, db.py, models.py, schemas.py
    app/routers/*.py
    app/services/video_analyzer.py, signal_controller.py, scenario_io.py,
                 scenario_generator.py, storage.py, levels.py, jobs.py
    tests/                   pytest
    requirements.txt
  frontend/                  React + Vite + Tailwind (JavaScript, not TS)
  database/schema.sql        PostgreSQL / Supabase DDL equivalent of the ORM models
  sample_data/
    scenarios/*.csv          bot-generated test scenarios
    videos/*.mp4             held-out UA-DETRAC test sequences + ground_truth.json
  storage/                   local object storage (gitignored): videos/, annotated/, csv/, thumbs/
  data/traffic.db            SQLite DB when DATABASE_URL is not set (gitignored)
```

Run commands (Windows, from repo root):
- backend: `.venv\Scripts\python -m uvicorn backend.app.main:app --port 8000` (import path `backend.app...`, so `backend/__init__.py` and `backend/app/__init__.py` exist)
- frontend: `cd frontend && npm run dev` (Vite on 5173, proxies `/api`, `/media`, `/static` to http://127.0.0.1:8000)

## 1. Configuration (backend/app/config.py, pydantic-settings, env prefix none, `.env` at repo root optional)

| var | default | meaning |
|---|---|---|
| DATABASE_URL | `sqlite:///<repo>/data/traffic.db` | any SQLAlchemy URL; Postgres/Supabase: `postgresql+psycopg://user:pass@host:5432/postgres` |
| STORAGE_BACKEND | `local` | `local` or `supabase` |
| STORAGE_DIR | `<repo>/storage` | local object storage root, served at `/media` |
| WORK_DIR | `<repo>/data/work` | scratch space for uploads being processed (created on demand) |
| SUPABASE_URL, SUPABASE_SERVICE_KEY, SUPABASE_BUCKET (`traffic-media`) | | used when STORAGE_BACKEND=supabase |
| MODEL_PATH | `<repo>/models/traffic_yolov8n.pt` if it exists else `<repo>/models/yolov8n.pt` | detector weights |
| DEVICE | auto (`0` if CUDA else `cpu`) | |
| CORS_ORIGINS | `*` | |
| MAX_UPLOAD_MB | 500 | |

## 2. Detector contract

- Fine-tuned model classes: `{0: car, 1: motorcycle, 2: bus, 3: truck}`.
- Fallback COCO model: keep only COCO ids `{2: car, 3: motorcycle, 5: bus, 7: truck}` and map to the names above. Detect which by `model.names`.
- Use `model.track(frame, persist=True, tracker="bytetrack.yaml", conf=conf, iou=0.5, imgsz=imgsz, device=DEVICE, verbose=False, classes=<allowed ids>)`.
  Load the model once (lazy singleton, thread-safe lock), but a fresh tracker state per video (call `model.predictor.trackers[0].reset()` or re-create the model object per job — re-creating per job is acceptable and simplest).
- Only one video job runs at a time (a single worker thread + queue); others wait with status `queued`.

## 3. Video monitoring pipeline (services/video_analyzer.py)

Inputs (multipart form on `POST /api/analyze-video`):
- `file` (mp4/avi/mov/mkv/webm)
- `mode`: `intersection` (default) | `single_approach`
- `direction`: north|south|east|west — required for `single_approach`
- `interval_seconds`: default 10 (measurement interval, video time; a one-minute video gives six rows)
- `conf`: default 0.30; `imgsz`: default 640; `frame_stride`: default 1 (process every Nth frame; tracker still fine)
- `start_time`: ISO datetime of recording start; default = upload time (seconds precision). Record timestamp = start_time + video offset.
- `zones`: optional JSON `{ "north": [[x,y],...], ... }` normalized polygons (0..1). Defaults:
  - intersection: frame split by its two diagonals into 4 triangles: top=north, bottom=south, left=west, right=east (all meet at the centre).
  - single_approach: the whole frame (full rectangle) is the chosen direction's zone.
- `count_line`: optional normalized y (0..1) of a horizontal virtual counting line; default 0.55.

Per processed frame: track vehicles; for every track take the bottom-centre point of the box, find its zone (point-in-polygon). Keep per-track history: first/last seen, positions, class votes (majority class), zone.

Per interval (video time `[k*I, (k+1)*I)`) produce one **measurement**:
- `{dir}_count` = number of unique track IDs observed inside that direction's zone during the interval (this is the demand the signal controller uses). Directions without a zone get 0.
- `{dir}_occupancy` = mean over processed frames of `min(1, sum(box_area ∩ frame of tracks in zone) / zone_area)`.
- `{dir}_density` level = max(level_by_count, level_by_occupancy) with thresholds in §6.
- `class_counts` = unique track IDs per class in the interval (all zones), e.g. `{"car":12,"bus":1,"truck":2,"motorcycle":0}`.
- `line_crossings` = unique tracks whose bottom-centre crossed the counting line during the interval.
- `total_vehicles` = sum of the four direction counts; `occupancy` = mean of zone occupancies present; `traffic_density` = level of the overall (max of direction levels); `congestion_status` = `free_flow` (low) / `moderate` (medium) / `congested` (high).

Alerts (table traffic_alerts):
- `high_density`: a direction is `high` in an interval (one alert per direction per interval, severity warning).
- `congestion`: a direction is `high` for ≥ 2 consecutive intervals (severity critical, once per run of intervals).
- `stopped_vehicle`: a track whose bottom-centre moves < 1.5% of the frame diagonal over ≥ 10 s of video time while visible ≥ 10 s, that has already travelled at least 1.5% of the frame diagonal before stopping (a car parked from the first frame is not an incident), and at least 2 s from the video end (severity info). One per track.

Outputs saved to storage and referenced in the session row:
- original video (as uploaded) `videos/<session_id>/<original name>` plus a browser-playable H.264 copy if the upload is not H.264 mp4 (`video_url` points to the playable one)
- annotated video `annotated/<session_id>.mp4`: boxes coloured per class with `#ID class conf`, zone polygons (translucent, labelled N/S/E/W with live count), counting line, HUD with timestamp, per-direction counts and density. Write with OpenCV `mp4v`, then transcode to H.264 (`libx264`, `yuv420p`, `+faststart`) using `imageio_ffmpeg.get_ffmpeg_exe()`.
- thumbnail `thumbs/<session_id>.jpg`
- records CSV `csv/<session_id>.csv` in the scenario CSV format of §5 (so it can be re-uploaded as a scenario).

Session `summary` JSON: `{total_unique_vehicles, moving_vehicles, stationary_vehicles, by_class:{...}, by_direction:{...unique per dir}, line_crossings, peak_interval:{timestamp,total}, avg_occupancy, frames_processed, processing_seconds, processing_fps, avg_inference_ms, video_fps, duration_s, width, height, model_name, device, alerts_count}`. `moving_vehicles` counts the tracks whose bottom-centre travelled at least 3% of the frame diagonal over their lifetime (a parked car or a false positive on a fixed object stays below it); `stationary_vehicles` is the rest, so `total_unique_vehicles = moving + stationary`.
Progress: update `progress` (0–100) at least every ~2% and `status` (`queued` → `processing` → `completed` | `failed` with `error`).

## 4. Database (SQLAlchemy 2.x ORM, works on SQLite and PostgreSQL; `database/schema.sql` = same DDL for Postgres/Supabase)

String ids: sessions `sess_<10 hex>`, scenarios `scn_<10 hex>`, runs `run_<10 hex>`. Integer autoincrement for the rest. All timestamps stored as naive UTC-free local datetimes (as given in the data) — the API returns ISO 8601 strings without timezone.

1. `traffic_sessions`: session_id PK, video_name, video_url, original_video_url, annotated_video_url, thumbnail_url, records_csv_url, start_time (processing start), end_time (processing end), recording_start, status, progress (float), error, mode, direction, interval_seconds, model_name, params (JSON — conf/imgsz/stride/zones/line), video_key, summary (JSON), created_at.
2. `traffic_measurements`: measurement_id PK, session_id FK nullable (cascade delete), scenario_id FK nullable (cascade delete), source_type (`video_generated` | `test_file` | `generated` | `combined` | `api`), timestamp, offset_seconds (float), north_count, south_count, east_count, west_count (int), north_density, south_density, east_density, west_density (`low|medium|high`), north_occupancy, south_occupancy, east_occupancy, west_occupancy (float nullable), total_vehicles, traffic_density, occupancy, congestion_status, class_counts (JSON nullable), line_crossings (int nullable). Index on (session_id, timestamp) and (scenario_id, timestamp).
3. `traffic_scenarios`: scenario_id PK, file_name, scenario_name, created_at, source_type (`manual` | `generated` | `combined` | `api`), status (`valid` | `valid_with_warnings` | `invalid`), file_url, record_count, start_ts, end_ts, validation (JSON `{errors:[...], warnings:[...]}`), description, params (JSON).
4. `signal_runs` (groups one controller execution): run_id PK, created_at, source_type (`video_generated` | `test_file`), source_id, source_name, mode (`adaptive` | `fixed`), config (JSON), metrics (JSON), baseline_metrics (JSON nullable), decision_hash, num_decisions, start_ts, end_ts, timeline (JSON — per-second samples, see §7).
5. `signal_decisions`: decision_id PK, run_id FK (cascade), seq (int, 1-based within run), timestamp, sim_offset (float s), source_type, source_id, decision_type, selected_direction, green_duration (float s), north_signal, south_signal, east_signal, west_signal (`green|yellow|red`), decision_reason (text), priorities (JSON), counts (JSON), waiting (JSON), densities (JSON), record_index (int).
6. `signal_history`: history_id PK, run_id FK (cascade), decision_id FK nullable, direction, signal_state (`red|yellow|green`), start_timestamp, end_timestamp, duration (float s).
7. `traffic_alerts`: alert_id PK, session_id FK (cascade), timestamp, offset_seconds, alert_type, severity (`info|warning|critical`), direction nullable, track_id nullable, message.

Create tables on startup (`Base.metadata.create_all`). No Alembic needed.

## 5. Scenario TXT/CSV format (services/scenario_io.py)

Wide format (preferred; also what video sessions export):
```
timestamp,north,south,east,west,north_density,south_density,east_density,west_density
2026-12-05T10:00:00,60,10,20,5,high,low,medium,low
2026-12-05T10:00:05,65,12,15,3,high,low,medium,low
```
- Delimiter auto-detect: comma, semicolon, tab, pipe or whitespace (TXT). Lines starting with `#` are comments. Header required.
- Column aliases (case-insensitive): `north|n|north_count|nb`, same for others; `time|ts|datetime|timestamp`; density columns `<dir>_density|<dir>_level`; optional `<dir>_occupancy` (0–1 or 0–100 → normalise), optional `<dir>_wait` is ignored with a warning.
- Long format also accepted: `timestamp,direction,count[,density][,occupancy]` (pivot to wide; missing direction at a timestamp → 0 with warning).
- Timestamp forms: ISO datetime (`2026-12-05T10:00:00` or `2026-12-05 10:00:00`), time of day `HH:MM[:SS]` (date = today), or plain seconds offset (`0, 5, 10` → base 2026-01-01T00:00:00 unless `base_time` given).
- Validation → `{errors:[{row, column, message}], warnings:[...]}`: non-negative integer counts (floats rounded with warning), unknown density words → error, duplicate timestamps → error, unsorted → sorted + warning, gaps > 3× median interval → warning, < 2 records → warning, > 20 000 rows → error, empty file → error. If any error: status `invalid` and no measurements stored (scenario row still saved with validation report).
- Missing density columns → derived from counts (§6).

Generator presets (services/scenario_generator.py, deterministic with `seed`, default duration 300 s, interval 5 s, start `2026-12-05T10:00:00`):
`heavy_north`, `heavy_south`, `heavy_east`, `heavy_west`, `heavy_north_south` (two directions), `heavy_east_west`, `low_all`, `balanced_medium`, `rush_hour` (demand ramps up then down, rotating peak), `changing` (peak moves N→S→E→W over time), `doc_example` (exactly the three records from the project document at 10:00:00/10:00:05/10:00:10 then continues smoothly), `random_walk`.
Counts = base level per direction + smooth variation (sinusoid) + seeded noise, clipped ≥ 0. Heavy ≈ 45–70, medium ≈ 15–35, low ≈ 0–12.

## 6. Density thresholds (shared constants, `backend/app/services/levels.py`)

- by count (vehicles on an approach in one record): low < 15, medium 15–39, high ≥ 40
- by occupancy (0–1): low < 0.12, medium 0.12–0.30, high ≥ 0.30
- video intervals usually show fewer vehicles than a whole junction approach, so for video data the level is max(count level, occupancy level).
- level score: low 0, medium 1, high 2.

## 7. Adaptive signal controller (services/signal_controller.py) — pure, deterministic, no DB, no randomness

```python
DEFAULT_CONFIG = {
  "mode": "adaptive",            # or "fixed" (baseline fixed-time round robin)
  "phase_plan": "four_phase",    # "four_phase": N, E, S, W each get an exclusive phase; "two_phase": NS / EW
  "min_green": 10, "max_green": 60, "yellow": 3, "all_red": 2,
  "seconds_per_vehicle": 2.0,    # green time needed per queued vehicle per lane
  "lanes": 2,                    # lanes per approach
  "saturation_flow": 0.5,        # veh/s/lane discharged while green
  "w_count": 1.0, "w_density": 8.0, "w_occupancy": 20.0, "w_wait": 0.4,
  "max_wait": 120,               # starvation guard (s): approach with demand waiting this long is forced next
  "preempt_ratio": 2.0,          # after min_green, end green early if another phase's priority > ratio * current
  "fixed_green": 30,             # fixed-time baseline green per phase
  "step": 1                      # simulation tick (s)
}
def run_controller(records: list[dict], config: dict | None = None) -> dict
```
`records` items: `{"timestamp": datetime|str, "counts": {"north":int,...}, "densities": {...} optional, "occupancy": {...} optional}` sorted by time.

Simulation: tick every `step` s from t0 = first record time to t_end = last record time + median record interval.
State: queue estimate `q[d]`, waiting `w[d]` (seconds approach d has been non-green while q[d] > 0; resets to 0 when it turns green or when q[d] == 0), current phase, phase state GREEN/YELLOW/ALL_RED, elapsed, planned green.
Each tick, in order:
1. If a new record time ≤ t: `q[d] = counts[d]` (observation overrides estimate), update densities/occupancy (derive density from counts if missing). Mark `new_record=True`.
2. Phase logic (decisions are appended to the decision list with full context):
   - start: at t0 run ALL_RED for `all_red` s, then choose the first phase (decision_type `initial`).
   - GREEN: if elapsed ≥ planned → evaluate: if the current phase is still the highest priority, has demand, and elapsed < max_green → extend (planned = min(max_green, elapsed + needed_green(q))) with decision_type `extend`; if no other phase has demand → `hold` (rest in green, extend by min_green, allowed beyond max_green only when nobody else waits); otherwise → YELLOW.
     If `new_record` and elapsed ≥ min_green: if current phase demand is 0 → YELLOW (`gap_out` reason) ; elif some other phase is starving (w ≥ max_wait) or its priority > preempt_ratio × current priority → YELLOW (`early_termination`). Never end green before min_green. Never exceed max_green while another phase has demand.
   - YELLOW for `yellow` s → ALL_RED for `all_red` s → choose next phase (decision_type `switch`, or `starvation` when forced by max_wait).
3. Choosing a phase: priority per direction `P[d] = w_count*q[d] + w_density*level_score[d] + w_occupancy*occ[d] + w_wait*w[d]`; phase priority = sum over its directions. Starving phase (any direction with w ≥ max_wait and q > 0) wins outright (largest wait first). Otherwise max priority, excluding the phase that just ended unless it is the only one with demand. Tie-break order: north, east, south, west (two_phase: NS then EW). If no demand anywhere, pick the next phase in round-robin order.
   needed_green(q) for a phase = `clamp(min_green + seconds_per_vehicle * max(q of its directions) / lanes, min_green, max_green)`.
4. Discharge: directions in GREEN reduce `q[d] -= saturation_flow*lanes*step` (≥ 0); count served vehicles. (Vehicles may still pass during yellow: no discharge in yellow for simplicity.)
5. Waiting update, delay accounting (total_delay += Σ q[d] for non-green d), timeline sample.

Fixed mode: same simulation, but phases in fixed round-robin order, each green exactly `fixed_green`, then yellow + all-red; decisions of type `fixed_cycle`.

Safety invariants (asserted in tests and reported in metrics): never two conflicting greens (four_phase: at most one direction green; two_phase: only N+S or only E+W together), every green→red passes through yellow then all-red, green durations within [min_green, max_green] unless `hold`.

Return:
```json
{
 "config": {...}, "start": "ISO", "end": "ISO",
 "decisions": [{"seq":1,"timestamp":"ISO","sim_offset":2.0,"decision_type":"initial","selected_direction":"north",
   "green_duration":40.0,"signals":{"north":"green","south":"red","east":"red","west":"red"},
   "priorities":{"north":76.0,...},"counts":{"north":60,...},"waiting":{"north":0,...},"densities":{...},
   "record_index":0,"reason":"North selected: highest priority 76.0 (60 vehicles, high density, waited 0 s). Green 40 s = 10 + 2.0 s x 60 veh / 2 lanes, clamped to [10, 60]."}],
 "history": [{"direction":"north","signal_state":"green","start":"ISO","end":"ISO","duration":40.0,"decision_seq":1}],
 "timeline": [{"t":0,"timestamp":"ISO","signals":{...},"queues":{...},"waiting":{...},"phase":"north","phase_state":"green","remaining":38,"record_index":0}],
 "metrics": {...}, "decision_hash": "sha256 of canonical JSON of decisions"
}
```
`selected_direction` for two_phase is `north_south` or `east_west`.
Metrics: `avg_wait_s` (vehicle-weighted: for each green start, wait of each served direction weighted by its queue at that moment), `max_wait_s`, `total_delay_veh_s`, `vehicles_served`, `num_decisions`, `num_switches`, `cycles`, `per_direction: {green_time_s, green_share, green_count, avg_green_s, max_wait_s, served}`, `safety: {conflicting_green_ticks, missing_yellow, missing_all_red, min_green_violations, max_green_violations}`, `starvation: {max_wait_s, threshold_s, unserved_with_demand:[...]}`.
`POST /api/signal-control` with `compare_baseline=true` also runs fixed mode and returns `baseline_metrics` plus `improvement: {avg_wait_pct, total_delay_pct, max_wait_pct}` (positive = adaptive better).

## 8. REST API (all JSON unless noted, prefix `/api`)

| method & path | purpose |
|---|---|
| GET `/api/health` | `{status:"ok", model:{path,name,classes,fine_tuned:bool,device}, db:{url_kind:"sqlite"|"postgresql"}, storage:"local"|"supabase"}` |
| GET `/api/model` | contents of `models/model_card.json` (or `{trained:false}`), plus `plots:[{name,url}]` from `models/plots` served at `/static/model/<file>` |
| GET `/api/dashboard` | `{counts:{sessions,completed_sessions,measurements,scenarios,signal_runs,alerts}, vehicles_total, class_totals:{...}, recent_sessions:[...5], recent_runs:[...5], recent_alerts:[...10]}` |
| POST `/api/analyze-video` (multipart) | create session, enqueue job → 202 `{session_id,status}` |
| POST `/api/live/start` | body `{source, interval_seconds?=1, conf?=0.30, imgsz?=640, mode?="intersection", direction?, count_line?=0.55}` → 201 `{session_id, running, …, preview_url}`; `source` = camera index, `rtsp://`/`http://` URL or a video path (replayed). 422 when the source cannot be opened or is unknown, 409 when another live camera is running |
| GET `/api/live/status/{id}` | `{session_id, running, error, fps, frames, elapsed_s, counts, total, class_counts, densities, congestion_status, unique_vehicles, line_crossings, recent:[…30 per-interval records]}`; 404 when the run is not in this process |
| GET `/api/live/preview/{id}` | newest annotated frame, `image/jpeg`, `Cache-Control: no-store` |
| POST `/api/live/stop/{id}` | stop + finalise the session (`status`, `summary`, `snapshot`); the session row stays with all its measurements |
| GET `/api/sessions` | list (newest first) with summary fields |
| GET `/api/sessions/{id}` | full session incl. summary, progress, urls |
| GET `/api/sessions/{id}/measurements` | list of measurement objects (§9 shape) |
| GET `/api/sessions/{id}/alerts` | alerts list |
| GET `/api/sessions/{id}/records.csv` | CSV download (text/csv, attachment) |
| DELETE `/api/sessions/{id}` | delete row + stored files |
| POST `/api/traffic-records` | body `{scenario_name, source_type?:"api", records:[{timestamp, traffic_counts:{north,...}, traffic_density?:{...}}]}` → creates scenario (source_type `api`) + measurements; returns scenario |
| GET `/api/traffic-records?source_type=session|scenario&source_id=...` | records in the document's JSON shape: `{session_id, timestamp, source_type, traffic_counts, traffic_density, total_vehicles}` |
| POST `/api/scenarios/upload` (multipart `file`, `scenario_name?`, `base_time?`) | parse+validate+store → `{scenario, validation, preview:[first 20 records]}` (HTTP 200 even if invalid; `scenario.status` says so) |
| POST `/api/scenarios/pair` (multipart `horizontal`, `vertical`, `scenario_name?`) | two files, one per road: horizontal = `east` and/or `west`, vertical = `north` and/or `south` (or one `count`/`total` column per file = that road's count); header row optional, comma/semicolon/tab, timestamps as in §5. Inner join on the *same* timestamp only (never filled in) → `{scenario, validation, preview:[first 10 merged records], merged:{records, start_ts, end_ts, matched_timestamps, missing}}`; source_type `combined`, levels from §6, HTTP 200 even if invalid (no common timestamp → `status: "invalid"`, error "No timestamp appears in both files", no measurements) |
| POST `/api/scenarios/generate` | body `{preset, duration_seconds?, interval_seconds?, seed?, scenario_name?, start_time?}` → scenario (+ stored CSV file) |
| GET `/api/scenarios/presets` | `[{id, name, description}]` |
| GET `/api/scenarios` / GET `/api/scenarios/{id}` | list / detail |
| GET `/api/scenarios/{id}/measurements` | measurement list |
| GET `/api/scenarios/{id}/download` | CSV |
| DELETE `/api/scenarios/{id}` | |
| POST `/api/scenarios/combine` | body `{scenario_name, north_session_id?, south_session_id?, east_session_id?, west_session_id?}`: builds a four-way scenario from single-approach video sessions, aligned by `offset_seconds` (interval index); missing direction → 0 with warning. source_type `combined`. |
| GET `/api/signal-control/defaults` | `DEFAULT_CONFIG` + parameter descriptions |
| POST `/api/signal-control` | body `{source_type:"session"|"scenario", source_id, config?:{...overrides}, compare_baseline?:true, save?:true}` → `{run:{run_id,...}, decisions, history, timeline, metrics, baseline_metrics, improvement, records:[measurement objects]}`; saved to signal_runs/signal_decisions/signal_history |
| GET `/api/signal-runs` | list (newest first): run_id, created_at, source_type, source_id, source_name, mode, num_decisions, metrics summary |
| GET `/api/signal-runs/{run_id}` | same shape as POST response (records re-read from DB) |
| DELETE `/api/signal-runs/{run_id}` | |

Static: `/media/<path>` → STORAGE_DIR (local backend), `/static/model/<file>` → models/plots.
Errors: FastAPI `HTTPException` with `{detail: "message"}`; 404 for unknown ids, 422 for bad input.

## 9. Measurement object (API shape)

```json
{"measurement_id": 1, "session_id": "sess_..", "scenario_id": null, "source_type": "video_generated",
 "timestamp": "2026-12-05T10:00:00", "offset_seconds": 0.0,
 "counts": {"north": 60, "south": 10, "east": 20, "west": 5},
 "densities": {"north": "high", "south": "low", "east": "medium", "west": "low"},
 "occupancy": {"north": 0.31, "south": 0.05, "east": null, "west": null},
 "total_vehicles": 95, "traffic_density": "high", "overall_occupancy": 0.18,
 "congestion_status": "congested", "class_counts": {"car": 80, "bus": 3, "truck": 7, "motorcycle": 5}, "line_crossings": 12}
```

## 10. Frontend (React 19 + Vite + Tailwind v4 + react-router 7 + Recharts + React Three Fiber/drei)

Dark, professional "traffic control centre" look. Sidebar navigation. Pages:
1. `/` Dashboard — KPI tiles, pipeline diagram (Video → YOLO → Tracking → Records → DB → Controller → 3D), recent sessions/runs/alerts.
2. `/monitor` Video upload & monitoring — form (file, mode, direction, interval, conf, stride, start time), upload progress, live processing progress (poll every 1.5 s), auto-navigate to analytics when done; list of sample videos hint.
3. `/sessions/:id` Analytics dashboard — original vs annotated video, KPIs (unique vehicles, by class, crossings, peak, fps), class distribution chart, per-direction counts over time (line chart), density/occupancy chart, alerts list, records table, buttons: Download CSV, Run signal control, Open 3D simulation.
4. `/history` Time-series traffic history — sessions + scenarios list, select one or two sources to view/compare time-series charts, records table, CSV download.
5. `/scenarios` TXT/CSV upload & generator — drag-drop upload with validation report (errors/warnings with row numbers), preview table + chart; preset generator form; combine single-approach sessions; scenario list.
6. `/signal` Adaptive signal control — choose source (session/scenario), tweak config (min/max green, yellow, all-red, weights, max_wait, phase plan), run; show intersection status card, decisions table with reasons, per-direction priority chart over time, green allocation chart, adaptive vs fixed metrics with improvement %, safety checks.
7. `/simulation` (and `/simulation/:runId`) 3D four-way intersection driven by a signal run (see §11).
8. `/signal-history` Historical signal-control results — runs list, detail: decision log, Gantt chart of signal states per direction, metrics.
9. `/model` Model & dataset — dataset composition, training config, metrics (precision, recall, mAP50, mAP50-95 per class), plots, counting benchmark vs ground truth, speed.

## 11. 3D simulation (frontend/src/simulation/)

- Input: a signal run (`GET /api/signal-runs/{id}`) — uses `timeline`, `history`, `decisions` and `records`. The simulation never decides signals itself.
- Scene: four-way intersection (roads N/S/E/W with lane markings, stop lines, crosswalks, sidewalks), one traffic light per approach (red/yellow/green lamps lit from `history`), vehicles (car/bus/truck/motorcycle low-poly box models; class mix from the record's class_counts when present).
- Vehicle count per approach = current record count, scaled: at most 14 vehicles rendered per approach; if count > 14, each rendered vehicle represents ceil(count/14) vehicles (scale shown in HUD). Labels show the true count.
- Deterministic micro-simulation with a fixed step (0.1 s sim time): vehicles queue behind the stop line on red/yellow, move through on green, keep a safe gap, exit the scene; spawning keeps the number of approaching vehicles equal to the scaled target. Seeking = reset + fast-forward from t=0 with the same fixed step (identical results).
- HUD: current timestamp, active phase, remaining green (from timeline), per-direction count/density/signal, latest decision reason, visualisation scale.
- Controls: start, pause, resume, reset, playback speed (0.5×, 1×, 2×, 4×, 8×), timestamp slider (seek), run/scenario selector, "run controller on selected source" shortcut.
- A sync panel lists, at the current time, record values vs displayed values and backend signal vs displayed signal (for the "simulation matches input" demo).
