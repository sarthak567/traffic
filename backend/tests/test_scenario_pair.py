"""Two-file scenario upload (horizontal + vertical road) — POST /api/scenarios/pair.

The two files are joined on the timestamps they have in common; nothing is invented
for a timestamp that appears in only one of them. The stored scenario uses the same
storage path as `/api/scenarios/upload` (source_type `combined`, same CSV writer).
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from backend.app.services.levels import DIRECTIONS, level_from_count

SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample_data" / "scenarios" / "pair"

HORIZONTAL_CSV = """timestamp,east,west
2026-12-05T10:00:00,5,8
2026-12-05T10:00:10,8,10
2026-12-05T10:00:20,12,15
2026-12-05T10:00:30,20,18
2026-12-05T10:00:40,25,22
"""

VERTICAL_CSV = """timestamp,north,south
2026-12-05T10:00:00,40,35
2026-12-05T10:00:10,45,40
2026-12-05T10:00:20,30,25
2026-12-05T10:00:30,15,12
2026-12-05T10:00:40,10,8
"""

EXPECTED_COUNTS = [
    {"north": 40, "south": 35, "east": 5, "west": 8},
    {"north": 45, "south": 40, "east": 8, "west": 10},
    {"north": 30, "south": 25, "east": 12, "west": 15},
    {"north": 15, "south": 12, "east": 20, "west": 18},
    {"north": 10, "south": 8, "east": 25, "west": 22},
]
EXPECTED_TIMESTAMPS = [f"2026-12-05T10:00:{second}" for second in ("00", "10", "20", "30", "40")]


def _as_bytes(value: str | bytes) -> bytes:
    return value.encode("utf-8") if isinstance(value, str) else value


def _pair(
    client,
    horizontal: str | bytes,
    vertical: str | bytes,
    *,
    horizontal_name: str = "horizontal_traffic.csv",
    vertical_name: str = "vertical_traffic.csv",
    **form: str,
):
    return client.post(
        "/api/scenarios/pair",
        files={
            "horizontal": (horizontal_name, _as_bytes(horizontal), "text/csv"),
            "vertical": (vertical_name, _as_bytes(vertical), "text/csv"),
        },
        data=form,
    )


def _measurements(client, scenario_id: str) -> list[dict[str, Any]]:
    response = client.get(f"/api/scenarios/{scenario_id}/measurements")
    assert response.status_code == 200
    return response.json()


# ---------------------------------------------------------------------------
# happy path
# ---------------------------------------------------------------------------


def test_pair_merges_both_roads_on_the_shared_timestamps(client) -> None:
    response = _pair(client, HORIZONTAL_CSV, VERTICAL_CSV, scenario_name="Crossroads")

    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"scenario", "validation", "preview", "merged"}
    assert body["validation"]["errors"] == []
    assert body["validation"]["warnings"] == []
    scenario = body["scenario"]
    assert scenario["status"] == "valid"
    assert scenario["source_type"] == "combined"
    assert scenario["scenario_name"] == "Crossroads"
    assert scenario["record_count"] == 5
    assert scenario["start_ts"] == EXPECTED_TIMESTAMPS[0]
    assert scenario["end_ts"] == EXPECTED_TIMESTAMPS[-1]
    assert scenario["file_url"].startswith("/media/scenarios/")

    # every record carries all four directions, densities derived from the counts
    assert [row["counts"] for row in body["preview"]] == EXPECTED_COUNTS
    first = body["preview"][0]
    assert first["densities"] == {d: level_from_count(first["counts"][d]) for d in DIRECTIONS}
    assert first["densities"] == {"north": "high", "south": "medium", "east": "low", "west": "low"}
    assert first["total_vehicles"] == 88
    assert body["merged"] == {
        "records": 5,
        "start_ts": EXPECTED_TIMESTAMPS[0],
        "end_ts": EXPECTED_TIMESTAMPS[-1],
        "matched_timestamps": 5,
        "missing": 0,
    }

    scenario_id = scenario["scenario_id"]
    stored = _measurements(client, scenario_id)
    assert len(stored) == 5
    assert [row["counts"] for row in stored] == EXPECTED_COUNTS
    assert [row["timestamp"] for row in stored] == EXPECTED_TIMESTAMPS
    assert [row["offset_seconds"] for row in stored] == [0.0, 10.0, 20.0, 30.0, 40.0]
    assert all(row["source_type"] == "combined" for row in stored)
    assert [row["densities"] for row in stored] == [
        {d: level_from_count(counts[d]) for d in DIRECTIONS} for counts in EXPECTED_COUNTS
    ]


def test_pair_preview_holds_at_most_ten_records(client) -> None:
    horizontal = "\n".join(
        ["timestamp,east,west", *(f"2026-12-05T10:00:{second:02d},{second},{second + 1}" for second in range(12))]
    )
    vertical = "\n".join(
        ["timestamp,north,south", *(f"2026-12-05T10:00:{second:02d},{second * 2},{second * 3}" for second in range(12))]
    )
    response = _pair(client, horizontal, vertical)

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["scenario"]["status"] == "valid"
    assert body["scenario"]["record_count"] == 12
    assert len(body["preview"]) == 10
    assert body["merged"]["records"] == 12
    assert [row["timestamp"] for row in body["preview"]] == [
        f"2026-12-05T10:00:{second:02d}" for second in range(10)
    ]


# ---------------------------------------------------------------------------
# inner join: only timestamps present in both files
# ---------------------------------------------------------------------------


def test_pair_keeps_only_the_common_timestamps(client) -> None:
    horizontal = HORIZONTAL_CSV + "2026-12-05T10:01:00,30,26\n"  # only in the horizontal file
    vertical = VERTICAL_CSV + "2026-12-05T11:00:00,7,6\n"  # only in the vertical file
    response = _pair(client, horizontal, vertical)

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["validation"]["errors"] == []
    assert body["scenario"]["status"] == "valid_with_warnings"
    assert body["scenario"]["record_count"] == 5
    assert body["merged"] == {
        "records": 5,
        "start_ts": EXPECTED_TIMESTAMPS[0],
        "end_ts": EXPECTED_TIMESTAMPS[-1],
        "matched_timestamps": 5,
        "missing": 2,
    }
    assert any("only one file" in warning["message"] for warning in body["validation"]["warnings"])

    stored = _measurements(client, body["scenario"]["scenario_id"])
    assert [row["timestamp"] for row in stored] == EXPECTED_TIMESTAMPS
    assert [row["counts"] for row in stored] == EXPECTED_COUNTS
    # the unmatched rows are absent, not zero-filled
    stored_timestamps = {row["timestamp"] for row in stored}
    assert "2026-12-05T10:01:00" not in stored_timestamps
    assert "2026-12-05T11:00:00" not in stored_timestamps


def test_pair_without_a_common_timestamp_is_invalid_and_stores_nothing(client) -> None:
    horizontal = "timestamp,east,west\n2026-12-05T10:00:00,5,8\n2026-12-05T10:00:10,8,10\n"
    vertical = "timestamp,north,south\n2026-12-05T12:00:00,40,35\n2026-12-05T12:00:10,45,40\n"
    response = _pair(client, horizontal, vertical)

    assert response.status_code == 200, "a valid request with unusable data is not an HTTP error"
    body = response.json()
    assert body["scenario"]["status"] == "invalid"
    assert body["scenario"]["record_count"] == 0
    assert body["preview"] == []
    assert body["merged"] == {
        "records": 0,
        "start_ts": "",
        "end_ts": "",
        "matched_timestamps": 0,
        "missing": 4,
    }
    messages = [error["message"] for error in body["validation"]["errors"]]
    assert "No timestamp appears in both files" in messages

    scenario_id = body["scenario"]["scenario_id"]
    assert _measurements(client, scenario_id) == []
    assert client.get(f"/api/scenarios/{scenario_id}").json()["status"] == "invalid"


# ---------------------------------------------------------------------------
# tolerance of the two input files
# ---------------------------------------------------------------------------


def test_pair_reports_a_bad_csv_and_stores_no_measurements(client) -> None:
    horizontal = HORIZONTAL_CSV.replace("2026-12-05T10:00:10,8,10", "2026-12-05T10:00:10,-8,10")
    response = _pair(client, horizontal, VERTICAL_CSV)

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["scenario"]["status"] == "invalid"
    assert body["scenario"]["record_count"] == 0
    errors = body["validation"]["errors"]
    assert errors, body["validation"]
    assert any("-8" in error["message"] for error in errors)
    assert any(error["row"] == 3 for error in errors)
    # the four good timestamps still merge, but nothing is stored for an invalid scenario
    assert body["merged"]["records"] == 4
    assert body["merged"]["matched_timestamps"] == 4
    assert _measurements(client, body["scenario"]["scenario_id"]) == []


def test_pair_accepts_a_single_count_column_per_file(client) -> None:
    horizontal = "time;count\n2026-12-05T10:00:00;9\n2026-12-05T10:00:10;11\n"
    vertical = "ts\ttotal\n2026-12-05T10:00:00\t40\n2026-12-05T10:00:10\t20\n"
    response = _pair(client, horizontal, vertical)

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["validation"]["errors"] == []
    assert body["scenario"]["status"] == "valid_with_warnings"
    assert body["scenario"]["record_count"] == 2
    # a single count is the count of that road: stored on its first direction, other stays 0
    assert [row["counts"] for row in body["preview"]] == [
        {"north": 40, "south": 0, "east": 9, "west": 0},
        {"north": 20, "south": 0, "east": 11, "west": 0},
    ]
    assert any("Single count column" in warning["message"] for warning in body["validation"]["warnings"])
    assert len(_measurements(client, body["scenario"]["scenario_id"])) == 2


def test_pair_parses_files_without_a_header_row(client) -> None:
    horizontal = "2026-12-05 10:00:00,5,8\n2026-12-05 10:00:10,12,15\n"
    vertical = "2026-12-05T10:00:00\t40\t35\n2026-12-05T10:00:10\t30\t25\n"
    response = _pair(client, horizontal, vertical)

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["validation"]["errors"] == [], body["validation"]
    assert [row["counts"] for row in body["preview"]] == [
        {"north": 40, "south": 35, "east": 5, "west": 8},
        {"north": 30, "south": 25, "east": 12, "west": 15},
    ]


def test_pair_sorts_unsorted_rows_by_timestamp(client) -> None:
    horizontal = (
        "timestamp,east,west\n"
        "2026-12-05T10:00:20,12,15\n"
        "2026-12-05T10:00:00,5,8\n"
        "2026-12-05T10:00:10,8,10\n"
    )
    vertical = (
        "timestamp,north,south\n"
        "2026-12-05T10:00:10,45,40\n"
        "2026-12-05T10:00:20,30,25\n"
        "2026-12-05T10:00:00,40,35\n"
    )
    response = _pair(client, horizontal, vertical)

    assert response.status_code == 200, response.text
    body = response.json()
    assert [row["timestamp"] for row in body["preview"]] == EXPECTED_TIMESTAMPS[:3]
    assert [row["offset_seconds"] for row in body["preview"]] == [0.0, 10.0, 20.0]
    assert any("not in time order" in warning["message"] for warning in body["validation"]["warnings"])
    stored = _measurements(client, body["scenario"]["scenario_id"])
    assert [row["timestamp"] for row in stored] == EXPECTED_TIMESTAMPS[:3]


def test_pair_rejects_an_unsupported_extension(client) -> None:
    response = client.post(
        "/api/scenarios/pair",
        files={
            "horizontal": ("horizontal.pdf", b"%PDF-1.4", "application/pdf"),
            "vertical": ("vertical_traffic.csv", VERTICAL_CSV.encode("utf-8"), "text/csv"),
        },
    )

    assert response.status_code == 422
    assert "Unsupported file type" in response.json()["detail"]


# ---------------------------------------------------------------------------
# the shipped sample files and the video interval default
# ---------------------------------------------------------------------------


def test_sample_pair_files_merge_into_the_documented_records(client) -> None:
    response = _pair(
        client,
        (SAMPLE_DIR / "horizontal_traffic.csv").read_bytes(),
        (SAMPLE_DIR / "vertical_traffic.csv").read_bytes(),
        horizontal_name="horizontal_traffic.csv",
        vertical_name="vertical_traffic.csv",
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["scenario"]["status"] == "valid"
    assert body["merged"]["records"] == 5
    assert [row["timestamp"] for row in body["preview"]] == EXPECTED_TIMESTAMPS
    assert [row["counts"] for row in body["preview"]] == EXPECTED_COUNTS


def test_analyze_video_interval_defaults_to_ten_seconds(client) -> None:
    """A one-minute video then yields six ten-second rows (form field omitted)."""
    schema = client.get("/openapi.json").json()
    body_ref = schema["paths"]["/api/analyze-video"]["post"]["requestBody"]["content"]["multipart/form-data"][
        "schema"
    ]["$ref"]
    form = schema["components"]["schemas"][body_ref.rsplit("/", 1)[-1]]["properties"]

    assert form["interval_seconds"]["default"] == 10.0
