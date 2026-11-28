"""Commissioning write test: proof that the device itself carried out a write.

For every control function of the device:

1. read the current setting **from the device** (``driver.read_setting``);
2. write a documented, reversible change inside the safe limits (load-reducing where possible; a change that adds
   load must first pass the connection guard);
3. read back until the device reports the new setting — a newer device timestamp is required when the device
   gives one (Home Assistant ``last_updated``);
4. restore the previous setting and read that back too.

Outcomes are kept apart: ``confirmed``, ``no_feedback`` (the function cannot be read back: evidence missing),
``not_confirmed`` (written, the device keeps reporting the old setting), ``stale_feedback`` (only old reports),
``rejected`` (the device/driver refused), ``timeout`` (result unknown — **never** re-sent blindly; the device is
read to see what happened), ``restore_failed`` (the change worked, the previous setting did not come back),
``no_room`` (the change would add load and the connection has no room), ``blocked`` (simulation mode, real device).

A successful HTTP call, a local variable or a read without a write is never counted as proof.
"""

from __future__ import annotations

import asyncio
import time
from datetime import UTC, datetime
from typing import Any

from ems.core.models import ACTION_CAPABILITY, Capability, Command, CommandAction
from ems.devices.base import DriverError, UnsupportedCommandError

WRITE_TIMEOUT_S = 15.0
READ_TIMEOUT_S = 15.0
READBACK_WINDOW_S = 10.0
POLL_S = 0.5

OUTCOME_LABELS = {
    "confirmed": "bevestigd door het apparaat",
    "no_feedback": "geen terugmelding mogelijk — niet bewezen",
    "not_confirmed": "geschreven, maar het apparaat meldt de nieuwe instelling niet",
    "stale_feedback": "alleen verouderde terugmeldingen",
    "rejected": "opdracht geweigerd",
    "timeout": "time-out — uitkomst onbekend (niet herhaald)",
    "restore_failed": "wijziging bevestigd, herstel van de vorige instelling mislukt",
    "no_room": "wijziging zou verbruik toevoegen; geen ruimte op de aansluiting",
    "blocked": "simulatiemodus: echt apparaat wordt niet beschreven",
    "skipped": "niet getest",
}
_ORDER = (CommandAction.BATTERY_STANDBY, CommandAction.HP_MODE, CommandAction.TEMP_SETPOINT, CommandAction.EV_CURRENT,
          CommandAction.SWITCH, CommandAction.PV_LIMIT)


def _same(a: Any, b: Any) -> bool:
    if isinstance(a, (int, float)) and isinstance(b, (int, float)) and not isinstance(a, bool):
        return abs(float(a) - float(b)) <= max(0.1, abs(float(b)) * 0.01)
    if isinstance(a, bool) or isinstance(b, bool):
        return ("on" if a is True else "off" if a is False else a) == ("on" if b is True else "off" if b is False else b)
    return a == b


def plan(action: CommandAction, current: Any, params: dict, modes: list[str] | None) -> tuple[Command | None, str]:
    """(change, restore_value) — a reversible change for ``action`` from ``current``."""
    if action == CommandAction.BATTERY_STANDBY:
        if current == "auto":
            return Command("", CommandAction.BATTERY_STANDBY, None), "auto"
        if current == "standby":
            return Command("", CommandAction.BATTERY_AUTO, None), "standby"
        return None, current        # charging/discharging on command: no harmless reversible step
    if action == CommandAction.HP_MODE:
        allowed = modes or ["normal", "boost", "eco"]
        if current != "normal":
            return Command("", CommandAction.HP_MODE, "normal"), current
        to = "eco" if "eco" in allowed else ("boost" if "boost" in allowed else None)
        return (Command("", CommandAction.HP_MODE, to) if to else None), current
    if action == CommandAction.TEMP_SETPOINT and current is not None:
        lo, hi = float(params.get("setpoint_min_c", 15)), float(params.get("setpoint_max_c", 25))
        to = float(current) - 0.5 if float(current) - 0.5 >= lo else float(current) + 0.5
        return (Command("", CommandAction.TEMP_SETPOINT, to) if lo <= to <= hi else None), current
    if action == CommandAction.EV_CURRENT and current is not None:
        lo = float(params.get("min_current_a", 6))
        hi = min(float(x) for x in (params.get("max_current_a", 16), params.get("rated_current_a", 16)))
        cur = float(current)
        if cur > hi:                    # device limit above the configured maximum: step down to the maximum
            to = hi
        else:
            to = cur - 1 if cur - 1 >= lo else (lo if cur < lo else cur + 1)
        return (Command("", CommandAction.EV_CURRENT, to) if lo <= to <= hi else None), cur
    if action == CommandAction.SWITCH and current in ("on", "off"):
        return Command("", CommandAction.SWITCH, "off" if current == "on" else "on"), current
    if action == CommandAction.PV_LIMIT:
        peak = params.get("peak_power_kw") or (params.get("sim") or {}).get("peak_power_kw")
        if not peak:
            return None, current
        return Command("", CommandAction.PV_LIMIT, float(peak) * 1000), current
    return None, current


def _restore_command(device: str, action: CommandAction, change: Command, previous: Any) -> Command:
    if change.action in (CommandAction.BATTERY_STANDBY, CommandAction.BATTERY_AUTO):
        return Command(device, CommandAction.BATTERY_AUTO if previous == "auto" else CommandAction.BATTERY_STANDBY, None)
    if action == CommandAction.PV_LIMIT:
        return Command(device, CommandAction.PV_LIMIT, previous)
    return Command(device, change.action, previous)


async def _readback(driver, action: CommandAction, expected: Any, since: datetime,
                    window_s: float, require_fresh: bool = True) -> tuple[str, Any]:
    deadline = time.monotonic() + window_s
    last, stale = None, False
    while True:
        try:
            got = await asyncio.wait_for(driver.read_setting(action), READ_TIMEOUT_S)
        except (TimeoutError, DriverError) as exc:
            got, last = None, f"lezen mislukt: {exc}"
        if got is not None:
            value, ts = got
            last = value
            if _same(value, expected):
                if ts is None or ts >= since or not require_fresh:
                    return "confirmed", value
                stale = True            # the new value, but reported with a timestamp from before the write
        if time.monotonic() >= deadline:
            return ("stale_feedback" if stale else "not_confirmed"), last
        await asyncio.sleep(POLL_S)


async def test_function(rt, device_id: str, action: CommandAction, *, window_s: float | None = None) -> dict:
    window_s = READBACK_WINDOW_S if window_s is None else window_s
    md = rt.devices.devices[device_id]
    drv = md.driver
    probe_action = CommandAction.BATTERY_AUTO if action == CommandAction.BATTERY_STANDBY else action
    step: list[dict] = []
    res: dict[str, Any] = {"action": action.value, "steps": step}

    def done(outcome: str, detail: str = "") -> dict:
        res.update(outcome=outcome, ok=outcome == "confirmed", label=OUTCOME_LABELS[outcome], detail=detail)
        return res

    try:
        got = await asyncio.wait_for(drv.read_setting(probe_action), READ_TIMEOUT_S)
    except Exception as exc:   # noqa: BLE001
        return done("no_feedback", f"huidige instelling niet leesbaar: {exc}")
    if got is None:
        return done("no_feedback", "deze koppeling kan de instelling niet teruglezen")
    current = got[0]
    step.append({"step": "lezen", "ok": True, "value": current})
    params = md.config.params
    modes = rt.engine._modes().get(device_id) if hasattr(rt.engine, "_modes") else None
    change, previous = plan(action, current, params, modes)
    if change is None:
        return done("skipped", f"geen omkeerbare wijziging mogelijk vanaf {current!r}")
    change = Command(device_id, change.action, change.value)
    gate = rt.engine.gate
    if gate.mode.value == "simulation" and not rt.devices.is_simulated(device_id):
        return done("blocked")
    if gate.mode.value == "dry_run":
        return done("blocked", "DRY RUN")
    now = rt.now()
    guard = getattr(rt.engine, "guard", None)
    lowers = change.action == CommandAction.EV_CURRENT and current is not None and float(change.value) <= float(current)
    if guard is not None and not lowers and rt.config.device(device_id).driver != "node.remote":
        from ems.control.phase_guard import GuardRejected
        try:
            checked, _ = guard.check(change, now, float(params.get("min_current_a", 6)))
        except GuardRejected as exc:
            return done("no_room", str(exc))
        if checked != change:
            return done("no_room", "de verbindingsbewaking zou de wijziging aanpassen")
    expected = change.value if change.action not in (CommandAction.BATTERY_STANDBY, CommandAction.BATTERY_AUTO) else (
        "standby" if change.action == CommandAction.BATTERY_STANDBY else "auto")
    since = datetime.now(UTC)
    try:
        await asyncio.wait_for(drv.apply(change), WRITE_TIMEOUT_S)
        step.append({"step": "schrijven", "ok": True, "value": expected})
    except TimeoutError:
        step.append({"step": "schrijven", "ok": False, "detail": "time-out"})
        outcome, seen = await _readback(drv, probe_action, expected, since, window_s)
        step.append({"step": "terugmelding na time-out", "ok": outcome == "confirmed", "value": seen})
        if outcome != "confirmed":
            return done("timeout", f"uitkomst onbekend; apparaat meldt {seen!r}; niet opnieuw verzonden")
    except (UnsupportedCommandError, DriverError) as exc:
        msg = str(exc)
        if "onbekend" in msg:          # transport says: result unknown
            step.append({"step": "schrijven", "ok": False, "detail": msg})
            return done("timeout", msg + " — niet opnieuw verzonden")
        step.append({"step": "schrijven", "ok": False, "detail": msg})
        return done("rejected", msg)
    outcome, seen = await _readback(drv, probe_action, expected, since, window_s)
    step.append({"step": "terugmelding", "ok": outcome == "confirmed", "value": seen})
    restore = _restore_command(device_id, action, change, previous)
    since2 = datetime.now(UTC)
    restore_expected = previous
    try:
        await asyncio.wait_for(drv.apply(restore), WRITE_TIMEOUT_S)
        # After a change that never happened the device still shows the old value: no fresh report needed.
        r_outcome, r_seen = await _readback(drv, probe_action, restore_expected, since2, window_s,
                                            require_fresh=outcome == "confirmed")
    except Exception as exc:   # noqa: BLE001
        r_outcome, r_seen = "failed", str(exc)
    step.append({"step": "herstellen", "ok": r_outcome == "confirmed", "value": r_seen})
    if guard is not None:
        guard._drop(change)
    if outcome != "confirmed":
        if r_outcome != "confirmed":
            return done("restore_failed" if outcome == "not_confirmed" else outcome,
                        f"apparaat meldt {seen!r}; herstel: {r_seen!r}")
        return done(outcome, f"apparaat meldt {seen!r} in plaats van {expected!r}")
    if r_outcome != "confirmed":
        return done("restore_failed", f"vorige instelling {previous!r} niet teruggemeld (apparaat meldt {r_seen!r})")
    return done("confirmed", f"{current!r} → {expected!r} → {previous!r}, telkens door het apparaat teruggemeld")


def control_functions(driver) -> list[CommandAction]:
    caps = driver.device_capabilities()
    out = []
    for a in _ORDER:
        cap = ACTION_CAPABILITY[a]
        if cap in caps and (a != CommandAction.BATTERY_STANDBY or Capability.CONTROL_BATTERY_MODE in caps):
            out.append(a)
    return out


async def run(rt, device_id: str, now: datetime, *, window_s: float | None = None) -> dict:
    md = rt.devices.devices[device_id]
    funcs = control_functions(md.driver)
    results = {}
    for a in funcs:
        results[a.value] = await test_function(rt, device_id, a, window_s=window_s)
    confirmed = [k for k, r in results.items() if r["outcome"] == "confirmed"]
    bad = [k for k, r in results.items() if r["outcome"] in ("restore_failed", "timeout")]
    ok = bool(confirmed) and not bad
    if not funcs:
        detail = "geen bestuurbare functies"
    elif ok:
        detail = "bevestigd door het apparaat: " + ", ".join(confirmed)
    else:
        detail = "; ".join(f"{k}: {r['label']}" for k, r in results.items())
    return {"ok": ok, "ts": now.isoformat(), "detail": detail, "functions": results,
            "confirmed": confirmed, "evidence": "device_readback" if confirmed else "none"}
