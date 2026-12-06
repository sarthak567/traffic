# Architecture

## System overview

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
        IO[Scenario parser / validator<br/>bot scenario generator]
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

## Pipeline A — AI traffic monitoring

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

## Pipeline B — adaptive signal control

```mermaid
flowchart TD
    S1[Video-generated records] --> R[Records sorted by timestamp]
    S2[Uploaded / bot-generated TXT-CSV scenario] --> R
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

Safety rules enforced by construction and verified in tests and run metrics:
- only one approach (four-phase) or one compatible pair N+S / E+W (two-phase) is green at a time;
- every green → red change passes through yellow and all-red clearance;
- green time is never below `min_green` and never above `max_green` while another approach waits;
- an approach with waiting vehicles is served within `max_wait` seconds (starvation guard).

## Database (ER)

```mermaid
erDiagram
    traffic_sessions ||--o{ traffic_measurements : produces
    traffic_sessions ||--o{ traffic_alerts : raises
    traffic_scenarios ||--o{ traffic_measurements : contains
    signal_runs ||--o{ signal_decisions : makes
    signal_runs ||--o{ signal_history : records
    signal_decisions ||--o{ signal_history : starts
    traffic_sessions ||..o{ signal_runs : "source (video_generated)"
    traffic_scenarios ||..o{ signal_runs : "source (test_file)"
```

## Model development

```mermaid
flowchart LR
    A[UA-DETRAC 9.9 GB zip on HF] -->|HTTP range requests, only sampled frames| B[XML → YOLO labels<br/>ignored regions masked]
    C[COCO 2017 annotations] -->|motorcycle images only| D[COCO → YOLO labels]
    B --> E[traffic4 dataset<br/>sequence-level train/val/test split]
    D --> E
    E --> F[Fine-tune YOLOv8n<br/>COCO-pretrained, RTX 3060]
    F --> G[Evaluate on held-out test split<br/>+ counting on held-out videos]
    G --> H[models/traffic_yolov8n.pt + model_card.json]
    H --> I[FastAPI inference]
    H --> J[Hugging Face model repo]
```
