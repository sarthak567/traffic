"""Scenario file parsing/validation and the generator presets (spec §5, §6)."""
from __future__ import annotations

from datetime import datetime

import pytest

from backend.app.services.levels import DIRECTIONS, level_from_count
from backend.app.services.scenario_generator import PRESETS, generate_scenario, list_presets
from backend.app.services.scenario_io import (
    OFFSET_BASE,
    parse_scenario_bytes,
    parse_scenario_text,
    records_to_csv,
)

WIDE_CSV = """timestamp,north,south,east,west,north_density,south_density,east_density,west_density
2026-12-05T10:00:00,60,10,20,5,high,low,medium,low
2026-12-05T10:00:05,65,12,15,3,high,low,medium,low
2026-12-05T10:00:10,70,8,18,4,high,low,medium,low
"""

EXPECTED_COUNTS = [
    {"north": 60, "south": 10, "east": 20, "west": 5},
    {"north": 65, "south": 12, "east": 15, "west": 3},
    {"north": 70, "south": 8, "east": 18, "west": 4},
]


def _errors(result) -> list[dict]:
    return result.report.to_dict()["errors"]


def _warnings(result) -> list[dict]:
    return result.report.to_dict()["warnings"]


# ---------------------------------------------------------------------------
# wide layout, delimiter auto-detection
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("label", "text"),
    [
        ("comma", WIDE_CSV),
        ("semicolon", WIDE_CSV.replace(",", ";")),
        ("tab", WIDE_CSV.replace(",", "\t")),
        ("pipe", WIDE_CSV.replace(",", "|")),
        (
            "whitespace",
            "\n".join(line.replace(",", " ") for line in WIDE_CSV.strip().splitlines()) + "\n",
        ),
    ],
)
def test_wide_layout_is_parsed_with_every_delimiter(label: str, text: str) -> None:
    result = parse_scenario_bytes(text.encode("utf-8"))

    assert result.status == "valid", _errors(result)
    assert result.layout == "wide"
    assert [record.counts for record in result.records] == EXPECTED_COUNTS
    assert any(label in info for info in result.report.info), result.report.info
    assert [record.timestamp for record in result.records] == [
        datetime(2026, 12, 5, 10, 0, second) for second in (0, 5, 10)
    ]
    assert result.records[0].densities == {
        "north": "high",
        "south": "low",
        "east": "medium",
        "west": "low",
    }


def test_comment_lines_and_blank_lines_are_ignored() -> None:
    text = "# exported by the dashboard\n\n" + WIDE_CSV + "\n# trailing comment\n"
    result = parse_scenario_bytes(text.encode("utf-8"))
    assert result.status == "valid", _errors(result)
    assert len(result.records) == 3


def test_whitespace_file_with_unquoted_date_and_time() -> None:
    text = """timestamp north south east west
2026-12-05 10:00:00 60 10 20 5
2026-12-05 10:00:05 65 12 15 3
"""
    result = parse_scenario_text(text)
    assert result.status == "valid", _errors(result)
    assert [record.counts for record in result.records] == EXPECTED_COUNTS[:2]
    assert result.records[0].timestamp == datetime(2026, 12, 5, 10, 0, 0)


def test_density_columns_are_optional_and_derived_from_counts() -> None:
    text = """timestamp,north,south,east,west
2026-12-05T10:00:00,60,10,20,5
2026-12-05T10:00:05,39,15,14,0
"""
    result = parse_scenario_text(text)
    assert result.status == "valid", _errors(result)
    assert result.records[0].densities == {"north": "high", "south": "low", "east": "medium", "west": "low"}
    # spec §6 thresholds: high >= 40, medium 15-39, low < 15
    assert result.records[1].densities == {"north": "medium", "south": "medium", "east": "low", "west": "low"}
    for record in result.records:
        for direction in DIRECTIONS:
            assert record.densities[direction] == level_from_count(record.counts[direction])


# ---------------------------------------------------------------------------
# long layout
# ---------------------------------------------------------------------------


def test_long_layout_is_pivoted_to_wide() -> None:
    text = """timestamp,direction,count,density,occupancy
2026-12-05T10:00:00,north,60,high,0.31
2026-12-05T10:00:00,south,10,low,0.05
2026-12-05T10:00:00,east,20,medium,0.20
2026-12-05T10:00:00,west,5,,
2026-12-05T10:00:05,N,65,high,0.35
2026-12-05T10:00:05,S,12,low,
2026-12-05T10:00:05,E,15,medium,
2026-12-05T10:00:05,W,3,low,
"""
    result = parse_scenario_bytes(text.encode("utf-8"))

    assert result.layout == "long"
    assert [record.counts for record in result.records] == EXPECTED_COUNTS[:2]
    assert result.records[0].densities["north"] == "high"
    assert result.records[0].occupancy["north"] == pytest.approx(0.31)
    assert result.records[0].occupancy["west"] is None
    assert result.status == "valid", _errors(result)


def test_long_layout_missing_direction_becomes_zero_with_a_warning() -> None:
    text = """timestamp,direction,count
2026-12-05T10:00:00,north,60
2026-12-05T10:00:00,south,10
2026-12-05T10:00:05,north,65
"""
    result = parse_scenario_bytes(text.encode("utf-8"))

    assert result.status == "valid_with_warnings", _errors(result)
    assert result.records[0].counts == {"north": 60, "south": 10, "east": 0, "west": 0}
    assert result.records[1].counts == {"north": 65, "south": 0, "east": 0, "west": 0}
    messages = " ".join(warning["message"] for warning in _warnings(result))
    assert "using 0" in messages


def test_long_layout_rejects_unknown_direction() -> None:
    text = """timestamp,direction,count
2026-12-05T10:00:00,north,60
2026-12-05T10:00:00,north_east,10
"""
    result = parse_scenario_bytes(text.encode("utf-8"))
    assert result.status == "invalid"
    assert any("Unknown direction" in error["message"] for error in _errors(result))


# ---------------------------------------------------------------------------
# timestamp forms
# ---------------------------------------------------------------------------


def test_iso_timestamps_are_read_verbatim() -> None:
    text = """timestamp,north,south,east,west
2026-12-05T10:00:00,60,10,20,5
2026-12-05 10:00:05,65,12,15,3
"""
    result = parse_scenario_text(text)
    assert result.status == "valid", _errors(result)
    assert [record.timestamp for record in result.records] == [
        datetime(2026, 12, 5, 10, 0, 0),
        datetime(2026, 12, 5, 10, 0, 5),
    ]


def test_time_of_day_timestamps_use_the_given_date() -> None:
    text = """time,north,south,east,west
10:00:00,60,10,20,5
10:00:05,65,12,15,3
"""
    base = datetime(2026, 3, 4, 8, 30, 0)
    result = parse_scenario_bytes(text.encode("utf-8"), base_time=base)
    assert result.status == "valid", _errors(result)
    assert [record.timestamp for record in result.records] == [
        datetime(2026, 3, 4, 10, 0, 0),
        datetime(2026, 3, 4, 10, 0, 5),
    ]
    assert any("times of day" in info for info in result.report.info)


def test_second_offset_timestamps_use_the_offset_base() -> None:
    text = """timestamp,north,south,east,west
0,60,10,20,5
5,65,12,15,3
"""
    result = parse_scenario_text(text)
    assert result.status == "valid", _errors(result)
    assert [record.timestamp for record in result.records] == [
        OFFSET_BASE,
        OFFSET_BASE.replace(second=5),
    ]
    assert any("second offsets" in info for info in result.report.info)

    with_base = parse_scenario_bytes(text.encode("utf-8"), base_time=datetime(2026, 12, 5, 9, 0, 0))
    assert [record.timestamp for record in with_base.records] == [
        datetime(2026, 12, 5, 9, 0, 0),
        datetime(2026, 12, 5, 9, 0, 5),
    ]


def test_mixed_timestamp_formats_are_rejected() -> None:
    text = """timestamp,north,south,east,west
2026-12-05T10:00:00,60,10,20,5
5,65,12,15,3
"""
    result = parse_scenario_text(text)
    assert result.status == "invalid"
    assert any("differs from row" in error["message"] for error in _errors(result))


# ---------------------------------------------------------------------------
# column aliases
# ---------------------------------------------------------------------------


def test_column_aliases_are_accepted() -> None:
    text = """date_time,north,sb,e_count,westbound,n_level,s_density
2026-12-05T10:00:00,60,10,20,5,medium,high
2026-12-05T10:00:05,30,12,15,3,,
"""
    result = parse_scenario_bytes(text.encode("utf-8"))

    assert result.status == "valid", _errors(result)
    assert [record.counts for record in result.records] == [
        {"north": 60, "south": 10, "east": 20, "west": 5},
        {"north": 30, "south": 12, "east": 15, "west": 3},
    ]
    # explicit density wins over the derived level; empty cells are derived
    assert result.records[0].densities == {"north": "medium", "south": "high", "east": "medium", "west": "low"}
    assert result.records[1].densities == {"north": "medium", "south": "low", "east": "medium", "west": "low"}


@pytest.mark.parametrize("north_column", ["north", "n", "nb", "north_count", "northbound", "n_count"])
def test_documented_count_column_aliases(north_column: str) -> None:
    text = (
        f"timestamp,{north_column},south,east,west\n"
        "2026-12-05T10:00:00,60,10,20,5\n"
        "2026-12-05T10:00:05,65,12,15,3\n"
    )
    result = parse_scenario_text(text)

    assert result.status == "valid", _errors(result)
    assert [record.counts["north"] for record in result.records] == [60, 65]
    assert [record.counts["south"] for record in result.records] == [10, 12]


@pytest.mark.parametrize("timestamp_column", ["timestamp", "time", "ts", "datetime", "date_time"])
def test_documented_timestamp_column_aliases(timestamp_column: str) -> None:
    text = (
        f"{timestamp_column},north,south,east,west\n"
        "2026-12-05T10:00:00,60,10,20,5\n"
        "2026-12-05T10:00:05,65,12,15,3\n"
    )
    result = parse_scenario_text(text)

    assert result.status == "valid", _errors(result)
    assert result.records[1].timestamp == datetime(2026, 12, 5, 10, 0, 5)


@pytest.mark.parametrize("density_column", ["north_density", "north_level", "n_density", "n_level"])
def test_documented_density_column_aliases(density_column: str) -> None:
    text = (
        f"timestamp,north,south,east,west,{density_column}\n"
        "2026-12-05T10:00:00,10,10,20,5,high\n"
        "2026-12-05T10:00:05,65,12,15,3,\n"
    )
    result = parse_scenario_text(text)

    assert result.status == "valid", _errors(result)
    # explicit level wins over the count-derived one; the empty cell is derived
    assert result.records[0].densities["north"] == "high"
    assert result.records[1].densities["north"] == "high"


def test_wait_column_is_ignored_with_a_warning() -> None:
    text = """timestamp,north,south,east,west,north_wait
2026-12-05T10:00:00,60,10,20,5,12
2026-12-05T10:00:05,65,12,15,3,14
"""
    result = parse_scenario_text(text)
    assert result.status == "valid_with_warnings"
    assert result.records[0].counts["north"] == 60
    assert any(warning["column"] == "north_wait" for warning in _warnings(result))


def test_percent_occupancy_is_normalised() -> None:
    text = """timestamp,north,south,east,west,north_occupancy,south_occupancy
2026-12-05T10:00:00,60,10,20,5,31,5
2026-12-05T10:00:05,65,12,15,3,25,4
"""
    result = parse_scenario_text(text)
    assert result.status == "valid_with_warnings"
    assert result.records[0].occupancy["north"] == pytest.approx(0.31)
    assert result.records[0].occupancy["south"] == pytest.approx(0.05)
    assert any("percentages" in warning["message"] for warning in _warnings(result))


# ---------------------------------------------------------------------------
# invalid files
# ---------------------------------------------------------------------------


def test_negative_count_is_an_error() -> None:
    text = """timestamp,north,south,east,west
2026-12-05T10:00:00,-5,10,20,5
2026-12-05T10:00:05,65,12,15,3
"""
    result = parse_scenario_text(text)

    assert result.status == "invalid"
    errors = _errors(result)
    assert len(errors) == 1, errors
    assert errors[0]["row"] == 2
    assert errors[0]["column"] == "north"
    assert "non-negative" in errors[0]["message"]
    # the broken row is dropped, the good one is kept for the preview
    assert [record.counts["north"] for record in result.records] == [65]


def test_unknown_density_word_is_an_error() -> None:
    text = """timestamp,north,south,east,west,north_density
2026-12-05T10:00:00,60,10,20,5,gridlock
2026-12-05T10:00:05,65,12,15,3,low
"""
    result = parse_scenario_text(text)

    assert result.status == "invalid"
    errors = _errors(result)
    assert len(errors) == 1, errors
    assert errors[0]["row"] == 2
    assert errors[0]["column"] == "north_density"
    assert "gridlock" in errors[0]["message"]


def test_duplicate_timestamp_is_an_error() -> None:
    text = """timestamp,north,south,east,west
2026-12-05T10:00:00,60,10,20,5
2026-12-05T10:00:00,65,12,15,3
"""
    result = parse_scenario_text(text)

    assert result.status == "invalid"
    errors = _errors(result)
    assert len(errors) == 1, errors
    assert errors[0]["column"] == "timestamp"
    assert errors[0]["row"] == 3
    assert "Duplicate timestamp" in errors[0]["message"]


@pytest.mark.parametrize(
    ("label", "data"),
    [
        ("empty", b""),
        ("blank lines only", b"\n\n   \n"),
        ("comments only", b"# nothing here\n# really\n"),
    ],
)
def test_empty_file_is_an_error(label: str, data: bytes) -> None:
    result = parse_scenario_bytes(data)
    assert result.status == "invalid", label
    assert result.records == []
    assert any("empty" in error["message"].lower() for error in _errors(result))


def test_header_without_data_rows_is_an_error() -> None:
    result = parse_scenario_text("timestamp,north,south,east,west\n")
    assert result.status == "invalid"
    assert any("No data rows" in error["message"] for error in _errors(result))


def test_unknown_column_is_a_warning_not_an_error() -> None:
    text = """timestamp,north,south,east,west,mystery
2026-12-05T10:00:00,60,10,20,5,42
2026-12-05T10:00:05,65,12,15,3,43
"""
    result = parse_scenario_text(text)
    assert result.status == "valid_with_warnings"
    assert any(warning["column"] == "mystery" for warning in _warnings(result))


def test_single_record_is_a_warning() -> None:
    result = parse_scenario_text("""timestamp,north,south,east,west
2026-12-05T10:00:00,60,10,20,5
""")
    assert result.status == "valid_with_warnings"
    assert any("Fewer than 2 records" in warning["message"] for warning in _warnings(result))


def test_unsorted_rows_are_sorted_with_a_warning() -> None:
    text = """timestamp,north,south,east,west
2026-12-05T10:00:05,65,12,15,3
2026-12-05T10:00:00,60,10,20,5
"""
    result = parse_scenario_text(text)
    assert result.status == "valid_with_warnings"
    assert [record.counts["north"] for record in result.records] == [60, 65]
    assert any("not in time order" in warning["message"] for warning in _warnings(result))


# ---------------------------------------------------------------------------
# CSV round trip
# ---------------------------------------------------------------------------


def test_records_to_csv_round_trip_keeps_counts_densities_and_occupancy() -> None:
    records = [
        {
            "timestamp": datetime(2026, 12, 5, 10, 0, 0),
            "counts": {"north": 60, "south": 10, "east": 20, "west": 5},
            "densities": {"north": "high", "south": "low", "east": "medium", "west": "low"},
            "occupancy": {"north": None, "south": None, "east": None, "west": None},
        },
        {
            "timestamp": datetime(2026, 12, 5, 10, 0, 5),
            "counts": {"north": 65, "south": 12, "east": 15, "west": 3},
            "densities": {},
            "occupancy": {"north": 0.31, "south": 0.05, "east": None, "west": None},
        },
    ]
    text = records_to_csv(records)
    header = text.splitlines()[0].split(",")
    assert header[:5] == ["timestamp", "north", "south", "east", "west"]
    assert header[5:9] == ["north_density", "south_density", "east_density", "west_density"]
    assert header[9:] == ["north_occupancy", "south_occupancy", "east_occupancy", "west_occupancy"]

    parsed = parse_scenario_bytes(text.encode("utf-8"))
    assert parsed.status == "valid", _errors(parsed)
    assert [record.timestamp for record in parsed.records] == [record["timestamp"] for record in records]
    assert [record.counts for record in parsed.records] == [record["counts"] for record in records]
    assert parsed.records[0].densities == records[0]["densities"]
    # an empty density dict is written as the derived level
    assert parsed.records[1].densities == {
        direction: level_from_count(records[1]["counts"][direction]) for direction in DIRECTIONS
    }
    assert parsed.records[1].occupancy["north"] == pytest.approx(0.31)
    assert parsed.records[1].occupancy["east"] is None


def test_records_to_csv_without_occupancy_has_no_occupancy_columns() -> None:
    text = records_to_csv(
        [
            {
                "timestamp": datetime(2026, 12, 5, 10, 0, 0),
                "counts": {"north": 1, "south": 2, "east": 3, "west": 4},
                "densities": {"north": "low", "south": "low", "east": "low", "west": "low"},
            }
        ]
    )
    assert text.splitlines()[0] == (
        "timestamp,north,south,east,west,north_density,south_density,east_density,west_density"
    )


def test_generated_scenario_survives_the_csv_round_trip() -> None:
    records = generate_scenario("balanced_medium", duration_seconds=60, interval_seconds=5, seed=3)
    text = records_to_csv(
        {
            "timestamp": record.timestamp,
            "counts": record.counts,
            "densities": record.densities,
            "occupancy": record.occupancy,
        }
        for record in records
    )
    parsed = parse_scenario_bytes(text.encode("utf-8"))
    assert parsed.status == "valid", _errors(parsed)
    assert [record.counts for record in parsed.records] == [record.counts for record in records]
    assert [record.timestamp for record in parsed.records] == [record.timestamp for record in records]


# ---------------------------------------------------------------------------
# generator presets
# ---------------------------------------------------------------------------


def test_list_presets_exposes_every_documented_preset() -> None:
    presets = list_presets()
    ids = [preset["id"] for preset in presets]
    assert ids == list(PRESETS)
    assert set(ids) == {
        "heavy_north",
        "heavy_south",
        "heavy_east",
        "heavy_west",
        "heavy_north_south",
        "heavy_east_west",
        "low_all",
        "balanced_medium",
        "rush_hour",
        "changing",
        "doc_example",
        "random_walk",
    }
    for preset in presets:
        assert preset["name"] and preset["description"]


@pytest.mark.parametrize("preset", [preset["id"] for preset in list_presets()])
def test_generator_preset_produces_valid_records(preset: str) -> None:
    records = generate_scenario(preset, duration_seconds=60, interval_seconds=5, seed=7)

    assert len(records) == 12  # 60 s at 5 s intervals
    timestamps = [record.timestamp for record in records]
    assert timestamps == sorted(timestamps)
    assert all((later - earlier).total_seconds() == 5 for earlier, later in zip(timestamps, timestamps[1:]))
    for record in records:
        for direction in DIRECTIONS:
            count = record.counts[direction]
            assert isinstance(count, int) and not isinstance(count, bool)
            assert count >= 0
            assert record.densities[direction] == level_from_count(count)

    again = generate_scenario(preset, duration_seconds=60, interval_seconds=5, seed=7)
    assert [record.counts for record in again] == [record.counts for record in records]
    other_seed = generate_scenario(preset, duration_seconds=60, interval_seconds=5, seed=8)
    assert [record.counts for record in other_seed] != [record.counts for record in records]


def test_generator_rejects_unknown_preset_and_bad_sizes() -> None:
    with pytest.raises(ValueError, match="Unknown preset"):
        generate_scenario("does_not_exist")
    with pytest.raises(ValueError, match="positive"):
        generate_scenario("rush_hour", duration_seconds=0)
    with pytest.raises(ValueError, match="positive"):
        generate_scenario("rush_hour", interval_seconds=0)


def test_doc_example_preset_starts_with_the_documented_records() -> None:
    records = generate_scenario("doc_example", duration_seconds=30, interval_seconds=5)
    assert [record.counts for record in records[:3]] == [
        {"north": 60, "south": 10, "east": 20, "west": 5},
        {"north": 65, "south": 12, "east": 15, "west": 3},
        {"north": 10, "south": 55, "east": 20, "west": 15},
    ]
    assert records[0].timestamp == datetime(2026, 12, 5, 10, 0, 0)
