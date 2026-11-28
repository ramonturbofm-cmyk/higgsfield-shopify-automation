"""One physical device reachable through several routes: never counted twice, never two controllers."""

from test_zaptec import _add_zaptec


async def test_same_zaptec_installation_twice_is_refused_then_read_only(lab_api):
    rt, c = lab_api
    first = await _add_zaptec(rt, c)
    conn = dict(rt.config.device(first).connection)
    conn["password"] = "testomgeving"
    body = {"name": "Zaptec (2e route)", "category": "ev_charger", "driver": "zaptec.cloud", "phase": "3P",
            "params": {"rated_current_a": 16, "min_current_a": 6, "max_current_a": 16}, "connection": conn}
    r = await c.post("/api/v1/devices", json=body)
    assert r.status_code == 409 and r.json()["detail"]["kind"] == "duplicate"
    assert r.json()["detail"]["device_id"] == first
    r = await c.post("/api/v1/devices", json={**body, "confirm_second_route": True})
    assert r.status_code == 200
    second = r.json()["id"]
    assert rt.config.device(second).params["second_route_of"] == first
    await c.post(f"/api/v1/devices/{second}/test")
    view = (await c.get(f"/api/v1/devices/{second}/commissioning")).json()
    assert not view["levels"]["limited"]["allowed"] and "tweede route" in view["levels"]["limited"]["reason"]
    r = await c.put(f"/api/v1/devices/{second}/commissioning", json={"level": "limited"})
    assert r.status_code == 409


async def test_second_route_is_not_counted_twice(lab_api):
    rt, c = lab_api
    first = await _add_zaptec(rt, c)
    conn = {**rt.config.device(first).connection, "password": "testomgeving"}
    await c.post("/api/v1/devices", json={"name": "Zaptec 2", "category": "ev_charger", "driver": "zaptec.cloud",
                                          "connection": conn, "confirm_second_route": True,
                                          "params": {"rated_current_a": 16}})
    rt.lab.comp("lab_ev").connected = True
    await rt.tick_once()
    snap = rt.engine.last_snapshot
    single = snap.devices[first].get("ev_power_w") or 0.0
    assert snap.ev_power_w == single


async def test_same_serial_through_two_routes_has_one_controller(lab_api):
    """Two routes reporting the same serial number: the second may not control while the first does."""
    rt, c = lab_api
    port = rt.lab.ports["battery"]
    ident = {"manufacturer": "Energy Manager Lab", "model": "EM-VBAT-10", "serial": "EMLAB-BAT-0001"}
    body = {"name": "Batterij", "category": "battery", "driver": "library.modbus",
            "params": {"identity": ident},
            "connection": {"host": "127.0.0.1", "port": port, "profile_id": "energymanager.lab.battery"}}
    a = (await c.post("/api/v1/devices", json=body)).json()["id"]
    r = await c.post("/api/v1/devices", json={**body, "name": "Batterij (HA)"})
    assert r.status_code == 409 and "hetzelfde apparaat" in r.json()["detail"]["message"]
    assert rt.config.device(a).params["identity"]["serial"] == "EMLAB-BAT-0001"
