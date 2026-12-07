# Sample traffic scenarios

Seven ready-to-use traffic scenario files for the **Scenarios** page and the
adaptive signal controller. Every number in them was produced by the project's
own generator (`backend/app/services/scenario_generator.py`) and serialised by
`records_to_csv()` from `backend/app/services/scenario_io.py` — the exact code
path behind `POST /api/scenarios/generate`. Nothing here is hand-typed.

> `pair/` holds a different kind of fixture: two **hand-written** files
> (`horizontal_traffic.csv`, `vertical_traffic.csv`) for the two-file mode, copied from the example
> table of the project document. They are not generator output; see `pair/README.md`.

All seven files share the same parameters:

| parameter | value |
|---|---|
| duration | 300 s |
| interval | 5 s |
| records per file | 60 (10:00:00 → 10:04:55) |
| seed | 7 |
| start time | `2026-12-05T10:00:00` |

Generation is deterministic: the same preset, seed, duration, interval and
start time always give identical records, and therefore identical files.

## Files

| file | preset id | what it simulates | per-direction counts (min–max) |
|---|---|---|---|
| `doc_example.csv` | `doc_example` | The three records of the project document (10:00:00 N60 S10 E20 W5 · 10:00:05 N65 S12 E15 W3 · 10:00:10 N10 S55 E20 W15), then a smooth continuation of the third record. Best first file to upload when demoing the format from the written specification. | north 2–65, south 10–66, east 13–27, west 3–21 |
| `rush_hour.csv` | `rush_hour` | Demand ramps up and back down over the five minutes while the heaviest approach rotates north → east → south → west. Produces all three density levels, so the controller has something to prioritise and to pre-empt. | north 2–41, south 5–68, east 3–60, west 0–61 |
| `heavy_north.csv` | `heavy_north` | North approach heavy (45–70 vehicles), the other three approaches light (0–12): one dominant movement, a good "does it serve the busy road?" test. | north 46–67, south 1–12, east 1–11, west 0–11 |
| `heavy_north_south.csv` | `heavy_north_south` | North and south heavy, east and west light — a main road through the junction. Shows the difference between the four-phase plan and the two-phase NS/EW plan. | north 47–70, south 47–69, east 1–11, west 1–12 |
| `changing.csv` | `changing` | The heavy approach moves north → south → east → west, one quarter of the scenario each, so the controller has to move its priority with it. | north 0–59, south 1–68, east 0–70, west 1–62 |
| `balanced_medium.csv` | `balanced_medium` | Every approach medium (15–35 vehicles): an evenly loaded junction where the priorities stay close, so the weights decide. | north 15–35, south 16–34, east 17–33, west 17–33 |
| `low_all.csv` | `low_all` | Every approach light (0–12): night-time traffic. Short greens, gap-out and hold are the typical outcomes. | north 0–12, south 0–11, east 0–12, west 3–12 |

Counts above are read back from the generated files themselves.

## File format

Comma-separated, wide layout, one row per timestamp:

```
timestamp,north,south,east,west,north_density,south_density,east_density,west_density
2026-12-05T10:00:00,60,10,20,5,high,low,medium,low
2026-12-05T10:00:05,65,12,15,3,high,low,medium,low
2026-12-05T10:00:10,10,55,20,15,low,high,medium,medium
```

- `*_density` columns are `low | medium | high`; they are optional (derived from
  the counts when missing) and are included here because the generator emits them.
- There are no `*_occupancy` columns: occupancy comes from video frames and is
  unknown for a synthetic scenario, so the parser leaves those fields empty.
- The parser also accepts semicolon/tab/pipe/whitespace delimiters, a long
  layout (`timestamp,direction,count[,density][,occupancy]`), ISO datetimes,
  times of day or plain second offsets, and `#` comment lines — see
  `docs/SPEC.md` §5. These files use the plain ISO wide layout.
- All seven files parse as `status = valid` with zero errors and zero warnings.

## Uploading one on the Scenarios page

1. Start the app (`.\start.ps1`) and open <http://localhost:5173>.
2. In the sidebar open **Scenarios** (`/scenarios`).
3. In the **Upload a TXT or CSV file** panel, drop a file from this folder onto
   the drop zone (or click it to browse).
4. Optionally fill **Scenario name**. Leave **Base time** empty: it is only used
   when timestamps are plain second offsets, and these files carry ISO datetimes.
5. Click **Upload and validate**. The response shows the validation report
   (errors and warnings with physical row numbers), a preview table and a chart.
   A file with warnings is still stored, with `status = valid_with_warnings`;
   a file with errors is stored as `invalid` and contributes no measurements.
6. The scenario appears in the scenario list. Open it to inspect the measurements
   and download the CSV; running the controller from there opens **Adaptive
   control** on the new run, and that run can then be replayed in the 3D
   simulation.

Equivalent API call:

```bash
curl -F "file=@sample_data/scenarios/rush_hour.csv" -F "scenario_name=Rush hour" \
     http://127.0.0.1:8000/api/scenarios/upload
```

## Regenerating or adding more

From the repository root (Windows, bash paths):

```bash
.venv/Scripts/python.exe -c "from backend.app.services.scenario_generator import generate_scenario; from backend.app.services.scenario_io import records_to_csv; from datetime import datetime; recs=generate_scenario('rush_hour', duration_seconds=300, interval_seconds=5, seed=7, start_time=datetime(2026,12,5,10,0,0)); open('sample_data/scenarios/rush_hour.csv','w',encoding='utf-8',newline='').write(records_to_csv([{'timestamp':r.timestamp,'counts':r.counts,'densities':r.densities,'occupancy':r.occupancy} for r in recs]))"
```

Change the preset id (and the output file name) to produce the others. All
preset ids reported by `list_presets()` are:

`heavy_north`, `heavy_south`, `heavy_east`, `heavy_west`,
`heavy_north_south`, `heavy_east_west`, `low_all`, `balanced_medium`,
`rush_hour`, `changing`, `doc_example`, `random_walk`.

This folder ships the seven listed in the table above; the remaining presets
(`heavy_south`, `heavy_east`, `heavy_west`, `heavy_east_west`, `random_walk`)
can be generated on demand, either with the command above or straight from the
**Generate test traffic** panel on the Scenarios page (preset, duration,
interval, seed, optional start time).
