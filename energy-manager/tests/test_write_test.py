"""Commissioning write test: a passed test must prove that the device carried out a write.

0.6.1 finding: for Home Assistant the "write test" passed after two read requests without one write.
"""

import itertools

import httpx
import pytest

_ports = itertools.count(1)
BUG_061 = pytest.mark.xfail(strict=True, reason="0.6.1: write test = release + read, no real write")


@pytest.fixture
async def lab_api(tmp_path, monkeypatch):
    from ems.api.app import create_app
    from ems.server.runtime import EMSRuntime

    monkeypatch.setenv("EMS_LAB_PORT_OFFSET", str(5000 + 200 * next(_ports)))
    rt = EMSRuntime(tmp_path / "data", mode="demo", profile="lab", env={})
    await rt.start(loops=False)
    await rt.tick_once()
    app = create_app(rt, start_runtime=False)
    c = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test", timeout=30)
    r = await c.post("/api/v1/auth/login", json={"username": "demo", "password": "demo"})
    c.headers["Authorization"] = f"Bearer {r.json()['token']}"
    yield rt, c
    await c.aclose()
    await rt.stop()


async def _ha_boiler(rt, c):
    url = f"http://127.0.0.1:{rt.lab.ports['homeassistant']}"
    body = {"name": "Boiler via HA", "category": "boiler", "driver": "homeassistant.entities",
            "connection": {"url": url, "token": "testomgeving", "exclusive_control_confirmed": True,
                           "values": [{"metric": "load_power_w", "entity_id": "sensor.testwoning_boiler_vermogen"}],
                           "controls": [{"action": "switch", "entity_id": "switch.testwoning_boiler"}]}}
    did = (await c.post("/api/v1/devices", json=body)).json()["id"]
    assert (await c.post(f"/api/v1/devices/{did}/test")).json()["reachable"]
    assert (await c.put(f"/api/v1/devices/{did}/commissioning", json={"level": "shadow"})).status_code == 200
    return did


@BUG_061
async def test_ha_write_test_only_passes_after_a_real_write_and_restore(lab_api):
    rt, c = lab_api
    did = await _ha_boiler(rt, c)
    rt.site.components["lab_boiler"].relay_on = True
    before = len(rt.lab.write_log)
    r = (await c.post(f"/api/v1/devices/{did}/commissioning/write-test")).json()
    writes = [w for w in rt.lab.write_log[before:] if w[0] == "homeassistant"]
    assert r["ok"] is True
    assert len(writes) >= 2, writes                                   # the change and the restore
    assert rt.site.components["lab_boiler"].relay_on is True          # previous state restored
