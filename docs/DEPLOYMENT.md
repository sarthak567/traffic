# Deployment

The project runs locally with `.\start.ps1`; this page describes the proposed hosted setup from the
project document (Vercel + a Python host + Supabase). Nothing here is required to demo the system —
it is the path to a public URL.

```mermaid
flowchart LR
    U[Browser] -->|static site| V[Vercel<br/>React build]
    U -->|/api, /media| R[Render / Railway<br/>FastAPI + YOLOv8n]
    R -->|SQLAlchemy| S[(Supabase Postgres)]
    R -->|objects| B[(Supabase Storage)]
    R -->|loads| W[traffic_yolov8n.pt]
```

| Component | Provider | What runs there |
|---|---|---|
| Frontend | Vercel (static) | `frontend/dist` from `npm run build`; `frontend/vercel.json` already rewrites SPA routes |
| Backend | Render / Railway / Fly.io (Python web service) | `uvicorn backend.app.main:app`, YOLOv8n inference, video processing, controller |
| Database | Supabase Postgres | 7 tables from `database/schema.sql` (or created by the ORM on first start) |
| Object storage | Supabase Storage | uploads, annotated videos, thumbnails, CSVs (`STORAGE_BACKEND=supabase`) |

## 1. Supabase (database + storage)

1. Create a project, then run `database/schema.sql` in the SQL editor. It is the PostgreSQL
   equivalent of the ORM models (7 tables, indexes, cascade rules).
2. Storage → create a bucket named `traffic-media` (private is fine; the backend serves files through
   its own `/media` URLs only for local storage, so make it public **or** keep the default and use
   the service key).
3. Copy the connection string (Project settings → Database) and the service role key.

## 2. Backend (Render example)

Use the blueprint in `render.yaml` (Dashboard → New → Blueprint) or create a **Web Service**
manually from the repository:

- Build command:
  `pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu && pip install -r backend/requirements.txt`
- Start command:
  `uvicorn backend.app.main:app --host 0.0.0.0 --port $PORT`
- Health check path: `/api/health`

Environment variables:

| Variable | Value |
|---|---|
| `DATABASE_URL` | `postgresql+psycopg://postgres:<password>@<host>:5432/postgres` (bare `postgresql://` is rewritten to psycopg automatically) |
| `STORAGE_BACKEND` | `supabase` |
| `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` | from the Supabase project |
| `SUPABASE_BUCKET` | `traffic-media` |
| `CORS_ORIGINS` | your Vercel URL, e.g. `https://your-app.vercel.app` (comma-separated for several) |
| `MAX_UPLOAD_MB` | keep at or below the platform's request-body limit (Render: 100 MB by default) |
| `DEVICE` | `cpu` unless the host offers a GPU |
| `MODEL_PATH` | optional; defaults to `models/traffic_yolov8n.pt` when present |

Notes:

- Put the weights in the repo/deploy artifact (`models/traffic_yolov8n.pt`, 6.5 MB) or download them
  at start from the Hugging Face repo used by `setup.ps1`.
- `imageio-ffmpeg` ships an FFmpeg binary in its wheel, so H.264 transcoding works without a system
  FFmpeg install.
- CPU inference is roughly 10–20× slower than the RTX 3060 used for the benchmarks; a 20 s clip can
  take a few minutes. Use a 2 GB+ instance (torch + ultralytics + the model need ~1.2–1.8 GB).
- Only one video job runs at a time by design (single worker thread, others stay `queued`).

## 3. Frontend (Vercel)

- Root directory: `frontend`; framework preset: Vite; build `npm run build`; output `dist`.
- Environment variable `VITE_API_URL=https://<backend-host>` (without a trailing slash).
- `frontend/vercel.json` rewrites every non-asset path to `index.html`, so `/signal`,
  `/simulation/<run_id>` etc. work on a hard refresh.
- `/media/...` URLs point at the backend host, so images and videos load cross-origin; the backend
  serves them with the CORS origins you configured.

## 4. Post-deploy checks

```bash
curl https://<backend>/api/health          # model path, classes, fine_tuned, device, db kind
curl https://<backend>/api/model           # model card + plot URLs
curl -X POST https://<backend>/api/scenarios/generate \
     -H "Content-Type: application/json" \
     -d '{"preset":"rush_hour","duration_seconds":120,"interval_seconds":5}'
```

Then in the UI: upload `sample_data/videos/detrac_MVI_39501_cloudy.mp4` on **Monitor**, open the
session when it completes, press **Run adaptive signal control**, and open the 3D simulation.

## Limits and honest notes

- The free tiers of Render/Railway sleep or throttle; a video job that is interrupted is marked
  `failed` on the next start (the app does not resume it).
- No provider in this list offers a GPU on the free plan, so benchmarks measured on the RTX 3060
  laptop are not the deployment numbers.
- Vercel cannot host the FastAPI backend (no long-running processes, no filesystem, no torch); the
  backend must run on a container/VM host.
- Supabase storage + Postgres are optional: without `DATABASE_URL`/`STORAGE_BACKEND`, the app falls
  back to SQLite and local disk, which is what `start.ps1` uses.
