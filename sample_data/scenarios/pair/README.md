# Sample two-file scenario (horizontal + vertical road)

Two hand-written CSVs for the **two-file mode** of the Scenarios page
(`POST /api/scenarios/pair`). Each file holds one road of the junction:

| file | road | columns | values |
|---|---|---|---|
| `horizontal_traffic.csv` | horizontal (East–West) | `timestamp,east,west` | E5 W8 · E8 W10 · E12 W15 · E20 W18 · E25 W22 |
| `vertical_traffic.csv` | vertical (North–South) | `timestamp,north,south` | N40 S35 · N45 S40 · N30 S25 · N15 S12 · N10 S8 |

The numbers are the example tables of the project document, written out with full
ISO timestamps on the fixed date `2026-12-05`, starting at `10:00:00` and 10 s
apart (`10:00:00`, `10:00:10`, … `10:00:40`).

```csv
timestamp,east,west
2026-12-05T10:00:00,5,8
2026-12-05T10:00:10,8,10
...
```

```csv
timestamp,north,south
2026-12-05T10:00:00,40,35
2026-12-05T10:00:10,45,40
...
```

## What the endpoint does with them

- Both files are parsed tolerantly: comma/semicolon/tab, a header row is optional
  (`timestamp`/`time`/`ts`/`datetime`), and instead of two direction columns a file
  may carry one `count`/`total` column meaning "the count of this road".
- The two files are joined on the timestamps they have in common (inner join), so
  the result is five wide records `{north, south, east, west}` at 10 s intervals.
  A timestamp that appears in only one file is skipped and counted in `missing`;
  nothing is filled in or interpolated.
- Density levels are **not** read from the files: they are derived from the counts
  with `docs/SPEC.md` §6 thresholds (low < 15, medium 15–39, high ≥ 40), so here
  north starts `high`, south `medium`, and both horizontal approaches `low`.
- The merged records are stored as a normal scenario (`source_type = "combined"`,
  CSV written with `records_to_csv()`), usable by the adaptive signal controller
  and the 3D simulation like any other scenario.

## Using them

On the Scenarios page pick the two-file mode and choose the horizontal file and
the vertical file, or from the repository root:

```bash
curl -F "horizontal=@sample_data/scenarios/pair/horizontal_traffic.csv" \
     -F "vertical=@sample_data/scenarios/pair/vertical_traffic.csv" \
     -F "scenario_name=Spec example junction" \
     http://127.0.0.1:8000/api/scenarios/pair
```

The response is `{scenario, validation, preview, merged}`: five merged records,
`"matched_timestamps": 5`, `"missing": 0`, no errors and no warnings
(`status = valid`).

The single-file scenarios in `sample_data/scenarios/` are unrelated generated
files; see `sample_data/scenarios/README.md` for those.
