"""Zaptec Go / Go 2 through the official Zaptec API — tested against the virtual Zaptec cloud
(ems.simulator.zaptec, written from the Swagger and docs.zaptec.com; not Zaptec's own software)."""

import itertools
import logging
from datetime import UTC, datetime

import httpx
import pytest

from ems.core.clock import SimulatedClock
from ems.core.config import DeviceConfig
from ems.core.models import Command, CommandAction, Metric
from ems.devices.base import DriverContext, DriverError
from ems.integrations.zaptec import cloud
from ems.integrations.zaptec.cloud import ZaptecCloudDriver, ZaptecError, describe_installation
from ems.simulator.zaptec import MAINTAINER, OWNER, USER, SimCharger, SimInstallation, ZaptecCloudSim

INST, CH = "inst-1", "ch-1"


@pytest.fixture
def sim(monkeypatch):
    s = ZaptecCloudSim()
    s.add_installation(SimInstallation(INST, "Thuis", max_current=25.0))
    s.add_charger(SimCharger(CH, INST, device_id="GPN000123", name="Oprit", car_connected=True))
    s.add_user("owner@example.test", "pw-owner", {INST: OWNER})
    s.add_user("user@example.test", "pw-user", {INST: USER})
    s.add_user("service@example.test", "pw-service", {INST: MAINTAINER})
    monkeypatch.setattr(ZaptecCloudDriver, "transport", s.transport())
    cloud._TOKENS.clear()
    return s


_ids = itertools.count()


def driver(user="owner@example.test", pw="pw-owner", **conn) -> ZaptecCloudDriver:
    cfg = DeviceConfig(id=f"zap{next(_ids)}", name="Zaptec", category="ev_charger", driver="zaptec.cloud",
                       connection={"username": user, "password": pw, "installation_id": INST, "charger_id": CH, **conn},
                       params={"rated_current_a": 16, "min_current_a": 6, "max_current_a": 16})
    return ZaptecCloudDriver(cfg, DriverContext(SimulatedClock(datetime(2026, 6, 1, 12, tzinfo=UTC))))


async def test_reads_power_connection_limit_and_session(sim):
    sim.chargers[CH].session_kwh = 3.2
    d = driver()
    await d.connect()
    v = await d.read()
    assert v[Metric.EV_CONNECTED] is True
    assert v[Metric.EV_CURRENT_LIMIT_A] == 25.0                     # no limit set → installation maximum
    assert v[Metric.EV_POWER_W] == pytest.approx(16 * 230 * 3)       # car max 16 A, three phases
    assert v[Metric.EV_SESSION_ENERGY_KWH] == 3.2
    assert d.diag["installation"] == "Thuis" and d.diag["mode"] == "Default Charging"


async def test_bounded_current_is_set_on_the_installation_and_read_back(sim):
    d = driver()
    await d.connect()
    await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 10.7))
    assert sim.update_log[-1] == (INST, {"availableCurrent": 10.0})    # whole amps, rounded down
    assert await d.read_setting(CommandAction.EV_CURRENT) == (10.0, None)
    assert sim.chargers[CH].current_set == 10.0                         # Zaptec load balancer follows
    d._cache = None
    assert (await d.read())[Metric.EV_POWER_W] == pytest.approx(10 * 230 * 3)


async def test_increase_waits_15_minutes_decrease_goes_at_once(sim, monkeypatch):
    t = [1000.0]
    monkeypatch.setattr(cloud.time, "monotonic", lambda: t[0])
    d = driver()
    await d.connect()
    await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 8))     # decrease from 25
    await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 12))    # first increase: allowed
    t[0] += 60
    with pytest.raises(ZaptecError) as e:
        await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 14))
    assert e.value.kind == "deferred" and "15 minuten" in str(e.value)
    await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 6))     # safety decrease: at once
    assert [b for _, b in sim.update_log] == [{"availableCurrent": 8.0}, {"availableCurrent": 12.0},
                                               {"availableCurrent": 6.0}]
    t[0] += 15 * 60
    await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 14))
    assert sim.update_log[-1][1] == {"availableCurrent": 14.0}


async def test_maximum_means_null_back_to_the_installation_maximum(sim):
    d = driver()
    await d.connect()
    await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 8))
    await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 32))
    assert sim.update_log[-1][1] == {"availableCurrent": None}
    await d.release_control()
    assert sim.update_log[-1][1] == {"availableCurrent": None}


async def test_release_current_can_be_configured(sim):
    d = driver(release_current_a=10)
    await d.connect()
    await d.release_control()
    assert sim.update_log[-1][1] == {"availableCurrent": 10.0}


async def test_wrong_login_gives_clear_help(sim):
    d = driver(pw="wrong")
    with pytest.raises(ZaptecError) as e:
        await d.connect()
    assert e.value.kind == "login" and "wachtwoord" in str(e.value)
    report = await driver(pw="wrong").self_test()
    assert not report.reachable and "Zaptec-app" in report.render()


async def test_user_role_can_read_nothing_controllable(sim):
    d = driver("user@example.test", "pw-user")
    with pytest.raises(ZaptecError) as e:
        await d.connect()                                   # state needs owner/service
    assert e.value.kind == "rights" and "eigenaar" in str(e.value)


async def test_service_role_may_control(sim):
    d = driver("service@example.test", "pw-service")
    await d.connect()
    await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 9))
    assert sim.update_log[-1][1] == {"availableCurrent": 9.0}


async def test_wrong_charging_mode_and_ocpp_mode_refuse_control(sim):
    sim.installations[INST].mode = 2
    d = driver()
    await d.connect()
    with pytest.raises(ZaptecError) as e:
        await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 9))
    assert e.value.kind == "mode" and "Default Charging" in str(e.value)
    sim.installations[INST].mode, sim.installations[INST].authentication_type = 0, 3
    with pytest.raises(ZaptecError) as e:
        await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 9))
    assert e.value.kind == "ocpp"
    assert sim.update_log == []
    report = await d.self_test()
    assert "OCPP" in report.render()


async def test_expired_token_logs_in_once_more(sim):
    d = driver()
    await d.connect()
    sim.expire_tokens()
    before = sim.token_requests
    await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 9))
    assert sim.token_requests == before + 1 and sim.update_log[-1][1] == {"availableCurrent": 9.0}


async def test_token_is_reused_until_it_expires(sim):
    d = driver()
    await d.connect()
    d._cache = None
    await d.read()
    assert sim.token_requests == 1


async def test_rate_limit_is_respected_and_nothing_repeated(sim):
    d = driver()
    await d.connect()
    sim.faults.rate_limited = True
    with pytest.raises(ZaptecError) as e:
        await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 9))
    assert e.value.kind == "limit"
    n = len(sim.request_log)
    with pytest.raises(ZaptecError):                         # Retry-After honoured: not even sent
        await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 9))
    assert len(sim.request_log) == n


async def test_lost_connection_during_write_is_unknown_and_not_repeated(sim, monkeypatch):
    calls = []
    inner = sim.transport()

    async def flaky(request: httpx.Request):
        if request.url.path.endswith("/update"):
            calls.append(request)
            raise httpx.ReadTimeout("timed out", request=request)
        return await inner.handle_async_request(request)
    monkeypatch.setattr(ZaptecCloudDriver, "transport", httpx.MockTransport(flaky))
    d = driver()
    await d.connect()
    with pytest.raises(DriverError) as e:
        await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 9))
    assert "onbekend" in str(e.value) and len(calls) == 1


async def test_two_chargers_share_an_installation_wide_limit(sim):
    sim.add_charger(SimCharger("ch-2", INST, device_id="ZAP000999", name="Carport", car_connected=True))
    d = driver()
    await d.connect()
    await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 16))
    d._cache = None
    v = await d.read()
    assert d.diag["installation_wide"] is True
    assert v[Metric.EV_POWER_W] == pytest.approx(16 * 230 * 3)       # 8 A each: the sum stays within 16 A/phase
    desc = describe_installation(d.inst, d.chargers)
    assert {c["model"] for c in desc["chargers"]} == {"Zaptec Go", "Zaptec Go 2"}
    report = await d.self_test()
    assert "hele installatie" in report.render()


async def test_competing_controller_is_detected_and_not_overruled(sim, monkeypatch):
    t = [1000.0]
    monkeypatch.setattr(cloud.time, "monotonic", lambda: t[0])
    d = driver()
    await d.connect()
    await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 10))
    t[0] += 20 * 60
    sim.installations[INST].available = [13.0] * 3                   # the Zaptec app / another integration
    d._cache = None
    await d.read()
    assert "buiten Energy Manager om" in d.diag["foreign"]
    with pytest.raises(ZaptecError) as e:
        await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 16))
    assert e.value.kind == "foreign"
    await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 8))  # turning down stays possible
    assert sim.update_log[-1][1] == {"availableCurrent": 8.0}


async def test_charger_offline_is_unavailable(sim):
    sim.chargers[CH].online = False
    d = driver()
    with pytest.raises(DriverError) as e:
        await d.connect()
        await d.read()
    assert "offline" in str(e.value)


async def test_accepted_but_not_applied_is_visible_in_the_readback(sim):
    sim.faults.ignore_updates = True
    d = driver()
    await d.connect()
    await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 9))  # HTTP 200
    assert await d.read_setting(CommandAction.EV_CURRENT) == (25.0, None)   # still the old limit


async def test_credentials_go_only_to_the_official_api(sim):
    with pytest.raises(ZaptecError):
        cloud.ZaptecClient("a", "b", "https://evil.example.com")
    assert "pw-owner" not in repr(driver().client)


async def test_no_secrets_in_logs(sim, caplog):
    caplog.set_level(logging.DEBUG)
    d = driver()
    await d.connect()
    await d.apply(Command(d.device_id, CommandAction.EV_CURRENT, 9))
    text = caplog.text
    assert "pw-owner" not in text and "simtoken" not in text


async def test_physical_identity_is_the_installation(sim):
    assert driver().physical_identity() == f"zaptec:installation:{INST}"


# ----------------------------------------------------------------- end to end through the Testomgeving
async def _add_zaptec(rt, c):
    url = f"http://127.0.0.1:{rt.lab.ports['zaptec']}"
    r = await c.post("/api/v1/integrations/zaptec/installations",
                     json={"username": "test@testomgeving.local", "password": "testomgeving", "api_url": url})
    assert r.status_code == 200, r.text
    inst = r.json()["installations"][0]
    assert inst["name"] == "Testwoning" and inst["can_control"] and inst["mode_ok"]
    assert inst["chargers"][0]["model"] == "Zaptec Go 2"
    body = {"name": "Zaptec", "category": "ev_charger", "driver": "zaptec.cloud", "phase": "3P",
            "params": {"rated_current_a": 16, "min_current_a": 6, "max_current_a": 16},
            "connection": {"username": "test@testomgeving.local", "password": "testomgeving", "api_url": url,
                           "installation_id": inst["id"], "charger_id": inst["chargers"][0]["id"]}}
    r = await c.post("/api/v1/devices", json=body)
    assert r.status_code == 200, r.text
    did = r.json()["id"]
    test = (await c.post(f"/api/v1/devices/{did}/test")).json()
    assert test["reachable"], test
    assert (await c.put(f"/api/v1/devices/{did}/commissioning", json={"level": "shadow"})).status_code == 200
    return did


async def test_wizard_rejects_a_wrong_password(lab_api):
    rt, c = lab_api
    url = f"http://127.0.0.1:{rt.lab.ports['zaptec']}"
    r = await c.post("/api/v1/integrations/zaptec/installations",
                     json={"username": "test@testomgeving.local", "password": "fout", "api_url": url})
    assert r.status_code == 422 and r.json()["detail"]["kind"] == "login"


async def test_password_is_stored_encrypted_not_in_the_configuration(lab_api):
    rt, c = lab_api
    did = await _add_zaptec(rt, c)
    assert rt.config.device(did).connection["password"].startswith("secret:")
    assert "testomgeving" not in (rt.data_dir / "config.yaml").read_text() if (rt.data_dir / "config.yaml").exists() \
        else True


async def test_write_test_through_the_zaptec_cloud_changes_and_restores(lab_api):
    rt, c = lab_api
    did = await _add_zaptec(rt, c)
    before = len(rt.lab.write_log)
    r = (await c.post(f"/api/v1/devices/{did}/commissioning/write-test")).json()
    f = r["functions"]["ev_current"]
    assert r["ok"] and f["outcome"] == "confirmed", r
    bodies = [w[2][0] for w in rt.lab.write_log[before:] if w[0] == "zaptec"]
    assert bodies == [{"availableCurrent": 16.0}, {"availableCurrent": None}]    # change, then back to native
    assert rt.lab.comp("lab_ev").current_setpoint_a is None


async def test_write_test_detects_accepted_but_not_applied(lab_api, fast):
    rt, c = lab_api
    did = await _add_zaptec(rt, c)
    assert (await c.put("/api/v1/lab/faults/zaptec", json={"ignore_writes": True})).status_code == 200
    r = (await c.post(f"/api/v1/devices/{did}/commissioning/write-test")).json()
    assert r["ok"] is False and r["functions"]["ev_current"]["outcome"] == "not_confirmed"
