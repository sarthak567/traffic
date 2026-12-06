"""HTTP API contract tests against the isolated application (spec §8, §9).

Every test talks to the app through `fastapi.testclient.TestClient`
(`backend/tests/conftest.py` redirects DATABASE_URL/STORAGE_DIR to a temp tree
before the app is imported), so `data/traffic.db` and `storage/` are untouched.
"""
from __future__ import annotations

from typing import Any

import pytest

from backend.app.services.levels import DIRECTIONS, level_from_count
from backend.app.services.scenario_generator import list_presets
from backend.app.services.scenario_io import parse_scenario_bytes
from backend.app.services.signal_controller import DEFAULT_CONFIG

GENERATE_BODY: dict[str, Any] = {
    "preset": "rush_hour",
    "duration_seconds": 120,
    "interval_seconds": 5,
    "seed": 42,
}
GENERATED_RECORDS = 24  # 120 s at 5 s intervals
SIGNAL_RESPONSE_KEYS = {
    "run",
    "decisions",
    "history",
    "timeline",
    "metrics",
    "baseline_metrics",
    "improvement",
    "records",
}

VALID_CSV = """timestamp,north,south,east,west,north_density,south_density,east_density,west_density
2026-12-05T10:00:00,60,10,20,5,high,low,medium,low
2026-12-05T10:00:05,65,12,15,3,high,low,medium,low
2026-12-05T10:00:10,70,8,18,4,high,low,medium,low
"""

API_RECORDS = [
    {
        "timestamp": "2026-12-05T10:00:00",
        "traffic_counts": {"north": 40, "south": 5, "east": 20, "west": 0},
    },
    {
        "timestamp": "2026-12-05T10:00:05",
        "traffic_counts": {"north": 38, "south": 8, "east": 18, "west": 2},
        "traffic_density": {"north": "high", "south": "low", "east": "medium", "west": "low"},
    },
]


# ---------------------------------------------------------------------------
# fixtures / helpers
# ---------------------------------------------------------------------------


@pytest.fixture()
def scenario(client) -> dict[str, Any]:
    """A generated 2-minute rush-hour scenario (24 records), created through the API."""
    response = client.post(
        "/api/scenarios/generate", json={**GENERATE_BODY, "scenario_name": "API test rush hour"}
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["scenario"]["record_count"] == GENERATED_RECORDS
    return body["scenario"]


def _signal_run(client, scenario_id: str, **overrides: Any):
    payload = {
        "source_type": "scenario",
        "source_id": scenario_id,
        "compare_baseline": True,
        "save": True,
        **overrides,
    }
    return client.post("/api/signal-control", json=payload)


def _upload(client, name: str, text: str, **form: str):
    return client.post(
        "/api/scenarios/upload",
        files={"file": (name, text.encode("utf-8"), "text/csv")},
        data=form,
    )


# ---------------------------------------------------------------------------
# read-only endpoints
# ---------------------------------------------------------------------------


def test_health_reports_the_isolated_configuration(client, tmp_settings) -> None:
    # /api/health loads the detector through ultralytics (~3 s once per process:
    # `routers/system.py` caches the model info by weights path + mtime), which is
    # well inside the suite's time budget, so it is tested here for real.
    response = client.get("/api/health")

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    model = body["model"]
    assert {"path", "name", "classes", "fine_tuned", "device"} <= set(model)
    assert model["device"] == "cpu"
    assert model["name"].endswith(".pt")
    assert isinstance(model["classes"], list) and isinstance(model["fine_tuned"], bool)
    # The temp database/storage of conftest, never the project data folder.
    assert body["db"] == {"url_kind": "sqlite"}
    assert body["storage"] == "local"
    assert str(tmp_settings.database_url).startswith("sqlite:///")


def test_model_card_endpoint(client) -> None:
    response = client.get("/api/model")

    assert response.status_code == 200
    body = response.json()
    assert "plots" in body and isinstance(body["plots"], list)
    assert "trained" in body
    for plot in body["plots"]:
        assert plot["url"].startswith("/static/model/")


def test_dashboard_shape(client) -> None:
    response = client.get("/api/dashboard")

    assert response.status_code == 200
    body = response.json()
    assert set(body) >= {
        "counts",
        "vehicles_total",
        "class_totals",
        "recent_sessions",
        "recent_runs",
        "recent_alerts",
    }
    assert set(body["counts"]) == {
        "sessions",
        "completed_sessions",
        "measurements",
        "scenarios",
        "signal_runs",
        "alerts",
    }
    for value in body["counts"].values():
        assert isinstance(value, int) and value >= 0
    assert set(body["class_totals"]) == {"car", "motorcycle", "bus", "truck"}
    assert isinstance(body["vehicles_total"], int) and body["vehicles_total"] >= 0
    assert len(body["recent_sessions"]) <= 5
    assert len(body["recent_runs"]) <= 5
    assert len(body["recent_alerts"]) <= 10


def test_signal_control_defaults(client) -> None:
    response = client.get("/api/signal-control/defaults")

    assert response.status_code == 200
    body = response.json()
    assert body["config"] == DEFAULT_CONFIG
    assert {parameter["name"] for parameter in body["parameters"]} == set(DEFAULT_CONFIG)
    assert set(body["descriptions"]) == set(DEFAULT_CONFIG)


def test_scenario_presets_endpoint(client) -> None:
    response = client.get("/api/scenarios/presets")

    assert response.status_code == 200
    body = response.json()
    assert [preset["id"] for preset in body] == [preset["id"] for preset in list_presets()]


# ---------------------------------------------------------------------------
# scenarios: generate / list / detail / measurements / download
# ---------------------------------------------------------------------------


def test_generated_scenario_is_listed_and_readable(client, scenario) -> None:
    scenario_id = scenario["scenario_id"]
    assert scenario_id.startswith("scn_")
    assert scenario["status"] == "valid"
    assert scenario["source_type"] == "generated"
    assert scenario["record_count"] == GENERATED_RECORDS
    assert scenario["file_url"].startswith("/media/scenarios/")
    assert scenario["validation"]["errors"] == []
    assert scenario["start_ts"] == "2026-12-05T10:00:00"

    listing = client.get("/api/scenarios")
    assert listing.status_code == 200
    assert scenario_id in [item["scenario_id"] for item in listing.json()]

    detail = client.get(f"/api/scenarios/{scenario_id}")
    assert detail.status_code == 200
    assert detail.json() == scenario


def test_generated_scenario_measurements(client, scenario) -> None:
    response = client.get(f"/api/scenarios/{scenario['scenario_id']}/measurements")

    assert response.status_code == 200
    measurements = response.json()
    assert len(measurements) == GENERATED_RECORDS
    first = measurements[0]
    assert set(first) >= {
        "measurement_id",
        "scenario_id",
        "source_type",
        "timestamp",
        "offset_seconds",
        "counts",
        "densities",
        "occupancy",
        "total_vehicles",
        "traffic_density",
        "congestion_status",
    }
    assert first["scenario_id"] == scenario["scenario_id"]
    assert first["session_id"] is None
    assert first["offset_seconds"] == 0.0
    assert first["timestamp"] == "2026-12-05T10:00:00"
    assert set(first["counts"]) == set(DIRECTIONS)
    assert first["total_vehicles"] == sum(first["counts"].values())
    for direction in DIRECTIONS:
        count = first["counts"][direction]
        assert isinstance(count, int) and count >= 0
        assert first["densities"][direction] == level_from_count(count)
    assert first["traffic_density"] == max(
        (first["densities"][direction] for direction in DIRECTIONS),
        key=["low", "medium", "high"].index,
    )
    # timestamps are increasing and every interval is preserved
    offsets = [measurement["offset_seconds"] for measurement in measurements]
    assert offsets == [5.0 * index for index in range(GENERATED_RECORDS)]


def test_generated_scenario_download_is_the_scenario_csv(client, scenario) -> None:
    response = client.get(f"/api/scenarios/{scenario['scenario_id']}/download")

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/csv")
    assert "attachment" in response.headers["content-disposition"]
    header = response.text.splitlines()[0]
    assert header == (
        "timestamp,north,south,east,west,north_density,south_density,east_density,west_density"
    )
    parsed = parse_scenario_bytes(response.content)
    assert parsed.status == "valid"
    assert len(parsed.records) == GENERATED_RECORDS
    measurements = client.get(f"/api/scenarios/{scenario['scenario_id']}/measurements").json()
    assert [record.counts for record in parsed.records] == [row["counts"] for row in measurements]


# ---------------------------------------------------------------------------
# scenarios: upload
# ---------------------------------------------------------------------------


def test_upload_valid_scenario(client) -> None:
    response = _upload(client, "evening.csv", VALID_CSV, scenario_name="Evening peak")

    assert response.status_code == 200
    body = response.json()
    assert body["validation"]["errors"] == []
    assert body["scenario"]["status"] in {"valid", "valid_with_warnings"}
    assert body["scenario"]["source_type"] == "manual"
    assert body["scenario"]["record_count"] == 3
    assert body["scenario"]["scenario_name"] == "Evening peak"
    assert len(body["preview"]) == 3
    assert body["preview"][0]["counts"] == {"north": 60, "south": 10, "east": 20, "west": 5}
    assert body["preview"][0]["total_vehicles"] == 95

    scenario_id = body["scenario"]["scenario_id"]
    measurements = client.get(f"/api/scenarios/{scenario_id}/measurements").json()
    assert [row["counts"] for row in measurements] == [
        {"north": 60, "south": 10, "east": 20, "west": 5},
        {"north": 65, "south": 12, "east": 15, "west": 3},
        {"north": 70, "south": 8, "east": 18, "west": 4},
    ]
    assert [row["densities"]["north"] for row in measurements] == ["high", "high", "high"]


def test_upload_invalid_scenario_is_saved_without_measurements(client) -> None:
    broken = VALID_CSV.replace("2026-12-05T10:00:05,65,12,15,3", "2026-12-05T10:00:05,-65,12,15,3")
    response = _upload(client, "broken.csv", broken, scenario_name="Broken")

    assert response.status_code == 200, "invalid content is reported in the body, not as HTTP error"
    body = response.json()
    assert body["scenario"]["status"] == "invalid"
    assert body["scenario"]["record_count"] == 0
    assert body["validation"]["errors"], body["validation"]
    assert any("-65" in error["message"] for error in body["validation"]["errors"])
    scenario_id = body["scenario"]["scenario_id"]

    assert client.get(f"/api/scenarios/{scenario_id}/measurements").json() == []
    detail = client.get(f"/api/scenarios/{scenario_id}")
    assert detail.status_code == 200 and detail.json()["status"] == "invalid"
    # an invalid scenario has no records, so it cannot drive the controller
    assert _signal_run(client, scenario_id, save=False).status_code == 422


def test_upload_rejects_unsupported_extension(client) -> None:
    response = client.post(
        "/api/scenarios/upload",
        files={"file": ("scenario.pdf", b"%PDF-1.4 not a scenario", "application/pdf")},
    )
    assert response.status_code == 422
    assert "Unsupported file type" in response.json()["detail"]


def test_upload_uses_the_base_time_for_offset_timestamps(client) -> None:
    offsets = """timestamp,north,south,east,west
0,60,10,20,5
5,65,12,15,3
"""
    response = _upload(client, "offsets.csv", offsets, base_time="2026-12-05T09:00:00")

    assert response.status_code == 200, response.text
    scenario_id = response.json()["scenario"]["scenario_id"]
    measurements = client.get(f"/api/scenarios/{scenario_id}/measurements").json()
    assert [row["timestamp"] for row in measurements] == ["2026-12-05T09:00:00", "2026-12-05T09:00:05"]
    assert [row["offset_seconds"] for row in measurements] == [0.0, 5.0]

    bad = _upload(client, "offsets.csv", offsets, base_time="not a date")
    assert bad.status_code == 422
    assert "base_time" in bad.json()["detail"]


def test_generate_rejects_unknown_preset_and_out_of_range_size(client) -> None:
    unknown = client.post("/api/scenarios/generate", json={"preset": "no_such_preset"})
    assert unknown.status_code == 422
    assert "Unknown preset" in unknown.json()["detail"]

    too_short = client.post(
        "/api/scenarios/generate", json={"preset": "rush_hour", "duration_seconds": 5}
    )
    assert too_short.status_code == 422


# ---------------------------------------------------------------------------
# traffic records (document JSON shape)
# ---------------------------------------------------------------------------


def test_post_and_get_traffic_records(client) -> None:
    created = client.post(
        "/api/traffic-records",
        json={"scenario_name": "Document records", "records": API_RECORDS},
    )

    assert created.status_code == 200, created.text
    scenario = created.json()
    assert scenario["source_type"] == "api"
    assert scenario["status"] == "valid"
    assert scenario["record_count"] == 2
    scenario_id = scenario["scenario_id"]

    response = client.get("/api/traffic-records", params={"source_type": "scenario", "source_id": scenario_id})
    assert response.status_code == 200
    records = response.json()
    assert len(records) == 2
    assert records[0] == {
        "session_id": scenario_id,
        "timestamp": "2026-12-05T10:00:00",
        "source_type": "api",
        "traffic_counts": {"north": 40, "south": 5, "east": 20, "west": 0},
        "traffic_density": {"north": "high", "south": "low", "east": "medium", "west": "low"},
        "total_vehicles": 65,
    }
    # the explicit density of the second record is kept
    assert records[1]["traffic_density"] == {"north": "high", "south": "low", "east": "medium", "west": "low"}
    assert records[1]["total_vehicles"] == 66


def test_post_traffic_records_rejects_invalid_counts(client) -> None:
    bad = [{**API_RECORDS[0], "traffic_counts": {"north": -1, "south": 0, "east": 0, "west": 0}}]
    response = client.post("/api/traffic-records", json={"scenario_name": "Bad", "records": bad})

    assert response.status_code == 422
    assert "Invalid records" in response.json()["detail"]


def test_get_traffic_records_requires_a_known_source(client, scenario) -> None:
    assert client.get("/api/traffic-records", params={"source_type": "scenario"}).status_code == 422
    unknown = client.get(
        "/api/traffic-records", params={"source_type": "scenario", "source_id": "scn_nope"}
    )
    assert unknown.status_code == 404
    # without a source the endpoint returns the latest records across all sources
    latest = client.get("/api/traffic-records", params={"limit": 5})
    assert latest.status_code == 200 and len(latest.json()) <= 5


# ---------------------------------------------------------------------------
# signal control
# ---------------------------------------------------------------------------


def test_signal_control_saves_a_run_and_matches_its_detail(client, scenario) -> None:
    response = _signal_run(client, scenario["scenario_id"])

    assert response.status_code == 200, response.text
    body = response.json()
    assert SIGNAL_RESPONSE_KEYS <= set(body)
    assert len(body["records"]) == GENERATED_RECORDS
    assert len(body["decisions"]) == body["metrics"]["num_decisions"]
    assert len(body["decisions"]) == body["run"]["num_decisions"]
    assert body["run"]["mode"] == "adaptive"
    assert body["run"]["phase_plan"] == "four_phase"
    assert body["run"]["source_type"] == "test_file"
    assert body["run"]["source_id"] == scenario["scenario_id"]
    assert body["run"]["source_name"] == scenario["scenario_name"]
    assert body["metrics"]["num_records"] == GENERATED_RECORDS
    assert body["metrics"]["safety"]["passed"] is True
    assert [decision["seq"] for decision in body["decisions"]] == list(
        range(1, len(body["decisions"]) + 1)
    )
    assert body["history"], "the run must record signal-state intervals"
    assert len(body["timeline"]) == body["metrics"]["sim_duration_s"]

    # the fixed-time baseline is computed too
    assert body["baseline_metrics"] is not None
    assert body["baseline_metrics"]["safety"]["passed"] is True
    assert set(body["improvement"]) == {"avg_wait_pct", "total_delay_pct", "max_wait_pct"}
    assert all(isinstance(value, (int, float)) for value in body["improvement"].values())

    run_id = body["run"]["run_id"]
    assert run_id.startswith("run_")

    listing = client.get("/api/signal-runs")
    assert listing.status_code == 200
    listed = listing.json()
    assert run_id in [item["run_id"] for item in listed]
    listed_run = next(item for item in listed if item["run_id"] == run_id)
    assert listed_run["num_decisions"] == len(body["decisions"])
    assert listed_run["metrics"]["safety_passed"] is True
    assert listed_run["decision_hash"] == body["decision_hash"]

    detail = client.get(f"/api/signal-runs/{run_id}")
    assert detail.status_code == 200
    stored = detail.json()
    assert SIGNAL_RESPONSE_KEYS <= set(stored)
    assert stored["run"]["run_id"] == run_id
    assert stored["decision_hash"] == body["decision_hash"]
    assert stored["metrics"] == body["metrics"]
    assert len(stored["decisions"]) == len(body["decisions"])
    assert len(stored["history"]) == len(body["history"])
    assert len(stored["records"]) == len(body["records"])
    assert [decision["seq"] for decision in stored["decisions"]] == [
        decision["seq"] for decision in body["decisions"]
    ]
    assert [decision["selected_direction"] for decision in stored["decisions"]] == [
        decision["selected_direction"] for decision in body["decisions"]
    ]


def test_signal_control_can_run_without_saving(client, scenario) -> None:
    before = len(client.get("/api/signal-runs").json())

    response = _signal_run(client, scenario["scenario_id"], save=False)

    assert response.status_code == 200, response.text
    body = response.json()
    assert SIGNAL_RESPONSE_KEYS <= set(body)
    assert body["run"]["run_id"] is None
    assert len(body["decisions"]) == body["metrics"]["num_decisions"]
    assert len(client.get("/api/signal-runs").json()) == before
    # not saving must not change the result
    saved = _signal_run(client, scenario["scenario_id"], save=True).json()
    assert saved["decision_hash"] == body["decision_hash"]
    assert saved["decisions"] == body["decisions"]


def test_signal_control_is_deterministic_through_the_api(client, scenario) -> None:
    first = _signal_run(client, scenario["scenario_id"], save=False).json()
    second = _signal_run(client, scenario["scenario_id"], save=False).json()

    assert first["decision_hash"] == second["decision_hash"]
    assert first["decisions"] == second["decisions"]
    assert first["metrics"] == second["metrics"]


@pytest.mark.parametrize(
    ("overrides", "expected_mode", "expected_plan"),
    [
        ({"config": {"phase_plan": "two_phase"}}, "adaptive", "two_phase"),
        ({"config": {"mode": "fixed", "fixed_green": 20}}, "fixed", "four_phase"),
        ({"config": {"min_green": 15, "max_green": 45}}, "adaptive", "four_phase"),
    ],
)
def test_signal_control_honours_the_posted_config(
    client, scenario, overrides, expected_mode, expected_plan
) -> None:
    response = _signal_run(client, scenario["scenario_id"], save=False, **overrides)

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["config"]["mode"] == expected_mode
    assert body["config"]["phase_plan"] == expected_plan
    assert body["run"]["mode"] == expected_mode
    assert body["metrics"]["safety"]["passed"] is True
    if expected_mode == "fixed":
        assert body["config"]["fixed_green"] == 20
        assert {decision["decision_type"] for decision in body["decisions"]} == {"fixed_cycle"}


def test_delete_signal_run_then_404(client, scenario) -> None:
    run_id = _signal_run(client, scenario["scenario_id"]).json()["run"]["run_id"]

    deleted = client.delete(f"/api/signal-runs/{run_id}")
    assert deleted.status_code == 200
    assert deleted.json() == {"deleted": True, "run_id": run_id}

    assert client.get(f"/api/signal-runs/{run_id}").status_code == 404
    assert client.delete(f"/api/signal-runs/{run_id}").status_code == 404
    assert run_id not in [item["run_id"] for item in client.get("/api/signal-runs").json()]


# ---------------------------------------------------------------------------
# error handling
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "path",
    [
        "/api/scenarios/scn_does_not_exist",
        "/api/scenarios/scn_does_not_exist/measurements",
        "/api/scenarios/scn_does_not_exist/download",
        "/api/sessions/sess_does_not_exist",
        "/api/sessions/sess_does_not_exist/measurements",
        "/api/sessions/sess_does_not_exist/alerts",
        "/api/sessions/sess_does_not_exist/records.csv",
        "/api/signal-runs/run_does_not_exist",
    ],
)
def test_unknown_ids_return_404(client, path: str) -> None:
    response = client.get(path)
    assert response.status_code == 404, response.text
    assert "detail" in response.json()


def test_delete_unknown_ids_return_404(client) -> None:
    assert client.delete("/api/scenarios/scn_does_not_exist").status_code == 404
    assert client.delete("/api/sessions/sess_does_not_exist").status_code == 404


def test_signal_control_unknown_source_returns_404(client) -> None:
    for source_type, source_id in (
        ("scenario", "scn_does_not_exist"),
        ("session", "sess_does_not_exist"),
    ):
        response = client.post(
            "/api/signal-control", json={"source_type": source_type, "source_id": source_id}
        )
        assert response.status_code == 404, response.text
        assert "not found" in response.json()["detail"]


@pytest.mark.parametrize("source_type", ["video", "scenarios", "", "SCENARIO"])
def test_invalid_source_type_returns_422(client, scenario, source_type: str) -> None:
    posted = client.post(
        "/api/signal-control",
        json={"source_type": source_type, "source_id": scenario["scenario_id"]},
    )
    assert posted.status_code == 422, posted.text
    fetched = client.get(
        "/api/traffic-records", params={"source_type": source_type, "source_id": "x"}
    )
    assert fetched.status_code == 422, fetched.text


@pytest.mark.parametrize(
    "config",
    [
        {"nonsense": 1},
        {"min_green": 0},
        {"max_green": 1000},
        {"yellow": 99},
        {"lanes": 0},
        {"min_green": 60, "max_green": 30},
        {"phase_plan": "three_phase"},
        {"mode": "turbo"},
    ],
)
def test_bad_config_returns_422(client, scenario, config) -> None:
    response = _signal_run(client, scenario["scenario_id"], config=config)

    assert response.status_code == 422, response.text
    assert isinstance(response.json()["detail"], str)


def test_signal_control_requires_an_existing_source_id(client) -> None:
    response = client.post("/api/signal-control", json={"source_type": "scenario"})
    assert response.status_code == 422


# ---------------------------------------------------------------------------
# video upload validation (no real analysis is run)
# ---------------------------------------------------------------------------


def test_analyze_video_rejects_unsupported_extension(client) -> None:
    response = client.post(
        "/api/analyze-video",
        files={"file": ("notes.txt", b"this is not a video", "text/plain")},
        data={"mode": "intersection"},
    )

    assert response.status_code == 422, response.text
    assert "Unsupported video type" in response.json()["detail"]
    # nothing was stored or queued: no session row was created
    sessions = client.get("/api/sessions").json()
    assert all(session["video_name"] != "notes.txt" for session in sessions)


def test_analyze_video_rejects_single_approach_without_direction(client) -> None:
    response = client.post(
        "/api/analyze-video",
        files={"file": ("clip.mp4", b"\x00" * 32, "video/mp4")},
        data={"mode": "single_approach"},
    )

    assert response.status_code == 422, response.text
    assert "direction" in response.json()["detail"]
