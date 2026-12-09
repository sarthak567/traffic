# Verification report

Evidence gathered on 2026-12-09 against the running local instance
(`http://127.0.0.1:8000`, SQLite `data/traffic.db`, 9 sessions / 460 measurements /
10 scenarios / 28 signal runs / 214 decisions).

Nothing below is a mock: every number came from the live API or the database.

## 1. How to reproduce

```bash
# backend + built UI on one port
.venv/Scripts/python.exe -m uvicorn backend.app.main:app --host 127.0.0.1 --port 8000

# tests (backend + deterministic frontend engine)
.venv/Scripts/python.exe -m pytest backend/tests -q          # 258 passed
node frontend/src/simulation/engine.selftest.mjs             # ALL 46 CHECKS PASSED
cd frontend && npm run build                                 # dist/ rebuilt
```

## 2. Backend / API checks

| Check | Result |
|---|---|
| `GET /api/health` | `200` |
| `GET /api/signal-runs/{id}/state?t=<mid>` vs the stored timeline, 3 runs (2 × `video_generated`, 1 × `test_file`) | `queues`, `waiting`, `signals` identical for every direction |
| `GET /state?t=` unknown run | `404` |
| `GET /state?t=` past the last sample | `422` (the run's last sample is not its `duration`, so the UI clamps) |
| `GET /state?t=` exactly the last sample | `200` |
| `metrics.conservation` on a fresh run (`run_3d5d73862e`) | `balanced: true`, residual `0.0` on all four approaches (e.g. north 38 initial + 39 arrivals − 48 departures − 14 corrections = 15 final) |
| `POST /api/signal-control` fresh decisions | carry `served_this_green` and `queue_after` (0.0/37.0 on the first decision) |
| `timeline[]` samples | carry `arrivals`, `departures`, `served_totals`, `queues`, `waiting`, `priorities` |

## 3. Live camera end-to-end (`yt_MFmfQzHtlUg.mp4` replayed as a camera source)

```
POST /api/live/start  {"source":"sample_data/videos/yt_MFmfQzHtlUg.mp4","interval_seconds":1.0,
                       "conf":0.25,"mode":"single_approach","direction":"north"}   -> 201 sess_741187a283
GET  /api/live/status   -> {"frames":107,"fps":21.4}
GET  /api/live/events?limit=3 -> offset 2 s: {"total":6,"class_counts":{"car":5,"bus":1},"congestion_status":"free_flow"}
GET  /api/live/stream  -> `event: state` frames at 4 s / 6 s / 7 s, then closed
POST /api/live/stop    -> {"status":"completed","total_unique_vehicles":53,
                           "by_class":{"car":51,"motorcycle":1,"bus":1,"truck":0}}
```

Detections, class split and the unique count are YOLOv8n + ByteTrack output on that
file — no synthetic traffic. The session is stored like an upload, so
`/api/sessions/{id}/measurements`, the CSV export and SQL see it unchanged.

## 4. Spec §19 test map

| # | Requirement | Where | Status |
|---|---|---|---|
| 1 | queue grows on red | `test_queue_grows_on_red_only_through_the_arrivals_it_reports` | ✅ |
| 2 | queue shrinks on green | `test_green_queues_shrink_only_by_discharge_and_never_below_zero` | ✅ |
| 3 | queue reaches zero | `test_exact_zero_queue_and_the_zero_event_it_counts` | ✅ |
| 4 | unserved vehicles remain | `test_residual_queue_survives_green_to_red_and_then_grows` | ✅ |
| 5 | new arrivals after clearing | same + `test_arrivals_are_only_booked_at_observation_seconds` | ✅ |
| 6 | no negative queue | `test_green_queues_shrink_only_by_discharge_and_never_below_zero` | ✅ |
| 7 | max green | `test_adaptive_extend_never_plans_past_max_green`, `test_safety_invariants_hold_for_a_five_minute_rush_hour` | ✅ |
| 8 | starvation / fairness | `test_safety_invariants_hold_for_a_five_minute_rush_hour` (`max_wait` guard) | ✅ (controller level) |
| 9 | no conflicting greens | same safety test across every transition | ✅ |
| 10 | yellow + all-red clearance | same safety test (3 s yellow / 2 s all-red) | ✅ |
| 11 | arrivals derived from tracking | `backend/tests/test_video_analyzer.py` + the live run above | ✅ for uploads/live files; no annotated ground-truth clip |
| 12 | no double counting | tracker identity + `test_video_analyzer.py` | ✅ unit level |
| 13 | backend ↔ 3D sync | `/state` cross-check (§2) + `test_state_endpoint_matches_the_stored_timeline` | ✅ data level |
| 14 | deterministic replay | `test_same_records_and_config_give_the_identical_result`, `test_decision_hash_is_the_sha256_...` | ✅ |
| 15 | playback seeking | `engine.selftest.mjs` (forward 158 ms / backward 82 ms on a 1 h run) | ✅ engine level |
| 16 | live disconnection | `test_stream_reports_stopped_when_the_camera_leaves_the_registry`, `test_stream_reports_error_when_the_worker_failed` | ✅ |
| 17 | end of recording | `test_accounting_fields_are_additive_on_every_output` + live replay stops at EOF | ✅ |
| 18 | queue conservation | `test_conservation_is_balanced_for_every_preset` | ✅ |
| 19 | multi-camera sync | not implemented (single source per run) | ❌ |
| 20 | long-run stability | `engine.selftest.mjs` 1 h run, bounded models (14/approach) + `test_corrections_are_capped...` | ✅ partial |

## 5. Known limitations (not claimed as done)

- **Per-decision ledger is transient.** `served_this_green` / `queue_after` are computed
  and returned by `POST /api/signal-control`, but `signal_decisions` has no columns for
  them, so `GET /api/signal-runs/{id}` cannot replay them. Persisting them needs a schema
  migration on both SQLite and `database/schema.sql`.
- **No per-vehicle event table.** Arrivals/departures are stored as per-interval
  aggregates (`traffic_measurements`, timeline samples), not one row per vehicle event.
- **No camera-region calibration UI.** Approach zones/polygons are not editable; the live
  worker supports `intersection` and `single_approach` with a horizontal count line.
- **One camera per run.** The four approaches are driven per timestamp by the pair CSV or
  by the measured counts; four synchronized camera streams are not wired.
- **No field validation.** All improvements (`improvement`, baseline comparison) are
  modelled numbers from the simulation, not measured on a real junction.
- **3D positions are modelled.** Vehicles are placed on deterministic paths from the
  counts; they are not reconstructed from camera trajectories. The UI says so.

## 6. Seed IDs used above

| Kind | ID |
|---|---|
| uploaded video run | `run_18cf1c6c6d` |
| two-file (horizontal/vertical CSV) run | `run_3d5d73862e` |
| live camera test session | `sess_741187a283` |
| sample upload | `sample_data/videos/yt_MFmfQzHtlUg.mp4` |
| SQL demo queries | `docs/demo_queries.sql` |
