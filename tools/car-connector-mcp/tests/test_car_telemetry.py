import datetime as dt
import importlib.util
from pathlib import Path

import httpx
import pytest

_spec = importlib.util.spec_from_file_location(
    "panam_car_mcp_telemetry", Path(__file__).resolve().parents[1] / "panam_car_mcp.py")
pm = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pm)


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.setenv("PANAM_TEAM_TOKEN", "test-team-token-0123456789abcdefghij")
    monkeypatch.setenv("PANAM_AGENT_NAME", "Helm")
    monkeypatch.setenv("PANAM_API_BASE", "https://portal.test/")
    monkeypatch.delenv("PANAM_PAYOUT_TOKEN_FILE", raising=False)


def test_car_telemetry_is_read_only_and_filters_response():
    seen = []
    now = dt.datetime.now(dt.timezone.utc)
    recent = (now - dt.timedelta(days=1)).isoformat().replace("+00:00", "Z")
    old = (now - dt.timedelta(days=8)).isoformat().replace("+00:00", "Z")

    def handler(req):
        seen.append(req)
        return httpx.Response(200, json={
            "lastSignalAt": recent,
            "grantExpiresAt": None,
            "codes": [
                {"code": "P0420", "reportedAt": recent, "token": "secret"},
                {"code": "P0102", "reportedAt": old},
                {"code": "secret-token", "reportedAt": recent},
            ],
            "location": {"latitude": 1, "longitude": 2},
            "signals": {"fuel": 3},
            "token": "secret",
        })

    out = pm.get_car_telemetry(2, transport=httpx.MockTransport(handler))
    assert out == {"lastSignalAt": recent, "grantExpiresAt": None, "codes": [{"code": "P0420", "reportedAt": recent}]}
    assert len(seen) == 1
    assert seen[0].method == "GET"
    assert str(seen[0].url) == "https://portal.test/api/portal/team/cars/2/telemetry"


@pytest.mark.parametrize("bad", [0, -1, "2/../3", None, True])
def test_car_telemetry_rejects_bad_ids(bad):
    def handler(req):
        raise AssertionError("must not send")
    with pytest.raises(pm.CarConnectorError):
        pm.get_car_telemetry(bad, transport=httpx.MockTransport(handler))


def test_car_telemetry_errors_do_not_echo_response():
    disabled = httpx.MockTransport(lambda req: httpx.Response(404, json={"error": "integration_not_enabled"}))
    with pytest.raises(pm.CarConnectorError, match="no enabled vehicle integration"):
        pm.get_car_telemetry(2, transport=disabled)
    failed = httpx.MockTransport(lambda req: httpx.Response(503, json={"error": "failed", "token": "private-value"}))
    with pytest.raises(pm.CarConnectorError) as exc:
        pm.get_car_telemetry(2, transport=failed)
    assert "503" in str(exc.value)
    assert "private-value" not in str(exc.value)


def test_car_telemetry_tool_is_registered():
    import asyncio
    tools = {t.name: t for t in asyncio.run(pm.build_server().list_tools())}
    assert "panam_get_car_telemetry" in tools
    assert set(tools["panam_get_car_telemetry"].inputSchema.get("properties", {})) == {"car_id"}
