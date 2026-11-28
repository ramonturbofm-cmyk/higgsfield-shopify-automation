"""CommandGate: the single path from decisions to hardware.

* DRY_RUN       -> nothing is executed, everything journaled as 'EMS zou ...'
* SIMULATION    -> only drivers whose manifest says ``simulated`` are written
* LIVE          -> real hardware
Also de-duplicates commands (devices such as Modbus inverters should not be
hammered with identical writes) and refreshes them periodically.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from enum import StrEnum

from ems.control.phase_guard import ConnectionGuard, GuardRejected
from ems.control.safety import SafetyRejected, SafetyValidator, is_release
from ems.core.models import Command, CommandAction, Decision
from ems.devices.manager import DeviceManager

log = logging.getLogger(__name__)

# Numeric changes smaller than this are not worth a new write.
DEADBAND: dict[CommandAction, float] = {
    CommandAction.BATTERY_CHARGE: 100.0,
    CommandAction.BATTERY_DISCHARGE: 100.0,
    CommandAction.PV_LIMIT: 100.0,
    CommandAction.EV_CURRENT: 0.5,
}


class GateMode(StrEnum):
    LIVE = "live"
    SIMULATION = "simulation"
    DRY_RUN = "dry_run"


class Outcome(StrEnum):
    SENT = "sent"
    REFRESHED = "refreshed"  # identical command re-sent as keep-alive
    DRY_RUN = "dry_run"
    SKIPPED = "skipped"      # identical to what the device already has
    BLOCKED = "blocked"      # simulation mode protecting real hardware
    FAILED = "failed"
    SHADOW = "shadow"        # commissioning: would do, not executed
    NOT_COMMISSIONED = "not_commissioned"  # connection_test / read_only: never written
    REJECTED = "rejected"    # refused by the safety validator


@dataclass
class GateResult:
    decision: Decision
    outcome: Outcome
    old_value: object = None
    error: str | None = None


LevelLookup = Callable[[str], tuple[str, float]]


def limit_command(cmd: Command, fraction: float, params: dict) -> Command:
    """LIMITED CONTROL: scale power-like commands down to ``fraction``."""
    if cmd.action in (CommandAction.BATTERY_CHARGE, CommandAction.BATTERY_DISCHARGE) and cmd.value is not None:
        return replace(cmd, value=round(float(cmd.value) * fraction, -1))
    if cmd.action == CommandAction.EV_CURRENT and cmd.value:
        min_a = float(params.get("min_current_a", 6))
        return replace(cmd, value=max(min_a, float(int(float(cmd.value) * fraction))))
    if cmd.action == CommandAction.PV_LIMIT and cmd.value is not None:
        peak = float((params.get("sim", {}) | params).get("peak_power_kw", 0)) * 1000
        if peak > 0:  # never curtail more than `fraction` of the array while commissioning
            return replace(cmd, value=max(float(cmd.value), peak * (1 - fraction)))
    return cmd


class CommandGate:
    def __init__(self, devices: DeviceManager, mode: GateMode, refresh_s: float,
                 levels: LevelLookup | None = None, safety: SafetyValidator | None = None) -> None:
        self.devices = devices
        self.safety = safety
        # (command, requester node id or None for the local engine) -> refusal reason. Set by the
        # runtime: enforces the control lease so two controllers can never drive one device.
        self.owner_guard: Callable[[Command, str | None], str | None] | None = None
        self.mode = mode
        self.levels = levels
        self.refresh = timedelta(seconds=refresh_s)
        self._last: dict[tuple[str, str], tuple[Command, datetime]] = {}
        # (device, action) -> may this function run at full control (proof per function); None: no restriction.
        self.function_proven: Callable[[str, CommandAction], bool] | None = None
        # Last check of the grid connection (per phase) for every command that is really executed.
        self.guard: ConnectionGuard | None = None
        self._guard_lock = asyncio.Lock()

    def reset(self, device_id: str | None = None) -> None:
        if device_id is None:
            self._last.clear()
        else:
            for k in [k for k in self._last if k[0] == device_id]:
                del self._last[k]

    def last_command(self, device_id: str, group: str) -> Command | None:
        entry = self._last.get((device_id, group))
        return entry[0] if entry else None

    def forget(self, device_id: str) -> None:
        """Drop what was last sent to ``device_id`` (it was unreachable): the next decision is evaluated and sent as
        new. Nothing is kept to be re-sent later — a command that failed while the device was away is gone."""
        for key in [k for k in self._last if k[0] == device_id]:
            del self._last[key]

    def _unchanged(self, cmd: Command, now: datetime) -> bool:
        prev = self._last.get(cmd.group_key)
        if prev is None or now - prev[1] >= self.refresh:
            return False
        old = prev[0]
        if old.action != cmd.action:
            return False
        if isinstance(cmd.value, (int, float)) and isinstance(old.value, (int, float)):
            return abs(cmd.value - old.value) < DEADBAND.get(cmd.action, 1e-9)
        return old.value == cmd.value

    async def submit(self, decision: Decision, now: datetime, requester: str | None = None) -> GateResult:
        level, fraction = self.levels(decision.command.device_id) if self.levels else ("full", 1.0)
        if (level == "full" and self.function_proven is not None and not is_release(decision.command)
                and not self.function_proven(decision.command.device_id, decision.command.action)):
            level = "limited"
            decision = Decision(decision.command, decision.summary, decision.reasons + [
                "Volledige regeling voor deze functie is nog niet door het apparaat bevestigd: beperkte regeling"],
                decision.source, decision.data, decision.expected_benefit_eur)
        if level in ("connection_test", "read_only"):
            return GateResult(decision, Outcome.NOT_COMMISSIONED, None,
                              f"inbedrijfstelling: {level} — er wordt niets naar dit apparaat geschreven")
        if level == "limited":
            params = self.devices.config.device(decision.command.device_id).params
            limited = limit_command(decision.command, fraction, params)
            if limited != decision.command:
                decision = Decision(limited, decision.summary, decision.reasons + [
                    f"Beperkte regeling (inbedrijfstelling): maximaal {fraction:.0%} van het gevraagde"],
                    decision.source, decision.data, decision.expected_benefit_eur)
        if self.safety is not None:
            try:
                checked = self.safety.validate(decision.command, self.devices.devices.get(decision.command.device_id),
                                               now, record=level != "shadow")
            except SafetyRejected as exc:
                return GateResult(decision, Outcome.REJECTED, None, f"veiligheidscontrole: {exc}")
            if checked.adjusted:
                decision = Decision(checked.command, decision.summary,
                                    decision.reasons + [f"Veiligheidscontrole: {n}" for n in checked.notes],
                                    decision.source, decision.data, decision.expected_benefit_eur)
        cmd = decision.command
        if level == "shadow":
            prev = self._last.get(cmd.group_key)
            if self._unchanged(cmd, now) or (prev is not None and prev[0] == cmd):
                return GateResult(decision, Outcome.SKIPPED, None)
            self._last[cmd.group_key] = (cmd, now)
            return GateResult(decision, Outcome.SHADOW, None, "schaduwmodus: niet uitgevoerd")
        if self.owner_guard is not None and not is_release(cmd):
            refused = self.owner_guard(cmd, requester)
            if refused:
                return GateResult(decision, Outcome.REJECTED, None, refused)
        executes = self.mode != GateMode.DRY_RUN and not (
            self.mode == GateMode.SIMULATION and not self.devices.is_simulated(cmd.device_id))
        # A device owned by another node is guarded there: the owner runs the same gate with its own meter.
        remote = self.devices.config.device(cmd.device_id).driver == "node.remote"
        if self.guard is not None and executes and not remote:
            async with self._guard_lock:     # check + reservation are atomic: no two requests take the same room
                try:
                    params = self.devices.config.device(cmd.device_id).params
                    min_a = float(params.get("min_current_a", 6))
                    guarded, notes = self.guard.check(cmd, now, min_a)
                except GuardRejected as exc:
                    return GateResult(decision, Outcome.REJECTED, None, str(exc))
            if guarded != cmd or notes:
                decision = Decision(guarded, decision.summary if guarded == cmd else
                                    f"{decision.summary} → {guarded.describe_nl()}",
                                    decision.reasons + notes, decision.source, decision.data,
                                    decision.expected_benefit_eur)
                cmd = guarded
        prev = self._last.get(cmd.group_key)
        old_value = None if prev is None else (prev[0].action.value, prev[0].value)
        if self._unchanged(cmd, now):
            return GateResult(decision, Outcome.SKIPPED, old_value)
        refresh = prev is not None and prev[0] == cmd
        if self.mode == GateMode.DRY_RUN:
            self._last[cmd.group_key] = (cmd, now)
            return GateResult(decision, Outcome.SKIPPED if refresh else Outcome.DRY_RUN, old_value)
        if self.mode == GateMode.SIMULATION and not self.devices.is_simulated(cmd.device_id):
            return GateResult(decision, Outcome.BLOCKED, old_value,
                              "simulatiemodus: echte apparatuur wordt niet aangestuurd")
        try:
            await self.devices.apply(cmd)
        except Exception as exc:
            self._last.pop(cmd.group_key, None)
            log.warning("command failed", extra={"device": cmd.device_id, "action": cmd.action, "error": str(exc)})
            return GateResult(decision, Outcome.FAILED, old_value, f"{type(exc).__name__}: {exc}")
        self._last[cmd.group_key] = (cmd, now)
        return GateResult(decision, Outcome.REFRESHED if refresh else Outcome.SENT, old_value)
