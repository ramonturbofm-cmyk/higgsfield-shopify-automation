"""Commissioning write test: a passed test must prove that the device carried out a write.

0.6.1 finding: for Home Assistant the "write test" passed after two read requests without one write.
"""

import itertools

import httpx
import pytest

_ports = itertools.count(1)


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

    funcs = r["functions"]
    assert funcs["switch"]["outcome"] == "confirmed" and r["evidence"] == "device_readback"
    steps = [x["step"] for x in funcs["switch"]["steps"]]
    assert steps == ["lezen", "schrijven", "terugmelding", "herstellen"]


@pytest.fixture
def fast(monkeypatch):
    from ems.server import writetest
    monkeypatch.setattr(writetest, "READBACK_WINDOW_S", 1.0)
    monkeypatch.setattr(writetest, "POLL_S", 0.1)
    monkeypatch.setattr(writetest, "WRITE_TIMEOUT_S", 0.6)
    monkeypatch.setattr(writetest, "READ_TIMEOUT_S", 5.0)


async def _fault(c, **f):
    assert (await c.put("/api/v1/lab/faults/homeassistant", json=f)).status_code == 200


async def test_write_accepted_but_not_carried_out(lab_api, fast):
    rt, c = lab_api
    did = await _ha_boiler(rt, c)
    rt.site.components["lab_boiler"].relay_on = True
    await _fault(c, ignore_writes=True)
    r = (await c.post(f"/api/v1/devices/{did}/commissioning/write-test")).json()
    assert r["ok"] is False and r["functions"]["switch"]["outcome"] == "not_confirmed"


async def test_write_refused_is_not_retried(lab_api, fast):
    rt, c = lab_api
    did = await _ha_boiler(rt, c)
    await _fault(c, exception=1)
    before = len(rt.lab.write_log)
    r = (await c.post(f"/api/v1/devices/{did}/commissioning/write-test")).json()
    assert r["functions"]["switch"]["outcome"] == "rejected"
    assert len([w for w in rt.lab.write_log[before:] if w[0] == "homeassistant"]) == 1


async def test_timeout_is_reported_and_never_repeated_blindly(lab_api, fast):
    rt, c = lab_api
    did = await _ha_boiler(rt, c)
    rt.site.components["lab_boiler"].relay_on = True
    await _fault(c, delay_s=1.5)                      # slower than the write time-out
    before = len(rt.lab.write_log)
    r = (await c.post(f"/api/v1/devices/{did}/commissioning/write-test")).json()
    # The slow change either stays unknown (timeout) or is seen arriving; then the restore times out too.
    assert r["functions"]["switch"]["outcome"] in ("timeout", "restore_failed"), r["functions"]["switch"]
    assert r["ok"] is False
    import asyncio
    await asyncio.sleep(2.0)                          # let the slow requests arrive
    writes = [w for w in rt.lab.write_log[before:] if w[0] == "homeassistant"]
    assert len(writes) == len(set(map(str, writes))) <= 2, writes   # every command at most once — no blind repeat


async def test_stale_feedback_is_not_proof(lab_api, fast):
    rt, c = lab_api
    did = await _ha_boiler(rt, c)
    await _fault(c, stale_reports=True)
    r = (await c.post(f"/api/v1/devices/{did}/commissioning/write-test")).json()
    assert r["functions"]["switch"]["outcome"] == "stale_feedback" and r["ok"] is False


async def test_mock_devices_still_prove_their_writes(lab_api):
    """The other devices of the house (virtual Modbus battery) go through the same proof."""
    rt, c = lab_api
    port = rt.lab.ports["battery"]
    body = {"name": "Batterij", "category": "battery", "driver": "library.modbus",
            "connection": {"host": "127.0.0.1", "port": port, "profile_id": "energymanager.lab.battery"}}
    did = (await c.post("/api/v1/devices", json=body)).json()["id"]
    await c.post(f"/api/v1/devices/{did}/test")
    await c.put(f"/api/v1/devices/{did}/commissioning", json={"level": "shadow"})
    r = (await c.post(f"/api/v1/devices/{did}/commissioning/write-test")).json()
    assert r["ok"], r
    assert r["functions"]["battery_standby"]["outcome"] == "confirmed"
