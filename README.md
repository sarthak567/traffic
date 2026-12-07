# AI-Powered Intelligent Traffic Monitoring and Adaptive Signal Control System Using CNN

**Video in → per-approach traffic records → adaptive signal plan → 3D replay.** A full-stack
traffic-control lab: a fine-tuned YOLOv8n detector plus ByteTrack turn a traffic video into
counts, density/occupancy time series and alerts; those records (or an uploaded CSV scenario)
drive a deterministic adaptive signal controller benchmarked against a fixed-time plan; the
result is replayed in a three.js four-way intersection.

![Python](https://img.shields.io/badge/Python-3.13-3776AB?logo=python&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-backend-009688?logo=fastapi&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![YOLOv8n](https://img.shields.io/badge/YOLOv8n-fine--tuned-0ea5e9)
![mAP@0.5](https://img.shields.io/badge/test%20mAP%400.5-0.6435-0ea5e9)
![pytest](https://img.shields.io/badge/pytest-203%20passed-10b981)
![Ultralytics](https://img.shields.io/badge/Ultralytics-8.4-111827)
[![Weights](https://img.shields.io/badge/%F0%9F%A4%97%20weights-traffic--yolov8n--vehicles-ffd21e)](https://huggingface.co/nikkuisgoodboy/traffic-yolov8n-vehicles)

| | |
|---|---|
| **Detector** | YOLOv8n (3.1 M parameters, 8.75 GFLOPs, 6.5 MB) fine-tuned to `car`, `motorcycle`, `bus`, `truck`; ByteTrack for IDs |
| **Data** | UA-DETRAC surveillance frames + a COCO-2017 motorcycle subset; splits made **by sequence**, so no clip leaks between train and test |
| **Measured** | test mAP@0.5 **0.6435** (COCO baseline 0.6000), 2.5 ms/image on an RTX 3060; counting error +39 % / +53 % on two held-out clips |
| **Controller** | deterministic 1 s state machine: scores queue, density, occupancy and wait; min/max green, gap-out, pre-emption, starvation guard |
| **Result** | −9.9 % to −48.9 % average wait vs a fixed-time plan on the same demand, safety checks pass, reproducible `decision_hash` |
| **Stack** | FastAPI + SQLAlchemy (SQLite/PostgreSQL) · React 19 + Vite + Tailwind + react-three-fiber · 203 pytest tests · 46 simulation self-checks |

The trained weights are committed as `models/traffic_yolov8n.pt` (6.5 MB) **and** published at
**<https://huggingface.co/nikkuisgoodboy/traffic-yolov8n-vehicles>**; `setup.ps1` re-downloads them
if they are missing.

## Results at a glance

Detection is measured on the held-out test split (1,156 images, 13,032 instances); the counting
benchmark runs the shipped weights on two UA-DETRAC sequences the model never trained on.

![Model comparison](docs/images/model_comparison.png)

| test split | precision | recall | mAP@0.5 | mAP@0.5:0.95 |
|---|---|---|---|---|
| fine-tuned YOLOv8n | **0.837** | 0.553 | **0.6435** | **0.4522** |
| COCO YOLOv8n (no fine-tuning) | 0.625 | **0.588** | 0.6000 | 0.4182 |

The fine-tuned model wins on mAP and on `car`/`motorcycle`/`bus`, but `truck` is **worse** than the
COCO baseline (0.251 vs 0.354): trucks are only 1.5 % of the training boxes. The chart, the
per-class table and this caveat are generated from `models/model_card.json`, not typed by hand.

![Controller comparison](docs/images/controller_comparison.png)

The same four scenarios are replayed through the adaptive controller and through a fixed-time plan
with identical cycle settings: average wait drops 41.1 % (`doc_example`), 9.9 % (`rush_hour`),
11.7 % (`heavy_north_south`) and 48.9 % (`changing`). Worst-case wait is *higher* under adaptive
control (140 s vs 110 s on `heavy_north_south`) — the controller trades tail latency for the average,
which `docs/BENCHMARKS.md` reports rather than hides.

Regenerate both charts from the stored measurements with `python scripts/make_docs_charts.py`.
Full methodology, every number and every caveat: [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md).

## Contents

[What it does](#what-it-does) · [Features by page](#features-by-page) ·
[Architecture](#architecture) · [Tech stack](#tech-stack) · [Repository layout](#repository-layout) ·
[Quick start](#quick-start-on-windows) · [Configuration](#configuration) ·
[ML pipeline](#machine-learning-pipeline) · [REST API](#rest-api) · [Sample data](#sample-data) ·
[Testing](#testing-and-checks) · [Simulated vs measured](#what-is-simulated-vs-what-is-measured) ·
[Documentation](#documentation)

## What it does

- **Video → measurements.** Frames are read with OpenCV, vehicles are detected and tracked
  (ByteTrack), the bottom-centre point of each box assigns the vehicle to the north, south,
  east or west approach zone, and every measurement interval (10 s by default) becomes one
  row: counts per direction, occupancy, density level, class counts, line crossings. The
  interval is configurable down to **1 s**, which stores one row per second of video — the
  same schema, so "how many vehicles at second 12" is a `where offset_seconds = 12` query
  (`docs/demo_queries.sql`).
  Annotated H.264 video, thumbnail and a records CSV are stored with the session.
- **Traffic scenarios.** Upload a TXT/CSV time series (validated row by row with row-numbered
  errors), generate a deterministic synthetic scenario from 12 presets, or combine four
  single-approach videos into one junction.
- **Adaptive signal control.** The controller scores each approach by queue, density,
  occupancy and waiting time, then runs a green → yellow → all-red state machine with minimum
  and maximum green, gap-out, early termination and a starvation guard. It is pure and
  deterministic (same records + config ⇒ same decisions and `decision_hash`), and every
  decision carries a plain-language reason. The same demand is also run through a fixed-time
  plan so the two can be compared.
- **3D replay.** The recorded run is replayed in a three.js intersection; the simulation never
  decides signals itself, it renders the stored decisions and signal history.

End-to-end, one upload produces everything the later pages use:

```mermaid
sequenceDiagram
    autonumber
    actor U as Operator
    participant UI as React dashboard
    participant API as FastAPI
    participant Q as Job worker (1 thread)
    participant V as Video analyzer
    participant DB as SQLite / PostgreSQL
    participant C as Signal controller

    U->>UI: drop traffic.mp4, pick zones/interval/conf
    UI->>API: POST /api/analyze-video (multipart)
    API->>DB: session = queued
    API->>Q: enqueue job
    API-->>UI: 202 {session_id}
    loop while processing
        UI->>API: GET /api/sessions/{id}
        API-->>UI: progress %
    end
    Q->>V: read frames (OpenCV), detect + track
    V->>V: zone per bottom-centre point, 5 s aggregation
    V->>DB: measurements + alerts + summary
    V->>V: annotated H.264, thumbnail, records CSV
    UI->>API: GET /api/sessions/{id}/measurements
    U->>UI: open /signal, pick the session
    UI->>API: POST /api/signal-control (config, compare_baseline)
    API->>C: replay records, 1 s steps
    C->>DB: run + decisions + signal history + metrics
    API-->>UI: decisions, metrics, baseline metrics
    U->>UI: open /simulation/{run_id}
    UI->>API: GET /api/signal-runs/{id}
    Note over UI: three.js renders the stored run — it never decides a signal
```

## Features by page

### `/` Dashboard

- KPI tiles: video sessions, vehicles counted, measurements, scenarios, signal runs, alerts.
- "From camera to green light" pipeline diagram; each stage links to its page.
- Recent video sessions, recent signal runs and the latest alerts.

### `/monitor` Video monitoring

- Drag-and-drop upload (MP4, AVI, MOV, MKV, WebM; size capped by `MAX_UPLOAD_MB`).
- Form: camera view (`intersection` or `single approach`), approach direction for
  single-approach mode, measurement interval, confidence, frame stride, inference size and an
  optional recording start time. Inference size **0 = auto** — 640 for SD frames, 1280 for HD,
  because vehicles that are ~20 px tall in a 720p drone shot are invisible at 640 (measured on one
  720p intersection frame: 2 detections at 640 vs 9 at 1280).
- Upload progress plus live processing progress (polling), and automatic navigation to the
  analysis page when the job finishes.

### `/live` Live camera

- Analyse a camera instead of a file: `0` for this computer's webcam, an `rtsp://`/`http://`
  stream (phone IP-camera app), or a video path replayed as a fake camera.
- Live annotated preview (boxes, track IDs, zones, counters), per-direction and per-class counts,
  unique tracks and line crossings, refreshed about once a second.
- Writes one measurement row per interval (1 s by default) while it runs, into
  `traffic_measurements` under a normal session row with `params.live = true` — so the session
  page, CSV download, signal controller and SQL all work on camera data unchanged.
- Stop finalises the session (unique/moving/static vehicles, fps, duration) and links to it.

### `/sessions/:id` Analytics dashboard

- Original video next to the annotated one (boxes with track ID, class and confidence, N/S/E/W
  zones, counting line and live counts).
- KPIs: unique vehicles (split into moving and static by how far each track travelled), line
  crossings, peak interval, alerts, processing speed, average inference time, video duration and
  frames processed; class-distribution chart; per-direction counts over time; density/occupancy
  chart.
- Alerts list and the full records table; buttons to download the CSV, run signal control on
  the session, or open the 3D simulation.

### `/history` Traffic history

- All video sessions and scenarios in one list, with search.
- Select one source, optionally a second one, and compare aligned time series (time since each
  source's first record), records table and CSV download.

### `/scenarios` Scenarios

- Upload a `.csv`/`.txt` file: delimiter and layout auto-detected, validation report with
  physical row numbers, preview table and chart before/after storing.
- Upload **two files at once**, one per road: a horizontal (east/west) and a vertical
  (north/south) CSV — or a single `count`/`total` column per file, in which case the number is
  stored on that road's first direction and the opposite one stays 0. Header rows are optional
  and comma/semicolon/tab all work. The two files are joined on the timestamps they have in
  common only (inner join), so a timestamp missing from one file is skipped and counted in
  `missing` instead of being filled in; the merged four-way records get their density levels from
  the counts and are stored as a `combined` scenario exactly like an upload. The response is
  `{scenario, validation, preview, merged: {records, start_ts, end_ts, matched_timestamps,
  missing}}` with the first 10 merged records in the preview; no common timestamp gives
  `status = invalid` and the error "No timestamp appears in both files".
- Generate synthetic traffic from a preset (duration, interval, seed, start time) — the same
  preset and seed always give the same data.
- Combine single-approach sessions into a four-way scenario aligned by interval index.
- Scenario list with record counts, status badges, CSV download, delete, and a shortcut to run
  the adaptive controller on it.

### `/signal` Adaptive control

- Choose a source (session or scenario), tweak the controller config (phase plan, min/max
  green, yellow, all-red, weights, `max_wait`, lanes, saturation flow), run it.
- Intersection status card (signals, queues and priorities at each decision), a per-approach
  chart with a queue / waiting-time / priority selector, total green time per approach against
  the fixed-time baseline, a clickable signal-state timeline, and a decision table where each row
  states *why* the phase was chosen, extended, held or ended.
- Adaptive-vs-fixed metrics with improvement percentages and the safety checks measured over
  every simulated second.

The phase machine every decision comes from (min/max green, gap-out, pre-emption and the
starvation guard all act on these transitions):

```mermaid
stateDiagram-v2
    [*] --> Green
    Green --> Green: extend · gap-out hold · pre-empt · starvation guard
    Green --> Yellow: saturation, gap-out or max green reached (after min green)
    Yellow --> AllRed: yellow, 3 s default
    AllRed --> Green: all-red, 2 s default — next phase scored
    note right of Green
        every transition is a stored decision row with
        decision_type and a plain-language reason
    end note
    note right of AllRed
        the next direction maximises waiting + queue
        + density + occupancy; a direction waiting
        longer than max_wait (120 s) is forced in
    end note
```

### `/simulation` and `/simulation/:runId` 3D simulation

- Four-way intersection with lane markings, stop lines, crosswalks and per-approach lights
  driven by the run's stored history.
- Vehicles (car/bus/truck/motorcycle) queue on red, discharge on green; playback speed
  0.5×–8×, pause/reset, timestamp slider and decision stepping (seeking is replay from t=0, so
  it is deterministic).
- HUD with timestamp, phase, remaining green and per-direction count/density/signal, plus a
  sync panel that compares record values and backend signals with what is displayed
  (visualisation scale is shown when a count exceeds the render limit).

### `/signal-history` Signal history

- Saved runs with source, mode and key metrics; detail view with performance vs fixed-time,
  safety checks, a Gantt chart of signal states per direction from the stored history, and the
  decision log.

### `/model` Model and dataset

- Model card contents: model name and base weights, the four classes, overall precision/recall/
  mAP@0.5/mAP@0.5:0.95 and inference time, per-class performance on the held-out test split,
  dataset composition, training configuration, counting benchmark against ground truth, speed,
  other metrics and the full metric detail.
- Training plots served from `models/plots` at `/static/model/<file>`.

## Architecture

System overview (same diagram as `docs/ARCHITECTURE.md`):

```mermaid
flowchart LR
    subgraph Browser["React + Vite + Tailwind (frontend)"]
        UP[Video upload page]
        DASH[Analytics dashboard]
        HIST[Traffic history]
        SCN[TXT/CSV scenarios]
        SIG[Adaptive signal control]
        SIM[3D simulation<br/>React Three Fiber]
        SH[Signal history]
        MOD[Model & dataset]
    end

    subgraph API["FastAPI backend (Python)"]
        R1[/POST /api/analyze-video/]
        R2[/POST /api/scenarios/upload · generate · combine/]
        R3[/POST /api/signal-control/]
        R4[/GET sessions · measurements · runs · model/]
        Q[(job queue<br/>1 worker thread)]
        VA[Video analyzer<br/>OpenCV + YOLOv8n + ByteTrack]
        SC[Adaptive signal controller<br/>deterministic 1 s simulation]
        IO[Scenario parser / validator<br/>scenario generator]
    end

    subgraph Data["Storage"]
        DB[(PostgreSQL / Supabase<br/>SQLite locally)]
        OBJ[(Object storage<br/>Supabase Storage / local)]
    end

    W[[traffic_yolov8n.pt<br/>fine-tuned CNN]]

    UP --> R1 --> Q --> VA
    W --> VA
    VA -->|time-series measurements, alerts| DB
    VA -->|original + annotated video, CSV| OBJ
    SCN --> R2 --> IO --> DB
    SIG --> R3 --> SC
    SC -->|decisions, signal history, timeline| DB
    DB --> R4 --> DASH & HIST & SH & SIM
    OBJ --> DASH
```

Pipeline A — AI traffic monitoring:

```mermaid
flowchart TD
    V[Uploaded traffic video] --> F[OpenCV frame reader]
    F --> D[YOLOv8n detector<br/>car · motorcycle · bus · truck]
    D --> T[ByteTrack multi-object tracker<br/>persistent IDs]
    T --> Z[Zone assignment<br/>N/S/E/W polygons, bottom-centre point]
    T --> L[Virtual counting line]
    T --> S[Stopped-vehicle check]
    Z --> M[Per-interval measurement<br/>unique vehicles per direction, occupancy, density level, class counts]
    L --> M
    M --> A[Alerts: high density, congestion, stopped vehicle]
    M --> DB[(traffic_measurements)]
    A --> DB2[(traffic_alerts)]
    F --> AN[Annotated video<br/>boxes, IDs, zones, HUD → H.264]
    M --> CSV[records CSV<br/>same format as test scenarios]
```

Pipeline B — adaptive signal control:

```mermaid
flowchart TD
    S1[Video-generated records] --> R[Records sorted by timestamp]
    S2[Uploaded / generated TXT-CSV scenario] --> R
    R --> C{Controller tick every 1 s}
    C -->|new record| O[Update observed queue per approach]
    C --> P[Priority per approach<br/>w_count·queue + w_density·level + w_occ·occupancy + w_wait·waiting]
    P --> G{Phase state}
    G -->|GREEN, min green reached| E[extend · gap-out · early termination · max green]
    G -->|switch| Y[YELLOW 3 s] --> AR[ALL-RED 2 s] --> N[Next phase = highest priority<br/>or starving approach]
    N --> GD[Green = clamp(min + s/veh × queue / lanes, min, max)]
    GD --> OUT[Decision record with reason]
    OUT --> DB[(signal_runs · signal_decisions · signal_history)]
    DB --> SIM[3D simulation replays the decisions]
```

Ground truth for these diagrams lives in `docs/ARCHITECTURE.md`; the data model is drawn as an
ER diagram there, and `database/schema.sql` is its PostgreSQL form.

How a request flows:

- The SPA calls `/api/...`. In development Vite proxies `/api`, `/media` and `/static` to
  `http://127.0.0.1:8000`; after `npm run build` (and a backend restart) the backend also serves
  `frontend/dist` itself.
- `POST /api/analyze-video` writes the session row, stores the upload and queues a job. One
  worker thread runs one video at a time; queued sessions wait with `status = queued`
  and the UI polls progress.
- The analyzer is database-free: it returns measurements, alerts and output files, and the job
  runner writes them. Deleting a session cancels/deletes its stored files.
- `POST /api/signal-control` loads measurements, runs the pure controller and stores the run,
  its decisions and its signal history. `GET /api/signal-runs/{id}` returns the same shape, so
  the 3D page can replay a saved run.

## Tech stack

| Layer | Stack |
|---|---|
| Backend API | Python 3.11+ (3.13 tested), FastAPI + Uvicorn, Pydantic v2 / pydantic-settings, SQLAlchemy 2.x ORM, python-multipart |
| Database | SQLite by default; PostgreSQL / Supabase through `postgresql+psycopg://` (psycopg 3) |
| Object storage | Local folder served at `/media`, or Supabase Storage over its REST API (`httpx`) |
| Vision / ML runtime | Ultralytics YOLOv8n + ByteTrack, PyTorch, OpenCV, NumPy, imageio-ffmpeg (H.264 transcode) |
| ML training | Ultralytics training/eval scripts, UA-DETRAC + COCO 2017, PyTorch CUDA 12.8 wheels by default (`setup.ps1 -Cpu` for CPU) |
| Frontend | React 19, Vite 8, Tailwind CSS 4, react-router-dom 7, Recharts 3, JavaScript (no TypeScript) |
| 3D | three.js 0.187 with @react-three/fiber 9 and @react-three/drei 10 |

Exact frontend versions are declared in `frontend/package.json`; backend minimums are in
`backend/requirements.txt`.

## Repository layout

```
traffic-ai-system/
├─ backend/
│  ├─ app/
│  │  ├─ main.py            FastAPI app: routers, CORS, /media, /static/model, SPA fallback
│  │  ├─ config.py          settings (env vars / .env), model + device resolution
│  │  ├─ db.py              engine, session helpers, create_all on startup
│  │  ├─ models.py          SQLAlchemy models (7 tables)
│  │  ├─ schemas.py         request models
│  │  ├─ serializers.py     API shapes
│  │  ├─ crud.py            queries, id generation, measurement <-> record mapping
│  │  ├─ routers/           system, sessions, records, scenarios, signal, live
│  │  └─ services/          jobs, video_analyzer, live_camera, scenario_io,
│  │                        scenario_generator, signal_controller, storage, levels
│  ├─ tests/                pytest tests (run from the repository root)
│  └─ requirements.txt
├─ frontend/
│  ├─ src/
│  │  ├─ pages/             Dashboard, Monitor, Session, History, Scenarios, Signal,
│  │  │                     SignalHistory, Simulation, Model
│  │  ├─ components/        layout, charts, tables, drop zone, Gantt, icons
│  │  └─ simulation/        deterministic micro-simulation, three.js scene, HUD, sync
│  ├─ public/, index.html, vite.config.js, package.json
│  └─ dist/                 build output (gitignored; served by the backend when present)
├─ ml/
│  ├─ scripts/              build_dataset.py, train.py, evaluate.py,
│  │                        benchmarks.py, dataset_gallery.py, make_hf_release.py, remote_zip.py
│  ├─ datasets/             traffic4 YOLO dataset + caches (gitignored)
│  └─ runs/                 Ultralytics train/eval runs (gitignored)
├─ models/
│  ├─ yolov8n.pt            COCO-pretrained fallback detector
│  ├─ traffic_yolov8n.pt    fine-tuned detector — committed, also mirrored on Hugging Face
│  ├─ model_card.json       metrics written by evaluate.py
│  └─ plots/                training/eval plots served at /static/model
├─ scripts/
│  ├─ seed_demo.py          optional demo data (scenarios + signal run + one video)
│  ├─ make_docs_charts.py   regenerates the two charts above from the measured JSON
│  └─ reset_data.py         deletes the database + storage so the app starts empty
├─ database/schema.sql      PostgreSQL / Supabase DDL equivalent of models.py
├─ render.yaml               Render blueprint for the backend (docs/DEPLOYMENT.md)
├─ docker-compose.yml        PostgreSQL 16 for the backend (docs/POSTGRES.md)
├─ sample_data/
│  ├─ scenarios/            seven generated scenario CSVs + README
│  └─ videos/               two UA-DETRAC demo clips + ground_truth.json
├─ docs/                    SPEC.md, ARCHITECTURE.md, BENCHMARKS.md (+ benchmarks.json),
│                          DEPLOYMENT.md, DEMO.md, images/ (README charts)
├─ setup.ps1                one-time setup (venv, PyTorch, requirements, weights, npm)
├─ start.ps1                starts backend :8000 and frontend :5173, opens the browser
├─ storage/                 local object storage (gitignored), served at /media
└─ data/                    SQLite database and work files (gitignored)
```

## Quick start on Windows

Prerequisites:

- Windows 10/11 with PowerShell.
- Python 3.11+ on `PATH` (3.13 tested).
- Node.js 20+ and npm.
- Optional NVIDIA GPU with a CUDA 12.x driver. Without a GPU use `-Cpu`; the detector and the
  controller both work on CPU, video analysis is simply slower.

One-time setup, then start:

```powershell
# one-time setup — run the line that matches your machine, then start the app
powershell -ExecutionPolicy Bypass -File .\setup.ps1        # GPU: PyTorch CUDA 12.8 wheels
powershell -ExecutionPolicy Bypass -File .\setup.ps1 -Cpu   # CPU-only PyTorch
.\start.ps1
```

Optionally fill the app with demo material first (three scenarios, one saved signal run and
one analysed video, all through the public API):

```powershell
.venv\Scripts\python.exe scripts\seed_demo.py
```

`setup.ps1` creates `.venv`, installs PyTorch from the PyTorch index, installs
`backend\requirements.txt`, downloads `models/traffic_yolov8n.pt` from the Hugging Face repo
`nikkuisgoodboy/traffic-yolov8n-vehicles` when it is missing (if that download fails it keeps
going and the backend uses the COCO fallback), downloads the COCO `yolov8n.pt`
fallback when it is missing, and runs `npm install` in `frontend`. `start.ps1` opens two
PowerShell windows (uvicorn on `127.0.0.1:8000`, Vite on `localhost:5173`) and launches the
browser.

Manual commands (same steps, no scripts) — backend:

```powershell
python -m venv .venv
.venv\Scripts\python.exe -m pip install --upgrade pip
.venv\Scripts\python.exe -m pip install torch torchvision --index-url https://download.pytorch.org/whl/cu128
.venv\Scripts\python.exe -m pip install -r backend\requirements.txt
.venv\Scripts\python.exe -m uvicorn backend.app.main:app --host 127.0.0.1 --port 8000
```

Run the backend from the repository root: the module path `backend.app.main` is resolved from the
current directory. Data locations do not depend on it — `config.py` anchors `models/`, `storage/`
and `data/` to the repository root. Use the CPU index URL
`https://download.pytorch.org/whl/cpu` instead of `cu128` for a CPU-only install.

Frontend, in a second terminal:

```powershell
cd frontend
npm install
npm run dev
```

Then:

| URL | What |
|---|---|
| <http://localhost:5173> | React UI (Vite dev server, proxies the API) |
| <http://127.0.0.1:8000> | FastAPI; serves `frontend/dist` if you built it before starting |
| <http://127.0.0.1:8000/docs> | Interactive OpenAPI documentation |
| <http://127.0.0.1:8000/api/health> | Status: active weights, classes, device, DB kind, storage backend |

## Configuration

Settings come from environment variables or an optional `.env` file at the repository root
(`backend/app/config.py`, pydantic-settings; names are case-insensitive and unknown keys are
ignored). Every value has a working default.

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | `sqlite:///<repo>/data/traffic.db` | Any SQLAlchemy URL. For PostgreSQL/Supabase use `postgresql+psycopg://user:pass@host:5432/postgres`; a bare `postgres://` or `postgresql://` URL is rewritten to the psycopg driver automatically. |
| `STORAGE_BACKEND` | `local` | `local` or `supabase`. |
| `STORAGE_DIR` | `<repo>/storage` | Root of local object storage, served at `/media`. Relative paths resolve against the repository root. |
| `WORK_DIR` | `<repo>/data/work` | Scratch space for uploads being processed and temporary video files. |
| `SUPABASE_URL` | empty | Project URL, used when `STORAGE_BACKEND=supabase`. |
| `SUPABASE_SERVICE_KEY` | empty | Service-role key for the Storage REST API. Keep it out of git. |
| `SUPABASE_BUCKET` | `traffic-media` | Bucket name. |
| `MODEL_PATH` | empty | Detector weights. Empty = `models/traffic_yolov8n.pt` if it exists, otherwise `models/yolov8n.pt` (resolved at call time, so newly trained weights are used by the next analysis without a restart). |
| `DEVICE` | empty | Empty = `0` (first CUDA GPU) when CUDA is available, else `cpu`. |
| `CORS_ORIGINS` | `*` | Comma-separated list of allowed origins. |
| `MAX_UPLOAD_MB` | `500` | Maximum upload size for videos and scenario files. |

Frontend environment (`frontend/.env`, see `frontend/.env.example`):

| Variable | Default | Meaning |
|---|---|---|
| `VITE_API_URL` | empty | Base URL of the backend. Empty in development: Vite proxies `/api`, `/media`, `/static` to `http://127.0.0.1:8000`. Set it to the public backend URL for a static deployment. |
| `VITE_PROXY_TARGET` | `http://127.0.0.1:8000` | Proxy target read by `vite.config.js` (dev and preview servers). |

The database tables are created on startup (`Base.metadata.create_all`). For Supabase, apply
`database/schema.sql` once in the SQL editor if you prefer to own the schema; it matches the ORM
exactly, including the indexes and server-side defaults.

## Machine learning pipeline

1. **Dataset** — `ml/scripts/build_dataset.py`
   - UA-DETRAC surveillance frames are read straight out of the 9.9 GB original zip mirrored on
     Hugging Face (`ShantyCam/ua-detrac`) using HTTP range requests, so only sampled frames are
     downloaded. XML annotations become YOLO labels; ignored regions are masked.
   - COCO 2017 supplies motorcycles (UA-DETRAC has none); only images containing motorcycles are
     downloaded, and their car/bus/truck boxes are kept.
   - Classes: `car` (DETRAC car + van, COCO car), `motorcycle` (COCO), `bus` (DETRAC + COCO),
     `truck` (DETRAC "others", COCO truck).
   - Splits are made **by sequence** for DETRAC (no camera clip appears in two splits); the
     official UA-DETRAC test sequences are split by sequence into validation and test, so test
     numbers are not inflated by near-duplicate frames. Output: `ml/datasets/traffic4/`.
2. **Fine-tune** — `ml/scripts/train.py` trains YOLOv8n from COCO-pretrained weights (defaults:
   50 epochs, `imgsz=640`, `batch=16`, `workers=6`, `patience=15`, `seed=0`, device `0`) and
   copies the best checkpoint to `models/traffic_yolov8n.pt`. The backend picks it up
   automatically.
3. **Evaluate** — `ml/scripts/evaluate.py` measures the fine-tuned model on the held-out test
   split (precision, recall, mAP@0.5, mAP@0.5:0.95 per class and overall, speed), measures the
   COCO-pretrained baseline on the same split with classes remapped, and runs a counting
   benchmark on the held-out videos in `sample_data/videos` against `ground_truth.json`
   (per-frame MAE and unique-vehicle counts from ByteTrack). It writes
   `models/model_card.json` and the plots in `models/plots/`.
4. **Serve** — `GET /api/model` returns the model card plus the plot list; the Model page renders
   both. `/api/health` reports which weights file is loaded, its classes and the device.
5. **Publish (optional)** — `ml/scripts/make_hf_release.py` assembles `ml/hf_release/` (weights,
   `metrics.json`, selected plots and a generated `README.md` model card); upload it with the `hf`
   CLI as its docstring describes.

Commands (from the repository root):

```powershell
.venv\Scripts\python ml\scripts\build_dataset.py     # resumable; --stage detrac|coco|convert|videos|yaml
.venv\Scripts\python ml\scripts\train.py             # --epochs, --batch, --device, --resume ...
.venv\Scripts\python ml\scripts\evaluate.py
```

**Every number in this README is copied from a measured artifact** — `models/model_card.json` and
`docs/benchmarks.json`, written by `evaluate.py` and `benchmarks.py` on this machine — and
`docs/BENCHMARKS.md` holds the methodology behind each one. Weights and metrics are independent:
`models/traffic_yolov8n.pt`
can exist while `model_card.json` does not — the Model page then says the detector is not trained
yet and `/api/model` returns `{"trained": false}`. Motorcycle metrics come only from COCO images, so
motorcycle accuracy on CCTV footage may be lower than the card suggests; the card also notes that
ByteTrack counts ignore UA-DETRAC's ignored regions, which have no ground truth.

Data and weights credits: UA-DETRAC (CC BY-NC-SA 3.0), COCO 2017 (annotations CC BY 4.0),
Ultralytics YOLOv8n COCO-pretrained weights. Check those licences before commercial use.

## REST API

All endpoints are JSON under `/api` unless noted. Errors use `{"detail": "message"}` with
404 for unknown ids and 422 for bad input. This is the contract from `docs/SPEC.md` §8.

| Method & path | Purpose |
|---|---|
| GET `/api/health` | Status: model `{path, name, classes, fine_tuned, device}`, DB kind, storage backend. |
| GET `/api/model` | Contents of `models/model_card.json` (or `{"trained": false}`) plus `plots: [{name, url}]` served at `/static/model/<file>`. |
| GET `/api/dashboard` | Counts (sessions, completed sessions, measurements, scenarios, runs, alerts), vehicles and class totals, recent sessions/runs/alerts. |
| POST `/api/analyze-video` (multipart) | Create a session and enqueue the job → 202 `{session_id, status}`. |
| POST `/api/live/start` | Body `{source, interval_seconds?, conf?, imgsz?, mode?, count_line?}` → 201 with the session id and the first status; 409 if another camera is running, 422 if the source cannot be opened. |
| GET `/api/live/status/{id}` | Running flag, fps, frames, current counts/classes/density, unique tracks and the last 30 per-second records. |
| GET `/api/live/preview/{id}` | Newest annotated frame as `image/jpeg` (`Cache-Control: no-store`). |
| POST `/api/live/stop/{id}` | Stop the thread, finalise the session row, return `{status, summary, snapshot}`. |
| GET `/api/sessions` | Sessions, newest first, with summary fields. |
| GET `/api/sessions/{id}` | Full session including summary, progress and media URLs. |
| GET `/api/sessions/{id}/measurements` | Measurement objects for the session. |
| GET `/api/sessions/{id}/alerts` | Alerts for the session. |
| GET `/api/sessions/{id}/records.csv` | CSV download (`text/csv`, attachment). |
| DELETE `/api/sessions/{id}` | Delete the row and its stored files. |
| POST `/api/traffic-records` | Body `{scenario_name, source_type?, records:[{timestamp, traffic_counts, traffic_density?}]}` → creates an `api` scenario with measurements. |
| GET `/api/traffic-records?source_type=session&source_id=...` | Records in the document's JSON shape (`traffic_counts`, `traffic_density`, `total_vehicles`). |
| POST `/api/scenarios/upload` (multipart `file`, `scenario_name?`, `base_time?`) | Parse, validate and store → `{scenario, validation, preview}`; HTTP 200 even when invalid (the scenario's `status` says so). |
| POST `/api/scenarios/pair` (multipart `horizontal`, `vertical`, `scenario_name?`) | Two files, one per road: horizontal = `east` and/or `west`, vertical = `north` and/or `south` (or one `count`/`total` column per file); header optional, comma/semicolon/tab. Inner join on the same timestamp → `{scenario, validation, preview, merged: {records, start_ts, end_ts, matched_timestamps, missing}}`; `source_type` `combined`, HTTP 200 even when invalid. |
| POST `/api/scenarios/generate` | Body `{preset, duration_seconds?, interval_seconds?, seed?, scenario_name?, start_time?}` → generated scenario plus stored CSV. |
| GET `/api/scenarios/presets` | `[{id, name, description}]` from `list_presets()`. |
| GET `/api/scenarios` / GET `/api/scenarios/{id}` | Scenario list / detail. |
| GET `/api/scenarios/{id}/measurements` | Measurement objects for the scenario. |
| GET `/api/scenarios/{id}/download` | CSV download. |
| DELETE `/api/scenarios/{id}` | Delete scenario, its measurements and stored file. |
| POST `/api/scenarios/combine` | Body `{scenario_name, north_session_id?, south_session_id?, east_session_id?, west_session_id?}` → four-way scenario from single-approach sessions, aligned by interval index. |
| GET `/api/signal-control/defaults` | `DEFAULT_CONFIG` plus parameter descriptions. |
| POST `/api/signal-control` | Body `{source_type, source_id, config?, compare_baseline?, save?}` → run, decisions, history, timeline, metrics, baseline metrics, improvement, records. |
| GET `/api/signal-runs` | Saved runs, newest first. |
| GET `/api/signal-runs/{run_id}` | The same shape as the POST response, re-read from the database. |
| DELETE `/api/signal-runs/{run_id}` | Delete the run and its decisions/history. |

Static mounts: `/media/<path>` for local storage (`STORAGE_BACKEND=local`),
`/static/model/<file>` for `models/plots`. When `frontend/dist` exists the SPA is served from `/`
with a client-side-routing fallback; `/api`, `/media` and `/static` keep priority.

## Traffic scenario CSV format

The preferred (wide) layout — this is also what a video session exports:

```
timestamp,north,south,east,west,north_density,south_density,east_density,west_density
2026-12-05T10:00:00,60,10,20,5,high,low,medium,low
2026-12-05T10:00:05,65,12,15,3,high,low,medium,low
2026-12-05T10:00:10,10,55,20,15,low,high,medium,medium
```

- Delimiters: comma, semicolon, tab, pipe or whitespace, auto-detected. Header required;
  lines starting with `#` are comments.
- Column aliases are case-insensitive: `north|n|north_count|nb`, same for the other directions;
  `timestamp|time|ts|datetime`; `<dir>_density|<dir>_level`; optional `<dir>_occupancy`
  (0–1 or 0–100, normalised).
- Long layout is accepted too: `timestamp,direction,count[,density][,occupancy]`, pivoted to wide.
- Timestamps may be ISO datetimes (`2026-12-05T10:00:00` or `2026-12-05 10:00:00`), a time of day
  (`HH:MM[:SS]`, date = today) or plain second offsets (base `2026-01-01T00:00:00` unless
  `base_time` is given).
- Validation reports `{errors: [{row, column, message}], warnings: [...]}`: negative counts,
  unknown density words, duplicate timestamps and more than 20 000 rows are errors; unsorted rows,
  gaps larger than 3× the median interval and files with fewer than 2 records are warnings. A file
  with errors is stored as `invalid` and contributes no measurements.
- Missing density columns are derived from the counts: `low` < 15, `medium` 15–39, `high` ≥ 40
  vehicles per approach; occupancy levels use 0.12 and 0.30 as thresholds.

Seven ready-to-upload files (plus a table of what each one contains) are in
`sample_data/scenarios/`; see `sample_data/scenarios/README.md`.

## Sample data

- `sample_data/videos/` — two short UA-DETRAC sequences (`detrac_MVI_39501_cloudy.mp4`,
  `detrac_MVI_40774_night.mp4`) with `ground_truth.json` (sequence, weather, frames, fps,
  unique vehicles by class, ignored regions). Used by the counting benchmark in `evaluate.py`
  and handy for a first upload. The clip files are gitignored (UA-DETRAC is only redistributable
  under its own licence), so a fresh clone needs any traffic-camera MP4; `ground_truth.json`
  documents the two sequences the benchmark numbers come from.
- `sample_data/scenarios/` — seven generated CSVs (`doc_example`, `rush_hour`, `heavy_north`,
  `heavy_north_south`, `changing`, `balanced_medium`, `low_all`), all with the same parameters
  (300 s, 5 s interval, seed 7, start `2026-12-05T10:00:00`) and 60 records each.

## Testing and checks

```powershell
# Backend tests: scenario parsing/validation, the signal controller, the API
# (from the repository root; test modules live in backend\tests)
.venv\Scripts\python.exe -m pytest -q

# Deterministic 3D micro-simulation self-test: determinism, seeking, no red-light
# crossing, lamp state == stored history, displayed models == scaled record count
node frontend/src/simulation/engine.selftest.mjs
```

```powershell
# Frontend production build (fails on unresolved imports / bundling errors)
cd frontend
npm run build

# Regenerate the measured benchmark tables + docs/benchmarks.json
.venv\Scripts\python.exe ml\scripts\benchmarks.py

# Re-evaluate a trained run and rewrite models/model_card.json + plots
.venv\Scripts\python.exe ml\scripts\evaluate.py --run traffic_yolov8n_stage3
```

The scenario parser/generator and the controller are pure modules, so they can be exercised
directly, e.g.:

```powershell
.venv\Scripts\python.exe -c "from backend.app.services.scenario_generator import list_presets; print([p['id'] for p in list_presets()])"
```

## What is simulated vs what is measured

This project is honest about which numbers come from a real detector and which come from a model.
The figures in [Results at a glance](#results-at-a-glance) are the measured ones from
`models/model_card.json` and `docs/benchmarks.json`; the table below says, per quantity, where the
number comes from and what it does not prove.

| Quantity | Where it comes from | Caveat |
|---|---|---|
| Vehicle detections, tracks, counts, occupancy, class counts, line crossings | **Measured** from the uploaded video: YOLOv8n detections + ByteTrack IDs, zone polygons, per-interval aggregation. | Accuracy is the detector's, not ground truth; partial visibility, occlusion and camera angle all affect counts. Occupancy is a box-area/zone-area proxy, not a loop detector. Parked vehicles are detected and counted too; the session summary splits moving vs static tracks and `docs/BENCHMARKS.md` shows the effect on the counting benchmark. |
| Alerts (`high_density`, `congestion`, `stopped_vehicle`) | **Rule-based** on those measurements. | Thresholds are fixed in `levels.py` / `video_analyzer.py`, not learned. |
| Detection and counting accuracy, speed, hardware | **Measured** on held-out data by `evaluate.py`. | Only as good as the split and the labels; motorcycle data comes from COCO stills, not CCTV. |
| Scenario CSVs (`sample_data/scenarios`, presets) | **Synthetic**, generated deterministically from a seed. | They describe plausible demand; they are not recordings of a real junction. |
| Signal decisions, green times, reasons | **Simulated**: a deterministic 1 s discrete-time controller fed with the records. | It is a signal-control model, not a field controller; there is no hardware in the loop. |
| Queue estimates, waiting time, delay, `vehicles_served` | **Modelled** inside that simulation: observed counts reset queues, discharge follows `saturation_flow × lanes`. | Not measured by detectors; real queues grow and clear differently. |
| "Adaptive vs fixed" improvement percentages | **Simulated comparison** of two control policies on the same demand. | A benchmark of the controller, not a field trial or a claim about a real intersection. |
| Signal state history, timeline, 3D scene | **Rendered from the stored run**; the 3D engine never decides signals. | The scene draws at most 14 vehicles per approach and scales larger counts; it is a visualisation, not a traffic simulator. |
| Timestamps | Naive local datetimes throughout (no time zone), with `DateTime` → `TIMESTAMP WITHOUT TIME ZONE` in PostgreSQL. | Two machines in different zones will disagree about "local". |
| Uploaded video provenance | Whatever file you upload (the demo clips are UA-DETRAC sequences). | Media stays in local `storage/` or your Supabase bucket, never in git. |

## Documentation

- `docs/SPEC.md` — the contract: configuration, detector rules, video pipeline, database, scenario
  format, density thresholds, controller algorithm, REST API, measurement shape, frontend pages,
  3D simulation.
- `docs/ARCHITECTURE.md` — system, pipeline and ER diagrams plus the controller's safety rules.
- `docs/BENCHMARKS.md` — every measured number (model, counting, controller, simulation) with its
  methodology and caveats; `docs/benchmarks.json` is the machine-readable version produced by
  `ml/scripts/benchmarks.py`.
- `docs/DEPLOYMENT.md` — Vercel + Render + Supabase setup, environment variables and limits;
  `render.yaml` is the matching Render blueprint.
- `docs/POSTGRES.md` — running the backend on PostgreSQL 16 (`docker compose up -d db`), the
  verified DDL check against `database/schema.sql`, and the PostgreSQL equivalents of the demo SQL.
- `docs/DEMO.md` — a 10-minute walkthrough for the project review, with the numbers to quote.
- `database/schema.sql` — PostgreSQL/Supabase DDL equivalent of the ORM models.
- `sample_data/scenarios/README.md` — the generated scenarios and how to upload them.
