"""Zaptec Go / Go 2 through the official Zaptec API (internet; Home Assistant not needed).

Sources (checked 2026-11-28):

* docs.zaptec.com — "Solar Integration with Zaptec Go and Zaptec Go 2", "Dynamic load balancing",
  "Authentication", "API Usage Guidelines", "API Rate Limiting", "State Observation Reference",
  "Identify device types", "Roles and permissions";
* api.zaptec.com/swagger/v1/swagger.json (``InstallationExternalUpdateModel``, ``InstallationModel``,
  ``ChargerListModel``, ``ChargerStateModel``) and api.zaptec.com/api/constants (``Schema.Apollo.ObservationIds``).

What the driver does, and only this:

* login: ``POST /oauth/token`` (password grant, form-urlencoded); the token is kept in memory until shortly before
  ``expires_in`` and never written to logs or files;
* read: ``GET /api/installation/{id}`` (available current, maximum current, charging mode, roles) and per charger
  ``GET /api/chargers/{id}/state`` (observations -2 IsOnline, 507-509 current, 513 TotalChargePower,
  553 session energy, 708 ChargeCurrentSet, 710 ChargerOperationMode, 911 firmware). Polled at most every
  ``POLL_MIN_S`` — Zaptec asks not to poll aggressively;
* control: ``POST /api/installation/{id}/update`` with ``availableCurrent`` — an **installation-wide** limit per phase
  that the Zaptec load balancer divides over all chargers of the installation. Only in "Default Charging" mode
  (``availableCurrentMode`` 0). ``null`` returns the installation to its own maximum current.

Rules on top of the documentation:

* Zaptec asks to change the available current at most once per 15 minutes. Increases follow that rule; a decrease
  (safety: the connection guard turning down) is always sent at once.
* A change of the available current that the Energy Manager did not make (app, portal, another integration) is
  reported, and from then on the Energy Manager does not raise the current against that other controller.
* A write whose transport failed is "outcome unknown" and is never repeated blindly.
"""

from __future__ import annotations

import asyncio
import math
import time
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlsplit

import httpx

from ems.core.models import Capability, Command, CommandAction, DeviceCategory, Metric
from ems.devices.base import (
    DeviceDriver,
    DeviceUnavailableError,
    DriverError,
    DriverManifest,
    TestCheck,
    TestReport,
    UnsupportedCommandError,
)
from ems.devices.registry import register_driver
from ems.integrations.generic.mapping import resolve_secret

API_URL = "https://api.zaptec.com"
ZAPTEC_DOC = ("Zaptec API — docs.zaptec.com (Solar integration with Zaptec Go and Go 2; Dynamic load balancing; "
              "Authentication; API rate limiting; State observation reference) en api.zaptec.com/swagger/v1")
OBS = {"online": -2, "i1": 507, "i2": 508, "i3": 509, "power": 513, "set_phases": 519, "session": 553,
       "current_set": 708, "op_mode": 710, "firmware": 911}
OP_MODES = {1: "geen auto aangesloten", 2: "auto aangesloten, wil laden", 3: "laadt", 5: "auto aangesloten, klaar"}
CONTROL_ROLES = 2 | 4 | 8          # UserRoles: Owner, Maintainer (service), Administrator
INCREASE_INTERVAL_S = 15 * 60      # "update AvailableCurrent no more than once every 15 minutes"
POLL_MIN_S = 30.0
PREFIX_MODEL = {**dict.fromkeys(("ZAP", "ZGB", "ZAG"), "Zaptec Go"), **dict.fromkeys(("GPN", "GPG", "GPH"), "Zaptec Go 2"),
                **dict.fromkeys(("ZCS", "ZPR", "ZCH", "ZPG"), "Zaptec Pro"),
                **dict.fromkeys(("APH", "APG", "APM"), "Zaptec Sense")}
MODES = {0: "Default Charging", 1: "Scheduled Charging", 2: "Automatic Power Management"}

HELP = {
    "login": "Inloggen bij Zaptec mislukt: e-mailadres of wachtwoord onjuist. Gebruik het account waarmee u in de "
             "Zaptec-app of het Zaptec-portal inlogt.",
    "rights": "Onvoldoende rechten bij Zaptec: voor het instellen van de laadstroom is de rol eigenaar (owner) of service "
              "van de installatie nodig. Laat de eigenaar u toegang geven in de Zaptec-app (Installaties → Toegang).",
    "offline": "Zaptec-cloud niet bereikbaar: controleer de internetverbinding. De laadpaal laadt intussen volgens zijn "
               "eigen instellingen in de Zaptec-cloud.",
    "mode": "De Zaptec-installatie staat niet in 'Default Charging'. Zet in het Zaptec-portal Settings → Power "
            "Management → Charging mode op Default Charging; anders volgt Zaptec de beschikbare stroom niet.",
    "ocpp": "Deze installatie staat in OCPP 1.6J-modus: de laadpaal wordt dan door een OCPP-server bestuurd en niet via "
            "de Zaptec-API. Gebruik de OCPP-route of zet de authenticatie in het Zaptec-portal terug.",
    "limit": "Zaptec-limiet bereikt (te veel verzoeken). Energy Manager wacht en herhaalt geen opdrachten blind.",
}


class ZaptecError(DriverError):
    def __init__(self, msg: str, kind: str = "error") -> None:
        super().__init__(msg)
        self.kind = kind


def _ci(d: dict | None, key: str, default: Any = None) -> Any:
    """Case-insensitive field (the API answers camelCase; documentation writes PascalCase)."""
    if not isinstance(d, dict):
        return default
    if key in d:
        return d[key]
    low = key.lower()
    return next((v for k, v in d.items() if k.lower() == low), default)


def allowed_api_url(url: str) -> bool:
    """Credentials only go to the official API, or to the virtual Zaptec cloud of the Testomgeving on this computer."""
    u = urlsplit(url)
    if u.scheme == "https" and u.hostname == "api.zaptec.com":
        return True
    return u.scheme == "http" and u.hostname in ("127.0.0.1", "localhost")


_TOKENS: dict[tuple[str, str], tuple[str, float]] = {}     # (api, user) -> (token, valid until) — memory only
_LOCKS: dict[tuple[str, str], asyncio.Lock] = {}


class ZaptecClient:
    def __init__(self, username: str | None, password: str | None, api_url: str = API_URL,
                 transport: httpx.AsyncBaseTransport | None = None, timeout: float = 10.0) -> None:
        if not username or not password:
            raise ZaptecError("vul het e-mailadres en wachtwoord van uw Zaptec-account in", "login")
        if not allowed_api_url(api_url):
            raise ZaptecError("onbekend API-adres: alleen https://api.zaptec.com is toegestaan", "config")
        from ems import __version__
        self.username, self._password, self.api = username, password, api_url.rstrip("/")
        self.transport, self.timeout = transport, timeout
        self.headers = {"User-Agent": f"EnergyManager/{__version__}"}
        self.blocked_until = 0.0

    def __repr__(self) -> str:                  # never show the password or token
        return f"ZaptecClient(api={self.api!r}, user=***)"

    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(base_url=self.api, timeout=self.timeout, transport=self.transport,
                                 headers=self.headers, follow_redirects=False)

    async def token(self, force: bool = False) -> str:
        key = (self.api, self.username)
        lock = _LOCKS.setdefault(key, asyncio.Lock())
        async with lock:                         # token endpoint: 1 request/s per IP — one login at a time
            tok = _TOKENS.get(key)
            if tok and not force and tok[1] > time.time():
                return tok[0]
            try:
                async with self._client() as c:
                    r = await c.post("/oauth/token", data={"grant_type": "password", "username": self.username,
                                                           "password": self._password, "scope": "openid"})
            except httpx.HTTPError as exc:
                raise ZaptecError(HELP["offline"], "offline") from exc
            if r.status_code in (400, 401):
                raise ZaptecError(HELP["login"], "login")
            if r.status_code == 429:
                raise ZaptecError("te veel inlogpogingen bij Zaptec; probeer het over enkele seconden opnieuw", "limit")
            if r.status_code >= 400:
                raise ZaptecError(f"Zaptec-login: HTTP {r.status_code}", "offline")
            data = r.json()
            token = data.get("access_token")
            if not token:
                raise ZaptecError("Zaptec-login gaf geen token", "login")
            ttl = float(data.get("expires_in") or 3600)
            _TOKENS[key] = (token, time.time() + max(30.0, ttl - 120.0))
            return token

    async def _req(self, method: str, path: str, *, write: bool = False, **kw) -> Any:
        if time.time() < self.blocked_until:
            raise ZaptecError(HELP["limit"], "limit")
        for attempt in (0, 1):
            tok = await self.token(force=attempt == 1)
            try:
                async with self._client() as c:
                    r = await c.request(method, path, headers={"Authorization": f"Bearer {tok}"}, **kw)
            except httpx.HTTPError as exc:
                if write:     # the request may have arrived: the outcome is unknown — never repeat it blindly
                    raise ZaptecError(f"Zaptec: verbinding verbroken tijdens de opdracht ({type(exc).__name__}); "
                                      "uitkomst onbekend", "unknown") from exc
                raise DeviceUnavailableError(HELP["offline"]) from exc
            if r.status_code == 401 and attempt == 0:
                continue      # token expired/revoked: log in once more; a 401 request was not carried out
            break
        if r.status_code == 401:
            raise ZaptecError(HELP["login"], "login")
        if r.status_code == 403:
            raise ZaptecError(HELP["rights"], "rights")
        if r.status_code == 404:
            raise ZaptecError("Zaptec: installatie of laadpaal niet gevonden (verwijderd, of geen toegang meer)",
                              "not_found")
        if r.status_code == 429:
            self.blocked_until = time.time() + float(r.headers.get("Retry-After") or 1)
            raise ZaptecError(HELP["limit"], "limit")
        if r.status_code >= 500:
            if write:
                raise ZaptecError(f"Zaptec: serverfout HTTP {r.status_code}; uitkomst onbekend", "unknown")
            raise DeviceUnavailableError(HELP["offline"])
        if r.status_code >= 400:
            detail = ""
            try:
                detail = str(_ci(r.json(), "title") or "")
            except ValueError:
                pass
            raise ZaptecError(f"Zaptec weigert de opdracht (HTTP {r.status_code}) {detail}".strip(), "rejected")
        return r.json() if r.content else None

    async def installations(self) -> list[dict]:
        return _ci(await self._req("GET", "/api/installation", params={"pageSize": 100}), "data", []) or []

    async def installation(self, inst_id: str) -> dict:
        return await self._req("GET", f"/api/installation/{inst_id}")

    async def chargers(self, inst_id: str) -> list[dict]:
        data = await self._req("GET", "/api/chargers", params={"InstallationId": inst_id, "pageSize": 100})
        return _ci(data, "data", []) or []

    async def state(self, charger_id: str) -> dict[int, tuple[str, str | None]]:
        rows = await self._req("GET", f"/api/chargers/{charger_id}/state") or []
        return {int(_ci(r, "stateId")): (_ci(r, "valueAsString"), _ci(r, "timestamp")) for r in rows
                if _ci(r, "stateId") is not None}

    async def set_available(self, inst_id: str, amps: float | None) -> None:
        await self._req("POST", f"/api/installation/{inst_id}/update", json={"availableCurrent": amps}, write=True)


def available_of(inst: dict) -> float | None:
    """Effective available current per phase (lowest phase); None → the installation maximum applies."""
    vals = [_ci(inst, k) for k in ("availableCurrentPhase1", "availableCurrentPhase2", "availableCurrentPhase3")]
    vals = [float(v) for v in vals if v is not None]
    a = _ci(inst, "availableCurrent")
    if a is not None:
        vals.append(float(a))
    mx = _ci(inst, "maxCurrent")
    if vals:
        return min(vals + ([float(mx)] if mx is not None else []))
    return None if mx is None else float(mx)


def model_of(device_id: str | None) -> str:
    return PREFIX_MODEL.get(str(device_id or "")[:3].upper(), "onbekend Zaptec-model")


def describe_installation(inst: dict, chargers: list[dict]) -> dict:
    roles = int(_ci(inst, "currentUserRoles") or 0)
    mode = _ci(inst, "availableCurrentMode")
    auth = _ci(inst, "authenticationType")
    return {"id": _ci(inst, "id"), "name": _ci(inst, "name"), "max_current_a": _ci(inst, "maxCurrent"),
            "available_current_a": available_of(inst), "mode": MODES.get(mode, f"onbekend ({mode})"),
            "mode_ok": mode in (0, None), "ocpp": auth == 3, "can_control": bool(roles & CONTROL_ROLES),
            "installation_wide": len(chargers) > 1,
            "chargers": [{"id": _ci(c, "id"), "name": _ci(c, "name"), "serial": _ci(c, "deviceId"),
                          "model": model_of(_ci(c, "deviceId")), "online": _ci(c, "isOnline"),
                          "state": OP_MODES.get(_ci(c, "operatingMode"), "onbekend")} for c in chargers]}


@register_driver
class ZaptecCloudDriver(DeviceDriver):
    manifest = DriverManifest(
        driver_id="zaptec.cloud",
        display_name="Zaptec Go / Go 2 — officiële Zaptec-API (internet)",
        vendor="Zaptec",
        categories=(DeviceCategory.EV_CHARGER,),
        capabilities=frozenset({Capability.READ_EV_POWER, Capability.READ_EV_CONNECTED, Capability.CONTROL_EV_CURRENT}),
        connection_types=("cloud",),
        models=("Zaptec Go", "Zaptec Go 2"),
        documentation=ZAPTEC_DOC,
        write_capable=True,
        notes="Rechtstreeks via de Zaptec-cloud: Zaptec-account met rol eigenaar of service nodig, internet vereist. "
              "De laadstroom geldt voor de hele Zaptec-installatie (alle laadpalen samen). Installatie moet in "
              "'Default Charging' staan. Verhogen hoogstens eens per 15 minuten; verlagen direct.",
        connection_schema={
            "username": {"type": "string", "default": "", "label_nl": "E-mailadres Zaptec-account"},
            "password": {"type": "string", "default": "", "label_nl": "Wachtwoord Zaptec-account", "secret": True},
            "installation_id": {"type": "string", "default": "", "level": "advanced", "required": True,
                                "label_nl": "Installatie-ID (wordt ingevuld door ‘Inloggen en installaties ophalen’)"},
            "charger_id": {"type": "string", "default": "", "level": "advanced",
                           "label_nl": "Laadpaal-ID (wordt ingevuld door de keuze uit de lijst)"},
            "release_current_a": {"type": "number", "default": None, "level": "advanced",
                                  "label_nl": "Stroom bij teruggeven van de regeling (leeg = maximum van de installatie)"},
            "api_url": {"type": "string", "default": API_URL, "level": "advanced", "label_nl": "API-adres"},
        },
    )
    transport: httpx.AsyncBaseTransport | None = None     # tests: simulator transport

    def __init__(self, config, context) -> None:
        super().__init__(config, context)
        c = config.connection
        self.inst_id = str(c.get("installation_id") or "")
        self.charger_id = str(c.get("charger_id") or "")
        self._client: ZaptecClient | None = None
        self._cache: tuple[float, dict] | None = None
        self.inst: dict = {}
        self.chargers: list[dict] = []
        self.states: dict[str, dict[int, tuple[str, str | None]]] = {}
        self.last_written: tuple[float | None, float] | None = None    # (amps, monotonic time)
        self.last_increase: float | None = None
        self.foreign: tuple[float | None, float] | None = None         # change by another controller
        self.diag: dict[str, Any] = {}

    # ------------------------------------------------------------------ plumbing
    @property
    def client(self) -> ZaptecClient:
        if self._client is None:
            c = self.config.connection
            self._client = ZaptecClient(str(c.get("username") or ""), resolve_secret(c.get("password"),
                                        self.context.secrets), str(c.get("api_url") or API_URL),
                                        transport=self.transport)
        return self._client

    def write_documented(self) -> bool:
        return bool(self.inst_id)

    def hardware_verified(self) -> bool:
        return False

    def documentation_ref(self) -> str:
        return ZAPTEC_DOC

    def simulated_target(self) -> bool:
        host = urlsplit(str(self.config.connection.get("api_url") or API_URL)).hostname
        return host in ("127.0.0.1", "localhost") and getattr(self.context.simulator, "lab", None) is not None

    @classmethod
    def identity_of(cls, config) -> str | None:
        """One Zaptec installation = one controllable limit, whichever device entry reaches it."""
        inst = str((config.connection or {}).get("installation_id") or "")
        return f"zaptec:installation:{inst}" if inst else None

    def physical_identity(self) -> str | None:
        return self.identity_of(self.config)

    async def connect(self) -> None:
        if not self.inst_id:
            raise ZaptecError("kies eerst een Zaptec-installatie", "config")
        await self._refresh(force=True)

    async def _refresh(self, force: bool = False) -> None:
        now = time.monotonic()
        if not force and self._cache and now - self._cache[0] < POLL_MIN_S:
            return
        self.inst = await self.client.installation(self.inst_id)
        self.chargers = await self.client.chargers(self.inst_id)
        ids = [str(_ci(c, "id")) for c in self.chargers]
        self.states = {cid: await self.client.state(cid) for cid in ids}
        self._cache = (now, {})
        self._watch_foreign(now)

    def _watch_foreign(self, now: float) -> None:
        if self.last_written is None:
            return
        mine, at = self.last_written
        actual = available_of(self.inst)
        mx = _ci(self.inst, "maxCurrent")
        mine_eff = float(mx) if mine is None and mx is not None else mine
        if actual is not None and mine_eff is not None and abs(actual - mine_eff) > 0.5 and now - at > 10:
            if self.foreign is None or self.foreign[0] != actual:
                self.foreign = (actual, now)
                self.diag["foreign"] = (f"de beschikbare stroom is buiten Energy Manager om gewijzigd naar {actual:g} A "
                                        "(Zaptec-app, portal of een andere regeling)")

    def _obs(self, cid: str, key: str) -> str | None:
        v = self.states.get(cid, {}).get(OBS[key])
        return None if v is None else v[0]

    @staticmethod
    def _num(v: str | None) -> float | None:
        try:
            return None if v is None else float(v)
        except ValueError:
            return None

    # ------------------------------------------------------------------ read
    async def read(self) -> dict[Metric, Any]:
        await self._refresh()
        ids = [str(_ci(c, "id")) for c in self.chargers]
        online = [cid for cid in ids if self._obs(cid, "online") == "1"]
        if not online:
            raise DeviceUnavailableError("laadpaal offline bij Zaptec: hij laadt met zijn eigen offline-instelling")
        modes = {cid: self._num(self._obs(cid, "op_mode")) for cid in online}
        power = sum(self._num(self._obs(cid, "power")) or 0.0 for cid in online)
        out: dict[Metric, Any] = {Metric.EV_POWER_W: power,
                                  Metric.EV_CONNECTED: any(m in (2, 3, 5) for m in modes.values())}
        lim = available_of(self.inst)
        if lim is not None:
            out[Metric.EV_CURRENT_LIMIT_A] = lim
        mine = self.charger_id if self.charger_id in online else (online[0] if len(online) == 1 else None)
        if mine and (s := self._num(self._obs(mine, "session"))) is not None:
            out[Metric.EV_SESSION_ENERGY_KWH] = s
        self.diag.update(installation=_ci(self.inst, "name"), mode=MODES.get(_ci(self.inst, "availableCurrentMode")),
                         max_current_a=_ci(self.inst, "maxCurrent"), installation_wide=len(ids) > 1,
                         chargers={cid: {"state": OP_MODES.get(int(modes.get(cid) or 0), "offline"),
                                         "allocated_a": self._num(self._obs(cid, "current_set")),
                                         "firmware": self._obs(cid, "firmware")} for cid in ids})
        return out

    async def read_setting(self, action: CommandAction) -> tuple[Any, Any] | None:
        """The available current as the Zaptec cloud reports it for the installation (fresh, not cached)."""
        if action != CommandAction.EV_CURRENT:
            return None
        self.inst = await self.client.installation(self.inst_id)
        return available_of(self.inst), None

    # ------------------------------------------------------------------ control
    def _check_controllable(self) -> None:
        if _ci(self.inst, "authenticationType") == 3:
            raise ZaptecError(HELP["ocpp"], "ocpp")
        if _ci(self.inst, "availableCurrentMode") not in (0, None):
            raise ZaptecError(HELP["mode"], "mode")
        roles = _ci(self.inst, "currentUserRoles")
        if roles is not None and not int(roles) & CONTROL_ROLES:
            raise ZaptecError(HELP["rights"], "rights")

    async def apply(self, command: Command) -> None:
        if command.action != CommandAction.EV_CURRENT:
            raise UnsupportedCommandError(f"Zaptec-API: {command.action.value} wordt niet ondersteund")
        self.inst = await self.client.installation(self.inst_id)     # fresh: mode, roles, present limit
        self._watch_foreign(time.monotonic())
        self._check_controllable()
        mx = _ci(self.inst, "maxCurrent")
        amps = max(0.0, float(math.floor(float(command.value or 0))))
        target: float | None = amps
        if mx is not None and amps >= float(mx):
            target = None            # documented: null → the installation's own maximum current
            amps = float(mx)
        present = available_of(self.inst)
        now = time.monotonic()
        increase = present is None or amps > present + 0.01
        if increase:
            if self.foreign is not None and now - self.foreign[1] < INCREASE_INTERVAL_S:
                raise ZaptecError("verhoging geweigerd: " + self.diag.get("foreign", "andere regelaar actief") +
                                  ". Energy Manager verhoogt niet tegen een andere regelaar in; verlagen blijft mogelijk.",
                                  "foreign")
            if self.last_increase is not None and now - self.last_increase < INCREASE_INTERVAL_S:
                wait = INCREASE_INTERVAL_S - (now - self.last_increase)
                at = datetime.fromtimestamp(time.time() + wait, UTC).astimezone().strftime("%H:%M")
                raise ZaptecError(f"verhoging naar {amps:g} A uitgesteld tot {at}: Zaptec vraagt de beschikbare stroom "
                                  "hoogstens eens per 15 minuten te wijzigen (verlagen gaat altijd direct)", "deferred")
        elif present is not None and abs(amps - present) < 0.01:
            self.last_written = (target, now)
            return
        await self.client.set_available(self.inst_id, target)
        self.last_written = (target, now)
        self._cache = None
        if increase:
            self.last_increase = now
        if self.foreign is not None and not increase:
            self.foreign = None
            self.diag.pop("foreign", None)

    async def release_control(self) -> None:
        rel = self.config.connection.get("release_current_a")
        try:
            await self.client.set_available(self.inst_id, None if rel in (None, "") else float(rel))
        finally:
            self.last_written = None
            self._cache = None

    # ------------------------------------------------------------------ wizard test
    async def self_test(self) -> TestReport:
        report = TestReport(self.device_id, self.manifest.driver_id, reachable=False)
        try:
            await self.client.token()
            report.checks.append(TestCheck("login", "ingelogd bij Zaptec", True))
            await self._refresh(force=True)
            values = await self.read()
        except ZaptecError as exc:
            report.checks.append(TestCheck("reachable", "Zaptec-installatie bereikbaar", False, str(exc)))
            return report
        except DriverError as exc:
            report.checks.append(TestCheck("reachable", "Zaptec-installatie bereikbaar", False, str(exc)))
            return report
        report.reachable = True
        report.sample = {str(k): v for k, v in values.items()}
        d = describe_installation(self.inst, self.chargers)
        report.checks.append(TestCheck("reachable", "Zaptec-installatie bereikbaar", True,
                                       f"{d['name']}: {len(d['chargers'])} laadpaal/-palen"))
        report.checks.append(TestCheck(Capability.READ_EV_POWER.value, "laadvermogen uitleesbaar",
                                       Metric.EV_POWER_W in values, f"{values.get(Metric.EV_POWER_W, '-')} W"))
        report.checks.append(TestCheck(Capability.READ_EV_CONNECTED.value, "auto aangesloten uitleesbaar",
                                       Metric.EV_CONNECTED in values))
        problems = []
        if d["ocpp"]:
            problems.append(HELP["ocpp"])
        if not d["mode_ok"]:
            problems.append(HELP["mode"])
        if not d["can_control"]:
            problems.append(HELP["rights"])
        report.checks.append(TestCheck(Capability.CONTROL_EV_CURRENT.value, "laadstroomregeling beschikbaar",
                                       not problems, " ".join(problems) or
                                       f"beschikbare stroom nu {d['available_current_a']} A, maximum "
                                       f"{d['max_current_a']} A per fase"))
        if d["installation_wide"]:
            report.checks.append(TestCheck("installation_wide", "limiet geldt voor de hele installatie", True,
                                           f"{len(d['chargers'])} laadpalen delen de ingestelde stroom"))
        for ch in d["chargers"]:
            fw = (self.diag.get("chargers", {}).get(ch["id"]) or {}).get("firmware")
            report.checks.append(TestCheck(f"charger:{ch['id']}", f"{ch['name']} ({ch['model']})", bool(ch["online"]),
                                           f"{ch['state']}; firmware {fw or 'onbekend'}"))
        report.checks.append(TestCheck("internet", "internet nodig", True,
                                       "zonder internet volgt de laadpaal de laatst ingestelde stroom in de Zaptec-cloud"))
        return report
