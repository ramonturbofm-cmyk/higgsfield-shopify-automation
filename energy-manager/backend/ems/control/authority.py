"""One authoritative answer to "may this command run on this device, and what happens if it does?"

* :class:`ControlState` — the single control state of a device (audit P0-04). Every screen shows this
  value; nothing derives its own.
* :func:`can_execute` — central per-action check used by manual overrides, automations and the
  ``/devices/{id}/actions`` endpoint (audit P0-02/P0-03). It checks capability (type schema ∩ driver),
  value range against the device's own limits, user role, and the control state. It says whether the
  command would really reach the device or only be shown as "EMS zou …".
* :class:`ConfirmationTracker` — after a command is sent, compares the next measurements with what
  was asked: confirmed / unconfirmed / no_feedback (audit P0-04: desired → validated → sent →
  confirmed → measured).
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta
from enum import StrEnum
from typing import Any

from ems.core.models import ACTION_CAPABILITY, Command, CommandAction, Metric
from ems.devices.capabilities import ACTION_LABELS, check_value, type_capabilities, value_spec
from ems.devices.manager import is_virtual


class ControlState(StrEnum):
    READ_ONLY = "read_only"
    SHADOW = "shadow"
    LIMITED_CONTROL = "limited_control"
    FULL_CONTROL = "full_control"
    MANUAL_OVERRIDE = "manual_override"
    SAFE_MODE = "safe_mode"
    OFFLINE = "offline"
    ERROR = "error"


STATE_LABELS = {
    ControlState.READ_ONLY: "Alleen lezen — het EMS stuurt niets",
    ControlState.SHADOW: "Schaduwmodus — het EMS laat zien wat het zou doen, maar stuurt niets",
    ControlState.LIMITED_CONTROL: "Beperkte regeling — het EMS stuurt met begrensd vermogen",
    ControlState.FULL_CONTROL: "Volledige regeling — het EMS stuurt dit apparaat",
    ControlState.MANUAL_OVERRIDE: "Handmatige bediening actief",
    ControlState.SAFE_MODE: "Veilige stand — apparaat op eigen regeling (EMS-fallback)",
    ControlState.OFFLINE: "Niet verbonden",
    ControlState.ERROR: "Fout — apparaat of driver werkt niet",
}

# States in which a command really reaches the device (subject to the gate mode).
EXECUTING = {ControlState.LIMITED_CONTROL, ControlState.FULL_CONTROL, ControlState.MANUAL_OVERRIDE}

LEVEL_STATE = {"connection_test": ControlState.READ_ONLY, "read_only": ControlState.READ_ONLY,
               "shadow": ControlState.SHADOW, "limited": ControlState.LIMITED_CONTROL,
               "full": ControlState.FULL_CONTROL}


def control_state(md, *, failsafe: bool = False, override_active: bool = False) -> ControlState:
    """The control state of a managed device. Order matters: hardware problems first, then the
    system fallback, then commissioning level, with a manual override on top of a writable level."""
    if md is None or md.driver is None:
        return ControlState.ERROR
    if not md.connected:
        return ControlState.OFFLINE if md.error is None or md.last_ok is not None else ControlState.ERROR
    level = LEVEL_STATE.get(md.config.control_level, ControlState.READ_ONLY)
    if not any(c.value.startswith("control_") for c in md.driver.device_capabilities()):
        return ControlState.READ_ONLY
    if failsafe and level in EXECUTING:
        return ControlState.SAFE_MODE
    if override_active and level in EXECUTING:
        return ControlState.MANUAL_OVERRIDE
    return level


@dataclass
class ExecCheck:
    allowed: bool                    # accepted (it will run, or be shown as "EMS zou …")
    executes: bool                   # really sent to the device
    action: str
    value: Any = None                # normalised value
    state: str = ""
    reasons: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return asdict(self)


def can_execute(md, command: Command, user, state: ControlState, *, config=None,
                gate_mode: str = "live") -> ExecCheck:
    """Central validation of one command for one device (manual override, automation, UI)."""
    reasons: list[str] = []
    action = command.action
    out = ExecCheck(False, False, action.value, command.value, state.value, reasons)
    if user is not None and not user.can("operator"):
        reasons.append("uw rol mag geen apparaten bedienen (minimaal operator)")
        return out
    if md is None or md.driver is None:
        reasons.append("apparaat of driver niet beschikbaar")
        return out
    cat = md.config.category
    cap = ACTION_CAPABILITY[action]
    if cap not in type_capabilities(cat):
        reasons.append(f"'{ACTION_LABELS.get(action, action.value)}' bestaat niet voor dit apparaattype")
        return out
    if cap not in md.driver.device_capabilities():
        reasons.append(f"dit apparaat ondersteunt '{ACTION_LABELS.get(action, action.value)}' niet")
        return out
    spec = value_spec(action, cat, md.config.params, config)
    value, err = check_value(spec, command.value)
    if err:
        reasons.append(err)
        return out
    out.value = value
    if state in (ControlState.OFFLINE, ControlState.ERROR):
        reasons.append("apparaat niet verbonden — opdracht kan niet worden uitgevoerd")
        return out
    out.allowed = True
    if state == ControlState.SAFE_MODE:
        reasons.append("EMS-fallback actief: apparaten staan op eigen regeling; de opdracht wordt pas "
                       "uitgevoerd als de netmeting weer betrouwbaar is")
    elif state in (ControlState.READ_ONLY, ControlState.SHADOW):
        reasons.append("apparaat staat op " + ("alleen lezen" if state == ControlState.READ_ONLY else
                                               "schaduwmodus") + ": wordt alleen getoond als 'EMS zou …', "
                       "niet uitgevoerd")
    elif gate_mode == "dry_run":
        reasons.append("EMS staat in DRY RUN: niets wordt uitgevoerd")
    elif gate_mode == "simulation" and not is_virtual(md.driver):
        reasons.append("simulatiemodus: echte apparatuur wordt niet aangestuurd")
    else:
        out.executes = True
        if state == ControlState.LIMITED_CONTROL:
            reasons.append(f"beperkte regeling: maximaal {md.config.limited_fraction:.0%} van het gevraagde")
    return out


# ------------------------------------------------------------- confirmation
@dataclass
class Execution:
    device_id: str
    desired: dict | None = None      # what the controller / user asked
    validated: dict | None = None    # after limits, safety and commissioning
    sent: dict | None = None         # what was written, and when
    measured: dict | None = None     # relevant reading after the write
    status: str = "idle"             # idle | shadow | rejected | sent | confirmed | unconfirmed | no_feedback
    detail: str = ""
    # Kept apart on purpose: a confirmed setting is not proof that anything physically happened.
    setting: dict | None = None      # {status: confirmed|pending|no_feedback, value, detail} — device readback
    effect: dict | None = None       # {status: seen|not_seen|not_applicable|no_measurement, value, detail}

    def to_dict(self) -> dict:
        return asdict(self)


def _cmd(c: Command, ts: datetime | None = None) -> dict:
    d = {"action": c.action.value, "value": c.value, "description": c.describe_nl()}
    if ts is not None:
        d["ts"] = ts.isoformat()
    return d


# Setting as the device reports it back, per action: (metric, tolerance or None for exact match).
_SETTING = {
    CommandAction.EV_CURRENT: (Metric.EV_CURRENT_LIMIT_A, 0.99),
    CommandAction.BATTERY_AUTO: (Metric.BATTERY_MODE, None), CommandAction.BATTERY_STANDBY: (Metric.BATTERY_MODE, None),
    CommandAction.HP_MODE: (Metric.HP_MODE, None), CommandAction.TEMP_SETPOINT: (Metric.HP_SETPOINT_C, 0.3),
    CommandAction.PV_LIMIT: (Metric.PV_LIMIT_W, None), CommandAction.SWITCH: (Metric.SWITCH_ON, None),
    CommandAction.BATTERY_SOC_LIMIT: (Metric.BATTERY_MAX_SOC_PCT, 0.99),
}


def _setting(cmd: Command, values: dict) -> dict:
    a, v = cmd.action, cmd.value
    spec = _SETTING.get(a)
    if spec is None:
        return {"status": "no_feedback", "value": None, "detail": "apparaat meldt deze instelling niet terug"}
    metric, tol = spec
    got = values.get(metric)
    if got is None:
        return {"status": "no_feedback", "value": None, "detail": "apparaat meldt deze instelling niet terug"}
    if a in (CommandAction.BATTERY_AUTO, CommandAction.BATTERY_STANDBY):
        want: Any = "auto" if a == CommandAction.BATTERY_AUTO else "standby"
    elif a == CommandAction.SWITCH:
        want, got = v == "on", bool(got)
    else:
        want = v
    if a == CommandAction.PV_LIMIT:
        ok = (v is None and got is None) or (v is not None and abs(float(got) - float(v)) <= max(50.0, float(v) * 0.02))
    elif tol is not None:
        ok = abs(float(got) - float(want)) <= tol
    else:
        ok = str(got) == str(want) if not isinstance(want, bool) else got == want
    return {"status": "confirmed" if ok else "pending", "value": got,
            "detail": f"apparaat meldt {got}" + ("" if ok else f" (gevraagd {v})")}


def _effect(cmd: Command, values: dict) -> dict:
    """Is the change physically visible in the measurement?"""
    a, v = cmd.action, cmd.value
    get = values.get
    na = {"status": "not_applicable", "value": None}
    if a in (CommandAction.BATTERY_CHARGE, CommandAction.BATTERY_DISCHARGE):
        p = get(Metric.BATTERY_POWER_W)
        if p is None:
            return {"status": "no_measurement", "value": None, "detail": "geen batterijvermogen gemeten"}
        want = float(v or 0) * (1 if a == CommandAction.BATTERY_CHARGE else -1)
        ok = abs(want) < 50 or (p * want > 0 and abs(p) >= 0.5 * abs(want))
        return {"status": "seen" if ok else "not_seen", "value": p, "detail": f"gemeten {p:.0f} W"}
    if a == CommandAction.BATTERY_STANDBY:
        p = get(Metric.BATTERY_POWER_W)
        if p is None:
            return {"status": "no_measurement", "value": None, "detail": "geen batterijvermogen gemeten"}
        return {"status": "seen" if abs(p) < 100 else "not_seen", "value": p, "detail": f"gemeten {p:.0f} W"}
    if a == CommandAction.EV_CURRENT:
        p = get(Metric.EV_POWER_W)
        if p is None:
            return {"status": "no_measurement", "value": None, "detail": "laadpaal meldt geen laadvermogen"}
        amps = float(v or 0)
        if amps <= 0:
            return {"status": "seen" if p < 100 else "not_seen", "value": p, "detail": f"gemeten {p:.0f} W"}
        if p < 100:
            return {"status": "not_seen", "value": p,
                    "detail": f"gemeten {p:.0f} W — de auto neemt (nog) geen stroom af"}
        return {"status": "seen", "value": p, "detail": f"gemeten {p:.0f} W"}
    if a == CommandAction.PV_LIMIT:
        p = get(Metric.PV_POWER_W)
        if v is None:
            return {**na, "detail": "begrenzing opgeheven"}
        if p is None:
            return {"status": "no_measurement", "value": None, "detail": "omvormer meldt geen vermogen"}
        ok = p <= float(v) * 1.05 + 50
        return {"status": "seen" if ok else "not_seen", "value": p,
                "detail": f"gemeten {p:.0f} W" + ("" if ok else f" — boven de limiet van {float(v):.0f} W")}
    if a == CommandAction.SWITCH:
        p = get(Metric.LOAD_POWER_W)
        if p is None:
            return {"status": "no_measurement", "value": None, "detail": "geen vermogensmeting"}
        ok = (p > 20) if v == "on" else (p < 20)
        return {"status": "seen" if ok else "not_seen", "value": p, "detail": f"gemeten {p:.0f} W"}
    if a in (CommandAction.HP_MODE, CommandAction.TEMP_SETPOINT):
        return {**na, "detail": "de warmtepomp/boiler bepaalt zelf wanneer de compressor draait"}
    return {**na, "detail": ""}


def _confirm(cmd: Command, values: dict) -> tuple[str | None, dict | None, str, dict, dict]:
    """(status or None if not yet decidable, measured, detail, setting, effect) for a sent command."""
    setting, effect = _setting(cmd, values), _effect(cmd, values)
    measured = {"setting": setting.get("value"), "effect": effect.get("value")}
    if setting["status"] == "confirmed":
        return "confirmed", measured, setting["detail"], setting, effect
    if setting["status"] == "no_feedback":
        if effect["status"] == "seen":
            return "confirmed", measured, effect.get("detail", ""), setting, effect
        if effect["status"] in ("not_applicable", "no_measurement"):
            return "no_feedback", measured, f"{setting['detail']}; {effect.get('detail', '')}".strip("; "), \
                setting, effect
        return None, measured, effect.get("detail", ""), setting, effect
    return None, measured, setting["detail"], setting, effect


class ConfirmationTracker:
    """Per device and command group: desired → validated → sent → confirmed/unconfirmed."""

    def __init__(self, timeout_s: float = 90.0) -> None:
        self.timeout = timedelta(seconds=timeout_s)
        self._x: dict[tuple[str, str], Execution] = {}
        self._sent_at: dict[tuple[str, str], datetime] = {}

    def record(self, desired: Command, validated: Command, outcome: str, now: datetime,
               error: str | None = None) -> None:
        key = validated.group_key
        x = self._x.setdefault(key, Execution(validated.device_id))
        x.desired, x.validated = _cmd(desired), _cmd(validated)
        if outcome in ("sent",):
            x.sent, x.status, x.detail, x.measured = _cmd(validated, now), "sent", "wacht op terugmelding", None
            self._sent_at[key] = now
        elif outcome == "refreshed":
            pass                                  # keep the confirmation of the original write
        elif outcome in ("shadow", "not_commissioned", "dry_run", "blocked"):
            x.sent, x.status, x.detail = None, "shadow", error or "niet uitgevoerd"
            self._sent_at.pop(key, None)
        elif outcome in ("rejected", "failed"):
            x.status, x.detail = outcome, error or ""
            self._sent_at.pop(key, None)

    def evaluate(self, values_by_device: dict[str, dict], now: datetime) -> None:
        # Setting and physical effect keep being updated while the command is active (a car can start later).
        for key, x in self._x.items():
            if x.sent is None or key in self._sent_at:
                continue
            cmd = Command(x.device_id, CommandAction(x.sent["action"]), x.sent["value"])
            _st, x.measured, _d, x.setting, x.effect = _confirm(cmd, values_by_device.get(x.device_id, {}))
        for key, at in list(self._sent_at.items()):
            x = self._x[key]
            cmd = Command(x.device_id, CommandAction(x.sent["action"]), x.sent["value"])
            status, measured, detail, x.setting, x.effect = _confirm(cmd, values_by_device.get(x.device_id, {}))
            x.measured, x.detail = measured, detail
            if status is not None:
                x.status = status
                del self._sent_at[key]
            elif now - at > self.timeout:
                x.status, x.detail = "unconfirmed", f"apparaat reageert niet zoals gevraagd ({detail})"
                del self._sent_at[key]

    def active(self) -> list[dict]:
        """Commands that were sent, with their four separate states (for the dashboard)."""
        return [x.to_dict() for x in self._x.values() if x.sent is not None]

    def for_device(self, device_id: str) -> list[dict]:
        return [x.to_dict() for (d, _), x in self._x.items() if d == device_id]

    def clear(self, device_id: str) -> None:
        for k in [k for k in self._x if k[0] == device_id]:
            self._x.pop(k, None)
            self._sent_at.pop(k, None)
