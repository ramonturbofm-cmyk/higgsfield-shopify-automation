"""Keys and tokens: stored encrypted, never in logs, the configuration export or an unencrypted backup."""

import io
import logging
import zipfile

SECRETS = {"shelly": "Shelly-Geheim-7731", "ha": "ha-token-9f3e7c21aa", "zaptec": "Zaptec-Wachtwoord-5521"}


async def test_secrets_stay_out_of_export_backup_and_logs(lab_api, caplog):
    rt, c = lab_api
    caplog.set_level(logging.DEBUG)
    bodies = [
        {"name": "Relais", "category": "boiler", "driver": "shelly.switch",
         "connection": {"host": "192.0.2.30", "password": SECRETS["shelly"]}},
        {"name": "Via HA", "category": "boiler", "driver": "homeassistant.entities",
         "connection": {"url": "http://192.0.2.31:8123", "token": SECRETS["ha"]}},
        {"name": "Zaptec", "category": "ev_charger", "driver": "zaptec.cloud",
         "connection": {"username": "iemand@example.test", "password": SECRETS["zaptec"], "installation_id": "x"}},
    ]
    for b in bodies:
        r = await c.post("/api/v1/devices", json=b)
        assert r.status_code == 200, r.text
        assert all(v == "********" for k, v in r.json()["connection"].items() if k in ("password", "token"))
        await c.post(f"/api/v1/devices/{r.json()['id']}/test")       # fails (no such hosts) — must not leak either
    export = (await c.get("/api/v1/config/export")).text
    listing = (await c.get("/api/v1/devices")).text
    from ems.services.backup import create_backup
    blob = create_backup(rt.data_dir, rt.db_url)                      # without keys, unencrypted
    z = zipfile.ZipFile(io.BytesIO(blob))
    plain = b"".join(z.read(n) for n in z.namelist() if n != "secrets.enc")
    for s in SECRETS.values():
        assert s not in export and s not in listing
        assert s.encode() not in plain and s.encode() not in z.read("secrets.enc")
        assert s not in caplog.text
    assert "secret.key" not in z.namelist()
