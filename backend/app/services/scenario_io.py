"""Parse, validate and write traffic scenario files (spec §5).

Accepted input
--------------
* Wide layout: one row per timestamp with a count column per direction
  (`timestamp,north,south,east,west[,<dir>_density][,<dir>_occupancy]`).
* Long layout: one row per (timestamp, direction) pair
  (`timestamp,direction,count[,density][,occupancy]`), pivoted to wide.
* Delimiters: comma, semicolon, tab, pipe or whitespace (auto-detected).
* Timestamps: ISO datetimes, time of day (HH:MM[:SS]) or plain second offsets.

Every problem is reported with the physical line number of the file (`row`),
so users can fix their file quickly.
"""
from __future__ import annotations

import csv
import io
import math
import re
import statistics
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from typing import Any

from .levels import DIRECTIONS, level_from_count, summarize_record

MAX_ROWS = 20_000
MAX_MESSAGES = 200  # per list; the rest are summarised in one extra entry
OFFSET_BASE = datetime(2026, 1, 1)
DELIMITERS = (",", ";", "\t", "|")

_DIR_PREFIXES: dict[str, tuple[str, ...]] = {d: (d, d[0], f"{d[0]}b") for d in DIRECTIONS}
COUNT_ALIASES: dict[str, str] = {
    alias: d
    for d in DIRECTIONS
    for alias in (d, d[0], f"{d}_count", f"{d[0]}b", f"{d}bound", f"{d[0]}_count")
}
DIRECTION_VALUES: dict[str, str] = {
    alias: d for d in DIRECTIONS for alias in (d, d[0], f"{d[0]}b", f"{d}bound")
}
TIMESTAMP_ALIASES = {"timestamp", "time", "ts", "datetime", "date_time"}
# Two-file scenarios: one file per road, joined on the shared timestamps.
PAIR_ROADS: dict[str, tuple[str, str]] = {"horizontal": ("east", "west"), "vertical": ("north", "south")}
SINGLE_COUNT_ALIASES = {"count", "total", "vehicles", "vehicle_count", "traffic_count", "value", "amount"}
LONG_DIRECTION_ALIASES = {"direction", "dir", "approach"}
LONG_COUNT_ALIASES = {"count", "vehicles", "vehicle_count", "value"}
LONG_DENSITY_ALIASES = {"density", "level"}
LONG_OCCUPANCY_ALIASES = {"occupancy", "occ"}
IGNORED_SILENTLY = {"total", "total_vehicles", "traffic_density", "congestion_status", "offset_seconds"}
LEVEL_WORDS = {
    "low": "low", "l": "low",
    "medium": "medium", "med": "medium", "m": "medium", "moderate": "medium",
    "high": "high", "h": "high",
}
_TIME_OF_DAY = re.compile(r"(\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?")
_DATE_TOKEN = re.compile(r"\d{4}[-/]\d{1,2}[-/]\d{1,2}")


# ---------------------------------------------------------------------------
# Data classes
# ---------------------------------------------------------------------------


@dataclass
class ValidationReport:
    errors: list[dict[str, Any]] = field(default_factory=list)
    warnings: list[dict[str, Any]] = field(default_factory=list)
    info: list[str] = field(default_factory=list)
    _extra_errors: int = 0
    _extra_warnings: int = 0

    def error(self, message: str, row: int | None = None, column: str | None = None) -> None:
        if len(self.errors) < MAX_MESSAGES:
            self.errors.append({"row": row, "column": column, "message": message})
        else:
            self._extra_errors += 1

    def warning(self, message: str, row: int | None = None, column: str | None = None) -> None:
        if len(self.warnings) < MAX_MESSAGES:
            self.warnings.append({"row": row, "column": column, "message": message})
        else:
            self._extra_warnings += 1

    @property
    def error_count(self) -> int:
        return len(self.errors) + self._extra_errors

    @property
    def status(self) -> str:
        if self.errors:
            return "invalid"
        return "valid_with_warnings" if self.warnings else "valid"

    def extend(self, other: ValidationReport) -> None:
        """Copy the messages of another report into this one (one report per request)."""
        self.errors.extend(other.errors)
        self.warnings.extend(other.warnings)
        self.info.extend(other.info)
        self._extra_errors += other._extra_errors
        self._extra_warnings += other._extra_warnings

    def to_dict(self) -> dict[str, Any]:
        errors, warnings = list(self.errors), list(self.warnings)
        if self._extra_errors:
            errors.append({"row": None, "column": None, "message": f"... and {self._extra_errors} more errors"})
        if self._extra_warnings:
            warnings.append(
                {"row": None, "column": None, "message": f"... and {self._extra_warnings} more warnings"}
            )
        return {"errors": errors, "warnings": warnings, "info": list(self.info)}


@dataclass
class ScenarioRecord:
    timestamp: datetime
    counts: dict[str, int]
    densities: dict[str, str]
    occupancy: dict[str, float | None]
    row: int | None = None  # source line number (first line for long layout)


@dataclass
class ParseResult:
    records: list[ScenarioRecord]
    report: ValidationReport
    layout: str | None = None  # "wide" | "long" | "json"

    @property
    def status(self) -> str:
        return self.report.status


@dataclass
class RoadFileResult:
    """One file of a two-file scenario: only the directions of that road are kept."""

    road: str  # "horizontal" | "vertical"
    counts: dict[datetime, dict[str, int]]  # timestamp -> {direction: count}
    report: ValidationReport = field(default_factory=ValidationReport)
    layout: str | None = None  # "wide" | "positional" | "single-count"


@dataclass
class PairMergeResult:
    """Horizontal + vertical file joined on the timestamps they have in common."""

    records: list[ScenarioRecord]
    report: ValidationReport
    matched: int = 0  # timestamps present in both files
    missing: int = 0  # timestamps present in only one file (skipped by the inner join)


# ---------------------------------------------------------------------------
# Cell parsing shared by the file and JSON paths
# ---------------------------------------------------------------------------


class _CellParser:
    """Parses individual values and records problems in the shared report."""

    def __init__(self, report: ValidationReport, base_time: datetime | None, today: date | None) -> None:
        self.report = report
        self.base_time = base_time
        self.today = today or date.today()
        self.ts_kind: str | None = None  # kind of the first timestamp: datetime | time | offset
        self.ts_kind_row: int | None = None
        self.tz_warned = False

    def timestamp(self, raw: Any, row: int, column: str = "timestamp") -> datetime | None:
        if isinstance(raw, datetime):
            return self._check_kind("datetime", raw.replace(tzinfo=None), row, column)
        text = str(raw if raw is not None else "").strip().strip('"')
        if not text:
            self.report.error("Missing timestamp", row, column)
            return None
        try:
            seconds = float(text)
        except ValueError:
            seconds = None
        if seconds is not None:
            if not math.isfinite(seconds) or seconds < 0:
                self.report.error(f"Offset '{text}' must be a non-negative number of seconds", row, column)
                return None
            return self._check_kind("offset", (self.base_time or OFFSET_BASE) + timedelta(seconds=seconds),
                                    row, column)
        match = _TIME_OF_DAY.fullmatch(text)
        if match:
            hour, minute = int(match.group(1)), int(match.group(2))
            second = int(match.group(3) or 0)
            micro = int(round(float(match.group(4) or 0) * 1_000_000))
            if hour > 23 or minute > 59 or second > 59:
                self.report.error(f"'{text}' is not a valid time of day", row, column)
                return None
            day = self.base_time.date() if self.base_time else self.today
            return self._check_kind("time", datetime(day.year, day.month, day.day, hour, minute, second, micro),
                                    row, column)
        try:
            parsed = datetime.fromisoformat(text.replace("/", "-").replace("Z", "+00:00"))
        except ValueError:
            self.report.error(
                f"Unrecognised timestamp '{text}' (use ISO 2026-12-05T10:00:00, HH:MM:SS or seconds)", row, column
            )
            return None
        if parsed.tzinfo is not None:
            if not self.tz_warned:
                self.report.warning("Time-zone offsets are ignored; times are used as written", row, column)
                self.tz_warned = True
            parsed = parsed.replace(tzinfo=None)
        return self._check_kind("datetime", parsed, row, column)

    def _check_kind(self, kind: str, value: datetime, row: int, column: str) -> datetime | None:
        if self.ts_kind is None:
            self.ts_kind, self.ts_kind_row = kind, row
        elif kind != self.ts_kind:
            self.report.error(
                f"Timestamp format ({kind}) differs from row {self.ts_kind_row} ({self.ts_kind}); "
                "use one format for the whole file",
                row, column,
            )
            return None
        return value

    def count(self, raw: Any, row: int, column: str) -> int | None:
        text = str(raw if raw is not None else "").strip().strip('"')
        if not text:
            self.report.error("Missing vehicle count", row, column)
            return None
        try:
            value = float(text)
        except ValueError:
            self.report.error(f"Count '{text}' is not a number", row, column)
            return None
        if not math.isfinite(value):
            self.report.error(f"Count '{text}' is not a finite number", row, column)
            return None
        if value < 0:
            self.report.error(f"Count must be a non-negative integer (got {text})", row, column)
            return None
        if not value.is_integer():
            rounded = math.floor(value + 0.5)
            self.report.warning(f"Count {text} is not an integer; rounded to {rounded}", row, column)
            return rounded
        return int(value)

    def density(self, raw: Any, row: int, column: str) -> str | None:
        """Return the level, '' when the cell is empty (derive later) or None on error."""
        text = str(raw if raw is not None else "").strip().strip('"').lower()
        if not text:
            return ""
        level = LEVEL_WORDS.get(text)
        if level is None:
            self.report.error(f"Unknown density '{text}' (use low, medium or high)", row, column)
        return level

    def occupancy(self, raw: Any, row: int, column: str) -> tuple[bool, float | None]:
        """Return (ok, value); value None when empty. Percentages are normalised in finalize."""
        text = str(raw if raw is not None else "").strip().strip('"').rstrip("%")
        if not text:
            return True, None
        try:
            value = float(text)
        except ValueError:
            self.report.error(f"Occupancy '{text}' is not a number", row, column)
            return False, None
        if not math.isfinite(value) or value < 0 or value > 100:
            self.report.error(f"Occupancy must be within 0-1 or 0-100 (got {text})", row, column)
            return False, None
        return True, value


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def parse_scenario_bytes(
    data: bytes, base_time: datetime | None = None, today: date | None = None
) -> ParseResult:
    """Parse an uploaded CSV/TXT file."""
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = data.decode("latin-1")
    return parse_scenario_text(text, base_time=base_time, today=today)


def parse_scenario_text(
    text: str, base_time: datetime | None = None, today: date | None = None
) -> ParseResult:
    report = ValidationReport()
    lines = [
        (number, line)
        for number, line in enumerate(text.splitlines(), start=1)
        if line.strip() and not line.lstrip().startswith("#")
    ]
    if not lines:
        report.error("File is empty: a header row and at least one data row are required")
        return ParseResult([], report)

    header_row, header_line = lines[0]
    data_lines = lines[1:]
    if not data_lines:
        report.error("No data rows found below the header", header_row)
        return ParseResult([], report)
    if len(data_lines) > MAX_ROWS:
        report.error(f"Too many data rows: {len(data_lines)} (maximum {MAX_ROWS})")
        return ParseResult([], report)

    delimiter = _detect_delimiter(header_line)
    header = [_normalize_header(h) for h in _split(header_line, delimiter)]
    report.info.append(
        "Delimiter: " + {",": "comma", ";": "semicolon", "\t": "tab", "|": "pipe", None: "whitespace"}[delimiter]
    )
    columns = _classify_columns(header, header_row, report)
    if columns is None:
        return ParseResult([], report)

    cells = _CellParser(report, base_time, today)
    if columns["layout"] == "long":
        records = _parse_long(data_lines, delimiter, header, columns, cells)
    else:
        records = _parse_wide(data_lines, delimiter, header, columns, cells)
    if cells.ts_kind:
        report.info.append(f"Timestamps: {_KIND_TEXT[cells.ts_kind]}")
    return ParseResult(_finalize(records, report), report, columns["layout"])


def parse_api_records(items: Iterable[Mapping[str, Any]], base_time: datetime | None = None) -> ParseResult:
    """Validate JSON records `{timestamp, traffic_counts, traffic_density?, occupancy?}` (row = 1-based index)."""
    report = ValidationReport()
    cells = _CellParser(report, base_time, None)
    records: list[ScenarioRecord] = []
    items = list(items)
    if not items:
        report.error("No records supplied")
        return ParseResult([], report, "json")
    if len(items) > MAX_ROWS:
        report.error(f"Too many records: {len(items)} (maximum {MAX_ROWS})")
        return ParseResult([], report, "json")
    for row, item in enumerate(items, start=1):
        before = report.error_count
        ts = cells.timestamp(item.get("timestamp"), row)
        counts_in = _alias_keys(item.get("traffic_counts") or item.get("counts") or {}, row, report, "traffic_counts")
        dens_in = _alias_keys(item.get("traffic_density") or item.get("densities") or {}, row, report,
                              "traffic_density")
        occ_in = _alias_keys(item.get("occupancy") or {}, row, report, "occupancy")
        counts: dict[str, int] = {}
        densities: dict[str, str] = {}
        occupancy: dict[str, float | None] = {}
        missing = [d for d in DIRECTIONS if d not in counts_in]
        if missing:
            report.warning(f"No count for {', '.join(missing)}; using 0", row, "traffic_counts")
        for d in DIRECTIONS:
            value = cells.count(counts_in.get(d, 0), row, f"traffic_counts.{d}")
            counts[d] = value if value is not None else 0
            level = cells.density(dens_in.get(d), row, f"traffic_density.{d}")
            densities[d] = level or level_from_count(counts[d])
            _, occupancy[d] = cells.occupancy(occ_in.get(d), row, f"occupancy.{d}")
        if ts is not None and report.error_count == before:
            records.append(ScenarioRecord(ts, counts, densities, occupancy, row))
    return ParseResult(_finalize(records, report), report, "json")


def parse_road_file(
    data: bytes, *, road: str, base_time: datetime | None = None, today: date | None = None
) -> RoadFileResult:
    """Parse one file of a two-file scenario: horizontal = east/west, vertical = north/south.

    Deliberately tolerant, because these files are often hand-written in a spreadsheet:
    comma/semicolon/tab (or pipe/whitespace) delimiters, an optional header row, the
    direction columns of that road (`east` and/or `west`, `north` and/or `south`) or a
    single `count`/`total` column meaning "the count of this road". A single count is
    stored in the first direction of the road and the opposite direction stays 0 —
    splitting it would invent values. Columns of the other road are ignored, density
    and occupancy columns are ignored too (levels are derived from the merged counts).
    """
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = data.decode("latin-1")
    first, second = PAIR_ROADS[road]
    report = ValidationReport()
    rows = [
        (number, line)
        for number, line in enumerate(text.splitlines(), start=1)
        if line.strip() and not line.lstrip().startswith("#")
    ]
    if not rows:
        report.error(f"The {road} file is empty: a timestamp column and at least one data row are required")
        return RoadFileResult(road, {}, report)

    header_no, header_line = rows[0]
    delimiter = _detect_delimiter(header_line)
    cells_in_header = _split(header_line, delimiter)
    header = [_normalize_header(cell) for cell in cells_in_header]
    if not any(name in TIMESTAMP_ALIASES for name in header) and _is_timestamp_cell(cells_in_header[0]):
        # No header row: the columns are positional.
        if len(header) == 2:
            header = ["timestamp", "count"]
        elif len(header) == 3:
            header = ["timestamp", first, second]
        else:
            report.error(
                f"No header row and {len(header)} columns in the {road} file; expected "
                f"'timestamp,count' or 'timestamp,{first},{second}'"
            )
            return RoadFileResult(road, {}, report)
        data_rows = rows
    else:
        data_rows = rows[1:]

    cols: dict[str, int] = {}
    single: int | None = None
    ts_index: int | None = None
    for index, name in enumerate(header):
        if name in TIMESTAMP_ALIASES:
            if ts_index is not None:
                report.error(f"Column '{name}' duplicates column '{header[ts_index]}'", header_no, name)
            else:
                ts_index = index
        elif name in COUNT_ALIASES and COUNT_ALIASES[name] in (first, second):
            direction = COUNT_ALIASES[name]
            if direction in cols:
                report.error(f"Column '{name}' duplicates column '{header[cols[direction]]}'", header_no, name)
            else:
                cols[direction] = index
        elif name in SINGLE_COUNT_ALIASES:
            if single is not None:
                report.error(f"Column '{name}' duplicates column '{header[single]}'", header_no, name)
            else:
                single = index
        elif name in COUNT_ALIASES:
            report.warning(
                f"Column '{name}' is not part of the {road} road; ignored", header_no, name
            )
        elif name in LONG_DIRECTION_ALIASES:
            report.error(
                f"Column '{name}' needs a long layout, which the two-file upload does not support", header_no, name
            )
        elif _suffix_direction(name, ("density", "level")) is not None:
            report.info.append(f"Column '{name}' ignored: density levels are derived from the merged counts")
        elif _suffix_direction(name, ("occupancy", "occ")) is not None:
            report.info.append(f"Column '{name}' ignored: occupancy is unknown in a two-file scenario")
        elif _suffix_direction(name, ("wait", "waiting", "wait_time")) is not None:
            report.warning(f"Column '{name}' ignored: waiting time is computed by the controller", header_no, name)
        elif name in IGNORED_SILENTLY:
            report.info.append(f"Column '{name}' ignored (recomputed from the counts)")
        else:
            report.warning(f"Unknown column '{name}' ignored", header_no, name)

    if report.errors:
        return RoadFileResult(road, {}, report)
    if ts_index is None:
        report.error(
            f"Missing timestamp column in the {road} file (accepted names: timestamp, time, ts, datetime)", header_no
        )
        return RoadFileResult(road, {}, report)
    if not cols and single is None:
        report.error(
            f"No {first} or {second} column in the {road} file "
            f"(or a single count/total column holding the {road} count)",
            header_no,
        )
        return RoadFileResult(road, {}, report)
    if cols and single is not None:
        report.warning(
            f"Column '{header[single]}' ignored: the {first}/{second} columns take precedence",
            header_no, header[single],
        )
        single = None
    if single is not None:
        report.warning(
            f"Single count column '{header[single]}': values are stored as {first}, {second} stays 0",
            header_no, header[single],
        )
    if cols:
        for direction in (first, second):
            if direction not in cols:
                report.warning(f"No {direction} column in the {road} file; {direction} is 0 in every merged record",
                               header_no)
    layout = "wide" if cols else "single-count"

    cells = _CellParser(report, base_time, today)
    counts: dict[datetime, dict[str, int]] = {}
    first_row: dict[datetime, int] = {}
    ordered = True
    previous: datetime | None = None
    for line_no, line in data_rows:
        fields = _row_fields(line_no, line, delimiter, header, ts_index, report)
        if fields is None:
            continue
        before = report.error_count
        ts = cells.timestamp(fields[ts_index], line_no, header[ts_index])
        values: dict[str, int] = {}
        for direction, index in cols.items():
            value = cells.count(fields[index], line_no, header[index])
            if value is not None:
                values[direction] = value
        if single is not None:
            value = cells.count(fields[single], line_no, header[single])
            if value is not None:
                values[first] = value
        if ts is None or report.error_count != before:
            continue
        if ts in counts:
            report.error(
                f"Duplicate timestamp {ts.isoformat()} in the {road} file (first on row {first_row[ts]})",
                line_no, "timestamp",
            )
            continue
        if previous is not None and ts < previous:
            ordered = False
        previous = ts
        counts[ts] = values
        first_row[ts] = line_no
    if cells.ts_kind:
        report.info.append(f"{road.capitalize()} timestamps: {_KIND_TEXT[cells.ts_kind]}")
    if not ordered:
        report.warning(f"Rows in the {road} file are not in time order; merged records are sorted by timestamp")
    if not counts and not report.errors:
        report.error(f"No data rows found in the {road} file")
    return RoadFileResult(road, dict(sorted(counts.items())), report, layout)


def merge_road_files(horizontal: RoadFileResult, vertical: RoadFileResult) -> PairMergeResult:
    """Inner-join the two files on the exact timestamp; no value is ever invented.

    Only timestamps present in both files become records; every other timestamp is
    counted in `missing` and reported as a warning. Densities are derived from the
    merged counts with `level_from_count` (§6); occupancy stays unknown.
    """
    report = ValidationReport()
    report.extend(horizontal.report)
    report.extend(vertical.report)
    shared = sorted(set(horizontal.counts) & set(vertical.counts))
    missing = len(set(horizontal.counts) ^ set(vertical.counts))
    if not shared:
        report.error("No timestamp appears in both files")
        return PairMergeResult([], report, 0, missing)
    if len(shared) > MAX_ROWS:
        report.error(f"Too many merged records: {len(shared)} (maximum {MAX_ROWS})")
        return PairMergeResult([], report, 0, missing)

    records: list[ScenarioRecord] = []
    for index, ts in enumerate(shared, start=1):
        values = {**horizontal.counts[ts], **vertical.counts[ts]}
        counts = {d: values.get(d, 0) for d in DIRECTIONS}
        records.append(
            ScenarioRecord(
                timestamp=ts,
                counts=counts,
                densities={d: level_from_count(counts[d]) for d in DIRECTIONS},
                occupancy=dict.fromkeys(DIRECTIONS),
                row=index,
            )
        )
    if missing:
        report.warning(
            f"{missing} timestamp(s) appear in only one file and were skipped (inner join on the timestamp)"
        )
    return PairMergeResult(_finalize(records, report), report, len(shared), missing)


def records_to_csv(records: Iterable[Mapping[str, Any]]) -> str:
    """Write records (timestamp, counts, densities[, occupancy]) in the wide format of spec §5."""
    rows = list(records)
    with_occupancy = any(
        (r.get("occupancy") or {}).get(d) is not None for r in rows for d in DIRECTIONS
    )
    header = ["timestamp", *DIRECTIONS, *(f"{d}_density" for d in DIRECTIONS)]
    if with_occupancy:
        header += [f"{d}_occupancy" for d in DIRECTIONS]
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(header)
    for r in rows:
        ts = r["timestamp"]
        ts_text = ts if isinstance(ts, str) else (
            ts.isoformat(timespec="seconds") if ts.microsecond == 0 else ts.isoformat(timespec="milliseconds")
        )
        counts, densities = r["counts"], r.get("densities") or {}
        line = [ts_text, *(int(counts[d]) for d in DIRECTIONS)]
        line += [densities.get(d) or level_from_count(counts[d]) for d in DIRECTIONS]
        if with_occupancy:
            occ = r.get("occupancy") or {}
            line += ["" if occ.get(d) is None else f"{occ[d]:.4f}" for d in DIRECTIONS]
        writer.writerow(line)
    return out.getvalue()


def scenario_record_dict(rec: ScenarioRecord, t0: datetime | None = None) -> dict[str, Any]:
    """Preview shape (close to the measurement object of spec §9)."""
    summary = summarize_record(rec.counts, rec.densities, rec.occupancy)
    return {
        "row": rec.row,
        "timestamp": rec.timestamp.isoformat(),
        "offset_seconds": (rec.timestamp - t0).total_seconds() if t0 else 0.0,
        "counts": dict(rec.counts),
        "densities": dict(rec.densities),
        "occupancy": dict(rec.occupancy),
        "total_vehicles": summary["total_vehicles"],
        "traffic_density": summary["traffic_density"],
        "overall_occupancy": summary["occupancy"],
        "congestion_status": summary["congestion_status"],
    }


# ---------------------------------------------------------------------------
# Internals
# ---------------------------------------------------------------------------

_KIND_TEXT = {
    "datetime": "ISO date-times",
    "time": "times of day (date = base time or today)",
    "offset": "second offsets from the base time",
}


def _detect_delimiter(header_line: str) -> str | None:
    counts = {d: header_line.count(d) for d in DELIMITERS}
    best = max(DELIMITERS, key=lambda d: counts[d])
    return best if counts[best] > 0 else None  # None = whitespace


def _split(line: str, delimiter: str | None) -> list[str]:
    if delimiter is None:
        return line.split()
    return [cell.strip() for cell in next(csv.reader([line], delimiter=delimiter))]


def _normalize_header(name: str) -> str:
    return re.sub(r"[\s\-]+", "_", name.strip().strip('"\'').lower())


def _is_timestamp_cell(value: str) -> bool:
    """True when a cell already holds a timestamp: used to detect a missing header row."""
    text = value.strip().strip('"')
    if not text:
        return False
    if _TIME_OF_DAY.fullmatch(text):
        return True
    try:
        float(text)  # plain second offset
        return True
    except ValueError:
        pass
    try:
        datetime.fromisoformat(text.replace("/", "-").replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


def _suffix_direction(name: str, suffixes: tuple[str, ...]) -> str | None:
    for d, prefixes in _DIR_PREFIXES.items():
        if any(name == f"{p}_{s}" for p in prefixes for s in suffixes):
            return d
    return None


def _classify_columns(header: list[str], row: int, report: ValidationReport) -> dict[str, Any] | None:
    cols: dict[str, Any] = {"timestamp": None, "count": {}, "density": {}, "occupancy": {},
                            "direction": None, "long_count": None, "long_density": None, "long_occupancy": None}
    seen: dict[str, str] = {}

    def claim(key: str, index: int, name: str) -> bool:
        if key in seen:
            report.error(f"Column '{name}' duplicates column '{seen[key]}'", row, name)
            return False
        seen[key] = name
        return True

    for index, name in enumerate(header):
        if name in TIMESTAMP_ALIASES:
            if claim("timestamp", index, name):
                cols["timestamp"] = index
        elif name in COUNT_ALIASES:
            d = COUNT_ALIASES[name]
            if claim(f"count:{d}", index, name):
                cols["count"][d] = index
        elif (d := _suffix_direction(name, ("density", "level"))) is not None:
            if claim(f"density:{d}", index, name):
                cols["density"][d] = index
        elif (d := _suffix_direction(name, ("occupancy", "occ"))) is not None:
            if claim(f"occupancy:{d}", index, name):
                cols["occupancy"][d] = index
        elif _suffix_direction(name, ("wait", "waiting", "wait_time")) is not None:
            report.warning(f"Column '{name}' ignored: waiting time is computed by the controller", row, name)
        elif name in LONG_DIRECTION_ALIASES:
            if claim("direction", index, name):
                cols["direction"] = index
        elif name in LONG_COUNT_ALIASES:
            if claim("long_count", index, name):
                cols["long_count"] = index
        elif name in LONG_DENSITY_ALIASES:
            if claim("long_density", index, name):
                cols["long_density"] = index
        elif name in LONG_OCCUPANCY_ALIASES:
            if claim("long_occupancy", index, name):
                cols["long_occupancy"] = index
        elif name in IGNORED_SILENTLY:
            report.info.append(f"Column '{name}' ignored (recomputed from the counts)")
        else:
            report.warning(f"Unknown column '{name}' ignored", row, name)

    if report.errors:
        return None
    if cols["timestamp"] is None:
        report.error("Missing timestamp column (accepted names: timestamp, time, ts, datetime)", row)
        return None
    if cols["direction"] is not None and cols["long_count"] is not None:
        cols["layout"] = "long"
        report.info.append("Layout: long (timestamp, direction, count) pivoted to one row per timestamp")
    elif cols["count"]:
        cols["layout"] = "wide"
        missing = [d for d in DIRECTIONS if d not in cols["count"]]
        if missing:
            report.warning(f"No count column for {', '.join(missing)}; counts set to 0", row)
        report.info.append("Layout: wide (one row per timestamp)")
    else:
        report.error(
            "No direction count columns found (expected north,south,east,west or N,S,E,W, "
            "or a long layout with direction and count columns)",
            row,
        )
        return None
    if cols["layout"] == "wide" and not cols["density"]:
        report.info.append("Density columns absent: levels derived from counts (low <15, medium 15-39, high >=40)")
    return cols


def _row_fields(line_no: int, line: str, delimiter: str | None, header: list[str], ts_index: int,
                report: ValidationReport) -> list[str] | None:
    fields = _split(line, delimiter)
    # Whitespace files may write "2026-12-05 10:00:00" unquoted: merge date and time tokens.
    if (delimiter is None and len(fields) == len(header) + 1 and ts_index + 1 < len(fields)
            and _DATE_TOKEN.fullmatch(fields[ts_index]) and _TIME_OF_DAY.fullmatch(fields[ts_index + 1])):
        fields[ts_index:ts_index + 2] = [f"{fields[ts_index]} {fields[ts_index + 1]}"]
    if len(fields) != len(header):
        report.error(f"Expected {len(header)} values, found {len(fields)}", line_no)
        return None
    return fields


def _parse_wide(data_lines: list[tuple[int, str]], delimiter: str | None, header: list[str],
                cols: dict[str, Any], cells: _CellParser) -> list[ScenarioRecord]:
    report = cells.report
    records: list[ScenarioRecord] = []
    for line_no, line in data_lines:
        fields = _row_fields(line_no, line, delimiter, header, cols["timestamp"], report)
        if fields is None:
            continue
        before = report.error_count
        ts = cells.timestamp(fields[cols["timestamp"]], line_no, header[cols["timestamp"]])
        counts: dict[str, int] = {}
        densities: dict[str, str] = {}
        occupancy: dict[str, float | None] = {}
        for d in DIRECTIONS:
            if d in cols["count"]:
                i = cols["count"][d]
                counts[d] = cells.count(fields[i], line_no, header[i]) or 0
            else:
                counts[d] = 0
            level = ""
            if d in cols["density"]:
                i = cols["density"][d]
                level = cells.density(fields[i], line_no, header[i]) or ""
            densities[d] = level or level_from_count(counts[d])
            occupancy[d] = None
            if d in cols["occupancy"]:
                i = cols["occupancy"][d]
                occupancy[d] = cells.occupancy(fields[i], line_no, header[i])[1]
        if ts is not None and report.error_count == before:
            records.append(ScenarioRecord(ts, counts, densities, occupancy, line_no))
    return records


def _parse_long(data_lines: list[tuple[int, str]], delimiter: str | None, header: list[str],
                cols: dict[str, Any], cells: _CellParser) -> list[ScenarioRecord]:
    report = cells.report
    grouped: dict[datetime, dict[str, Any]] = {}
    for line_no, line in data_lines:
        fields = _row_fields(line_no, line, delimiter, header, cols["timestamp"], report)
        if fields is None:
            continue
        before = report.error_count
        ts = cells.timestamp(fields[cols["timestamp"]], line_no, header[cols["timestamp"]])
        raw_dir = fields[cols["direction"]].strip().strip('"').lower()
        direction = DIRECTION_VALUES.get(raw_dir)
        if direction is None:
            report.error(f"Unknown direction '{raw_dir}' (use north, south, east or west)", line_no,
                         header[cols["direction"]])
        count = cells.count(fields[cols["long_count"]], line_no, header[cols["long_count"]])
        level = ""
        if cols["long_density"] is not None:
            level = cells.density(fields[cols["long_density"]], line_no, header[cols["long_density"]]) or ""
        occupancy = None
        if cols["long_occupancy"] is not None:
            occupancy = cells.occupancy(fields[cols["long_occupancy"]], line_no, header[cols["long_occupancy"]])[1]
        if ts is None or direction is None or count is None or report.error_count != before:
            continue
        group = grouped.setdefault(ts, {"row": line_no, "rows": {}, "counts": {}, "densities": {}, "occupancy": {}})
        if direction in group["counts"]:
            report.error(
                f"Duplicate {direction} value for {ts.isoformat()} (first on row {group['rows'][direction]})",
                line_no, header[cols["direction"]],
            )
            continue
        group["rows"][direction] = line_no
        group["counts"][direction] = count
        group["densities"][direction] = level
        group["occupancy"][direction] = occupancy

    records = []
    for ts, group in grouped.items():
        missing = [d for d in DIRECTIONS if d not in group["counts"]]
        if missing:
            report.warning(f"No {', '.join(missing)} value at {ts.isoformat()}; using 0", group["row"])
        counts = {d: group["counts"].get(d, 0) for d in DIRECTIONS}
        densities = {d: group["densities"].get(d) or level_from_count(counts[d]) for d in DIRECTIONS}
        occupancy = {d: group["occupancy"].get(d) for d in DIRECTIONS}
        records.append(ScenarioRecord(ts, counts, densities, occupancy, group["row"]))
    return records


def _alias_keys(mapping: Any, row: int, report: ValidationReport, column: str) -> dict[str, Any]:
    if not isinstance(mapping, Mapping):
        report.error(f"'{column}' must be an object keyed by direction", row, column)
        return {}
    out: dict[str, Any] = {}
    for key, value in mapping.items():
        d = COUNT_ALIASES.get(_normalize_header(str(key)))
        if d is None:
            report.warning(f"Unknown direction key '{key}' ignored", row, column)
        else:
            out[d] = value
    return out


def _finalize(records: list[ScenarioRecord], report: ValidationReport) -> list[ScenarioRecord]:
    """Record-level checks: occupancy scale, duplicates, ordering, gaps, minimum length."""
    occ_values = [v for r in records for v in r.occupancy.values() if v is not None]
    if occ_values and max(occ_values) > 1:
        report.warning("Occupancy values look like percentages (0-100); divided by 100")
        for r in records:
            r.occupancy = {d: (None if v is None else round(v / 100, 4)) for d, v in r.occupancy.items()}

    first_row: dict[datetime, int | None] = {}
    for r in records:
        if r.timestamp in first_row:
            report.error(f"Duplicate timestamp {r.timestamp.isoformat()} (first on row {first_row[r.timestamp]})",
                         r.row, "timestamp")
        else:
            first_row[r.timestamp] = r.row

    if any(b.timestamp < a.timestamp for a, b in zip(records, records[1:])):
        report.warning("Rows are not in time order; they were sorted by timestamp")
        records = sorted(records, key=lambda r: r.timestamp)

    gaps = [(b.timestamp - a.timestamp).total_seconds() for a, b in zip(records, records[1:])]
    positive = [g for g in gaps if g > 0]
    if positive:
        median = statistics.median(positive)
        for gap, rec in zip(gaps, records[1:]):
            if gap > 3 * median:
                report.warning(f"Gap of {gap:g} s before this record (median interval {median:g} s)", rec.row,
                               "timestamp")
    if len(records) < 2 and not report.errors:
        report.warning("Fewer than 2 records: the signal simulation will be very short")
    return records
