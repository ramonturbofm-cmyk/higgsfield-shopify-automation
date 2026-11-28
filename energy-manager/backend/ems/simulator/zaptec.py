"""Virtual Zaptec cloud for tests and the Testomgeving.

Implements only the documented endpoints the Energy Manager uses, with the field names of the official
Swagger (api.zaptec.com/swagger/v1/swagger.json) and the observation IDs of ``api/constants``
(``Schema.Apollo.ObservationIds``):

* ``POST /oauth/token`` — OAuth 2.0 password grant (form-urlencoded), ``expires_in``
* ``GET /api/installation``, ``GET /api/installation/{id}``, ``GET /api/installation/{id}/hierarchy``
* ``GET /api/chargers?InstallationId=``, ``GET /api/chargers/{id}/state``
* ``POST /api/installation/{id}/update`` — ``availableCurrent`` *or* ``availableCurrentPhase1..3``;
  ``null`` = back to the installation's maximum current; owner/service role required.

This is a stand-in written from the documentation, not Zaptec's software: passing tests against it proves that
the driver follows the documentation, not that the real cloud behaves the same (see COMPATIBILITY.md).

Simplification: the Zaptec load balancer is modelled as an even split of ``availableCurrent`` over the chargers
that are charging; a car draws ``min(allocation, car_max_a)``.
"""

from __future__ import annotations

import itertools
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

OWNER, MAINTAINER, USER = 2, 4, 1
V = 230.0


@dataclass
class SimCharger:
    id: str
    installation_id: str
    device_id: str = "GPN000001"          # Go 2 prefix (identify-device-types)
    name: str = "Zaptec Go 2"
    device_type: int = 4                  # DeviceType 4 = Apollo (Go / Go 2)
    online: bool = True
    car_connected: bool = False
    car_wants: bool = True                # car is requesting charge (else: finished / paused by the car)
    car_max_a: float = 16.0
    phases: int = 3
    firmware: str = "3.2.1.0"
    session_kwh: float = 0.0
    current_set: float = 0.0              # 708 ChargeCurrentSet (what the load balancer allocates)

    def op_mode(self) -> int:             # 710 ChargerOperationMode
        if not self.car_connected:
            return 1
        if self.current_set >= 6 and self.car_wants:
            return 3
        return 2 if self.car_wants else 5

    def amps(self) -> float:
        return min(self.current_set, self.car_max_a) if self.op_mode() == 3 else 0.0


@dataclass
class SimInstallation:
    id: str
    name: str = "Thuis"
    max_current: float = 25.0
    available: list[float | None] = field(default_factory=lambda: [None, None, None])
    mode: int = 0                         # availableCurrentMode: 0 = Default (Manual), 1 = Schedule, 2 = Auto/APM
    authentication_type: int = 0          # 0 Native, 3 OcppNative
    network_type: int = 4                 # TN 3 phase

    def effective(self) -> list[float]:
        return [self.max_current if a is None else min(a, self.max_current) for a in self.available]


@dataclass
class ZaptecFaults:
    ignore_updates: bool = False          # answer 200 on update but keep the old setting
    rate_limited: bool = False            # every API call answers 429
    offline: bool = False                 # 503 from the cloud


class ZaptecCloudSim:
    def __init__(self) -> None:
        self.users: dict[str, dict] = {}
        self.installations: dict[str, SimInstallation] = {}
        self.chargers: dict[str, SimCharger] = {}
        self.tokens: dict[str, tuple[str, float]] = {}
        self.faults = ZaptecFaults()
        self.update_log: list[tuple[str, dict]] = []
        self.request_log: list[tuple[str, str]] = []
        self.token_requests = 0
        self.expires_in = 86399
        self._ids = itertools.count(1)

    # ------------------------------------------------------------------ setup helpers
    def add_user(self, username: str, password: str, roles: dict[str, int]) -> None:
        self.users[username] = {"password": password, "roles": roles}

    def expire_tokens(self) -> None:
        """Every token issued so far is no longer accepted (expiry / revocation)."""
        self.tokens.clear()

    def add_installation(self, inst: SimInstallation) -> SimInstallation:
        self.installations[inst.id] = inst
        return inst

    def add_charger(self, ch: SimCharger) -> SimCharger:
        self.chargers[ch.id] = ch
        self.balance(ch.installation_id)
        return ch

    def balance(self, inst_id: str) -> None:
        inst = self.installations[inst_id]
        lim = min(inst.effective())
        active = [c for c in self.chargers.values() if c.installation_id == inst_id and c.online and c.car_connected]
        share = lim / len(active) if active else 0.0
        for c in self.chargers.values():
            if c.installation_id == inst_id:
                c.current_set = round(share, 1) if c in active else 0.0

    def power_w(self, ch: SimCharger) -> float:
        return round(ch.amps() * V * ch.phases, 1)

    # ------------------------------------------------------------------ request handling
    def _user(self, headers: dict) -> tuple[str | None, int | None]:
        auth = headers.get("authorization", "")
        if not auth.startswith("Bearer "):
            return None, 401
        tok = auth.removeprefix("Bearer ")
        if tok not in self.tokens:
            return None, 401
        return self.tokens[tok][0], None

    def _role(self, user: str, inst_id: str) -> int:
        return int(self.users[user]["roles"].get(inst_id, 0))

    def _inst_model(self, inst: SimInstallation, user: str) -> dict:
        return {"id": inst.id, "name": inst.name, "installationType": 0, "maxCurrent": inst.max_current,
                "availableCurrent": None if len(set(inst.available)) > 1 else inst.available[0],
                "availableCurrentPhase1": inst.available[0], "availableCurrentPhase2": inst.available[1],
                "availableCurrentPhase3": inst.available[2], "availableCurrentMode": inst.mode,
                "threeToOnePhaseSwitchCurrent": None, "isRequiredAuthentication": False, "active": True,
                "networkType": inst.network_type, "currentUserRoles": self._role(user, inst.id),
                "authenticationType": inst.authentication_type,
                "activeChargerCount": sum(1 for c in self.chargers.values() if c.installation_id == inst.id)}

    def _charger_model(self, c: SimCharger, user: str) -> dict:
        inst = self.installations[c.installation_id]
        return {"id": c.id, "deviceId": c.device_id, "name": c.name, "circuitId": f"circ-{inst.id}", "active": True,
                "currentUserRoles": self._role(user, inst.id), "deviceType": c.device_type,
                "installationName": inst.name, "installationId": inst.id, "installationActive": True,
                "authenticationType": inst.authentication_type, "operatingMode": c.op_mode(), "isOnline": c.online}

    def _state(self, c: SimCharger) -> list[dict]:
        ts = datetime.now(UTC).isoformat()
        i = c.amps()
        vals = {-2: (1 if c.online else 0, "IsOnline"), 501: (V, "VoltagePhase1"), 502: (V, "VoltagePhase2"),
                503: (V, "VoltagePhase3"), 507: (i, "CurrentPhase1"), 508: (i if c.phases == 3 else 0, "CurrentPhase2"),
                509: (i if c.phases == 3 else 0, "CurrentPhase3"), 513: (self.power_w(c), "TotalChargePower"),
                519: (4 if c.phases == 3 else 1, "SetPhases"), 553: (round(c.session_kwh, 3), "TotalChargePowerSession"),
                708: (c.current_set, "ChargeCurrentSet"), 710: (c.op_mode(), "ChargerOperationMode"),
                712: (1, "IsStandAlone"), 911: (c.firmware, "SmartComputerSoftwareApplicationVersion")}
        return [{"chargerId": c.id, "stateId": k, "stateName": n, "timestamp": ts, "valueAsString": str(v)}
                for k, (v, n) in vals.items()]

    @staticmethod
    def _paged(items: list) -> dict:
        return {"pages": 1, "totalCount": len(items), "data": items, "message": None}

    def handle(self, method: str, path: str, query: dict, body: Any, headers: dict) -> tuple[int, Any, dict]:
        self.request_log.append((method, path))
        if path == "/oauth/token" and method == "POST":
            self.token_requests += 1
            form = body if isinstance(body, dict) else {}
            u = self.users.get(form.get("username", ""))
            if form.get("grant_type") != "password" or u is None or u["password"] != form.get("password"):
                return 400, {"error": "invalid_grant", "error_description": "The user name or password is incorrect."}, {}
            tok = f"simtoken-{next(self._ids)}"
            self.tokens[tok] = (form["username"], 0.0)
            return 200, {"access_token": tok, "token_type": "Bearer", "expires_in": self.expires_in,
                         "scope": "openid"}, {}
        if self.faults.offline:
            return 503, {"title": "Service Unavailable"}, {}
        if self.faults.rate_limited:
            return 429, None, {"Retry-After": "1"}
        user, err = self._user(headers)
        if err:
            return err, None, {}
        parts = [p for p in path.split("/") if p]
        if parts[:2] == ["api", "installation"]:
            if len(parts) == 2 and method == "GET":
                items = [self._inst_model(i, user) for i in self.installations.values() if self._role(user, i.id)]
                return 200, self._paged(items), {}
            inst = self.installations.get(parts[2]) if len(parts) > 2 else None
            if inst is None or not self._role(user, inst.id):
                return 404, {"title": "Not Found"}, {}
            if len(parts) == 3 and method == "GET":
                return 200, self._inst_model(inst, user), {}
            if parts[3:] == ["hierarchy"] and method == "GET":
                return 200, {"id": inst.id, "name": inst.name, "networkType": inst.network_type, "circuits": [
                    {"id": f"circ-{inst.id}", "name": "Groep laadpaal", "maxCurrent": inst.max_current, "active": True,
                     "installationId": inst.id, "chargers": [
                         {"id": c.id, "deviceId": c.device_id, "name": c.name, "active": True,
                          "deviceType": c.device_type} for c in self.chargers.values()
                         if c.installation_id == inst.id]}]}, {}
            if parts[3:] == ["update"] and method == "POST":
                if not self._role(user, inst.id) & (OWNER | MAINTAINER):
                    return 403, None, {}
                b = {k.lower(): v for k, v in (body or {}).items()}
                per = [k for k in ("availablecurrentphase1", "availablecurrentphase2", "availablecurrentphase3") if k in b]
                if "availablecurrent" in b and per:
                    return 400, {"title": "Provide either AvailableCurrent or AvailableCurrentPhase1-3"}, {}
                self.update_log.append((inst.id, dict(body or {})))
                if self.faults.ignore_updates:
                    return 200, None, {}
                if "availablecurrent" in b:
                    v = b["availablecurrent"]
                    inst.available = [None if v is None else float(v)] * 3
                elif per:
                    inst.available = [None if b.get(f"availablecurrentphase{i}") is None
                                      else float(b[f"availablecurrentphase{i}"]) for i in (1, 2, 3)]
                self.balance(inst.id)
                return 200, None, {}
        if parts[:2] == ["api", "chargers"]:
            if len(parts) == 2 and method == "GET":
                iid = query.get("InstallationId") or query.get("installationId")
                items = [self._charger_model(c, user) for c in self.chargers.values()
                         if self._role(user, c.installation_id) and (not iid or c.installation_id == iid)]
                return 200, self._paged(items), {}
            c = self.chargers.get(parts[2]) if len(parts) > 2 else None
            if c is None or not self._role(user, c.installation_id):
                return 404, {"title": "Not Found"}, {}
            if parts[3:] == ["state"] and method == "GET":
                if not self._role(user, c.installation_id) & (OWNER | MAINTAINER):
                    return 403, None, {}
                return 200, self._state(c), {}
        return 404, {"title": "Not Found"}, {}

    # ------------------------------------------------------------------ adapters
    def transport(self):
        """httpx transport that answers from this simulator (tests: no sockets)."""
        import json
        from urllib.parse import parse_qsl

        import httpx

        async def handler(request: httpx.Request) -> httpx.Response:
            raw = request.content or b""
            ctype = request.headers.get("content-type", "")
            body: Any = None
            if raw:
                body = dict(parse_qsl(raw.decode())) if "form-urlencoded" in ctype else json.loads(raw)
            status, payload, hdrs = self.handle(request.method, request.url.path, dict(request.url.params), body,
                                                {k.lower(): v for k, v in request.headers.items()})
            return httpx.Response(status, json=payload, headers=hdrs) if payload is not None \
                else httpx.Response(status, headers=hdrs)
        return httpx.MockTransport(handler)


def demo_cloud(username: str = "test@testomgeving.local", password: str = "testomgeving") -> ZaptecCloudSim:
    """One installation (3 × 25 A circuit) with one Go 2 — used by the Testomgeving."""
    sim = ZaptecCloudSim()
    sim.add_installation(SimInstallation("a1b2c3d4-0000-4000-8000-000000000001", "Testwoning"))
    sim.add_charger(SimCharger("c0ffee00-0000-4000-8000-000000000001", "a1b2c3d4-0000-4000-8000-000000000001",
                               device_id="GPN123456", name="Laadpaal oprit"))
    sim.add_user(username, password, {"a1b2c3d4-0000-4000-8000-000000000001": OWNER})
    return sim
