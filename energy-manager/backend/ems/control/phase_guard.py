"""Connection guard: the last check of the grid connection before any command reaches a driver.

Every command that can add load — from the planner, a manual override, an automation, the external API or
another node — passes ``CommandGate.submit`` and therefore this guard. It keeps every phase of the connection
below ``grid.max_phase_current_a`` (fuse minus safety margin).

How the room per phase is determined
------------------------------------
* **measured** — all phase currents of the primary grid meter are present and fresh. The direction comes from
  the phase power (export counts negative); without phase power the current is taken as import.
* **bound** — phase values are missing, stale or incomplete, but the total grid power is valid *and* every
  generator (PV, battery) is measured. Worst case, all import plus all generation sits on one phase:
  ``(max(0, P_grid) + P_generation) / V``. That bound is provable from the measurements; it is usually far below
  the real room, so it creates no extra charging room.
* **blocked** — no provable bound (meter or a generator not measured): no command may add load.

Existing consumption is counted exactly once: the meter already includes what each device draws now. A command
for a device adds ``target − measured`` of that device. Commands that were sent but are not yet visible in the
measurement (slow car, delayed feedback) stay **reserved** until the device's own measurement shows them; the
reservations of all *other* devices are added to every check. A charger that reports its current limit is
reserved from that readback as well, so a limit set before a restart is never forgotten.

The guard is applied under a lock in the gate, so two concurrent requests cannot both take the same room.
Loads that cannot be adjusted (heat pump boost, switch on) are budgeted before adjustable ones (charge current,
battery charge power), which then receive what is left. When the room shrinks below what an active load already
uses (PV drops, a phase value disappears), the adjustable load is turned down and an on/off load gets its safe
release command (heat pump back to its own regulation, switch off).
"""

from __future__ import annotations

import math
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from datetime import datetime

from ems.core.models import Command, CommandAction, DeviceCategory, Metric

PHASE_IDX = {"L1": 0, "L2": 1, "L3": 2}
_PHASE_CURRENT = (Metric.GRID_CURRENT_L1_A, Metric.GRID_CURRENT_L2_A, Metric.GRID_CURRENT_L3_A)
_PHASE_POWER = (Metric.GRID_POWER_L1_W, Metric.GRID_POWER_L2_W, Metric.GRID_POWER_L3_W)
_GENERATORS = (DeviceCategory.PV_INVERTER, DeviceCategory.HYBRID_INVERTER, DeviceCategory.BATTERY,
               DeviceCategory.BATTERY_SYSTEM)
ADJUSTABLE = (CommandAction.EV_CURRENT, CommandAction.BATTERY_CHARGE)
# Safe "release" for a load that may no longer run.
RELEASE = {CommandAction.HP_MODE: "normal", CommandAction.SWITCH: "off", CommandAction.TEMP_SETPOINT: None}


class GuardRejected(Exception):
    """No room on the connection (Dutch reason)."""


@dataclass
class Reservation:
    device_id: str
    action: CommandAction
    target: tuple[float, float, float]     # expected device current per phase once the command is carried out
    since: datetime
    source: str = "command"                # "command" | "readback" | "restored"

    def to_dict(self) -> dict:
        return {"device_id": self.device_id, "action": self.action.value, "target": list(self.target),
                "since": self.since.isoformat(), "source": self.source}


@dataclass
class Room:
    mode: str                               # measured | bound | blocked
    base: tuple[float, float, float]        # import current per phase incl. all devices (bound: worst case)
    reason: str = ""
    limit: float = 0.0


@dataclass
class GuardStatus:
    mode: str = "unknown"
    reason: str = ""
    limit_a: float = 0.0
    base_a: list[float] = field(default_factory=list)
    reserved_a: list[float] = field(default_factory=list)
    headroom_a: list[float] = field(default_factory=list)
    reservations: list[dict] = field(default_factory=list)


class ConnectionGuard:
    def __init__(self, config, snapshot_fn: Callable[[], object], states_fn: Callable[[], dict] | None = None) -> None:
        self.config = config
        self.snapshot_fn = snapshot_fn
        self.reservations: dict[str, Reservation] = {}
        self.persist: Callable[[list[dict]], None] | None = None

    # ------------------------------------------------------------------------------------ geometry
    @property
    def volt(self) -> float:
        return self.config.grid.voltage_v

    @property
    def limit(self) -> float:
        return self.config.grid.max_phase_current_a

    def phases_of(self, device_id: str) -> list[int]:
        """Phases a device draws from. Single-phase with unknown phase: it may be on any phase (worst case)."""
        if self.config.grid.phases == 1:
            return [0]
        try:
            dev = self.config.device(device_id)
        except KeyError:
            return [0, 1, 2]
        if dev.phase == "3P":
            return [0, 1, 2]
        if dev.phase in PHASE_IDX:
            return [PHASE_IDX[dev.phase]]
        return [0, 1, 2]

    def _three_phase(self, device_id: str) -> bool:
        try:
            return self.config.grid.phases == 3 and self.config.device(device_id).phase == "3P"
        except KeyError:
            return False

    def _spread(self, device_id: str, watts: float) -> tuple[float, float, float]:
        """Current per phase for a device consuming ``watts`` (negative = generating)."""
        idx = self.phases_of(device_id)
        n = 3 if self._three_phase(device_id) else 1
        amps = watts / (self.volt * n)
        return tuple(amps if i in idx else 0.0 for i in range(3))  # type: ignore[return-value]

    # ------------------------------------------------------------------------------ what devices draw
    def measured(self, device_id: str, snap) -> tuple[float, float, float]:
        st = None if snap is None else snap.devices.get(device_id)
        if st is None or not st.usable:
            return (0.0, 0.0, 0.0)
        cat = st.category
        if cat == DeviceCategory.EV_CHARGER:
            w = st.get(Metric.EV_POWER_W)
        elif cat in (DeviceCategory.HEAT_PUMP, DeviceCategory.HEAT_PUMP_BOILER):
            w = st.get(Metric.HP_POWER_W, st.get(Metric.LOAD_POWER_W))
        elif cat in (DeviceCategory.BATTERY, DeviceCategory.BATTERY_SYSTEM):
            w = st.get(Metric.BATTERY_POWER_W)
        elif cat == DeviceCategory.PV_INVERTER:
            w = -(st.get(Metric.PV_POWER_W) or 0.0)
        else:
            w = st.get(Metric.LOAD_POWER_W)
        return self._spread(device_id, float(w or 0.0))

    def _rated_w(self, device_id: str) -> float | None:
        try:
            p = self.config.device(device_id).params
        except KeyError:
            return None
        for k in ("rated_power_w", "max_power_w"):
            v = p.get(k, (p.get("sim") or {}).get(k))
            if v:
                return float(v)
        return None

    def target(self, cmd: Command, snap) -> tuple[float, float, float] | None:
        """Device current per phase once ``cmd`` is carried out; None = the command does not add load."""
        a, v = cmd.action, cmd.value
        if a == CommandAction.EV_CURRENT:
            amps = float(v or 0)
            if amps <= 0:
                return None
            idx = self.phases_of(cmd.device_id)
            return tuple(amps if i in idx else 0.0 for i in range(3))  # type: ignore[return-value]
        if a == CommandAction.BATTERY_CHARGE:
            return None if not v else self._spread(cmd.device_id, float(v))
        if a in (CommandAction.HP_MODE, CommandAction.SWITCH, CommandAction.TEMP_SETPOINT):
            starts = ((a == CommandAction.HP_MODE and v in ("boost", "forced"))
                      or (a == CommandAction.SWITCH and v == "on"))
            if a == CommandAction.TEMP_SETPOINT:
                st = None if snap is None else snap.devices.get(cmd.device_id)
                cur = None if st is None else st.get(Metric.HP_SETPOINT_C)
                starts = v is not None and (cur is None or float(v) > float(cur))
            if not starts:
                return None
            w = self._rated_w(cmd.device_id)
            if w is None:   # unknown size: what it draws at most as observed, else refuse to guess
                raise GuardRejected("vermogen van het apparaat onbekend (stel 'Elektrisch vermogen (max.)' in) — "
                                    "geen inschakeling zonder bekende belasting")
            return self._spread(cmd.device_id, w)
        if a == CommandAction.PV_LIMIT and v is not None:
            st = None if snap is None else snap.devices.get(cmd.device_id)
            pv = float((st.get(Metric.PV_POWER_W) if st else 0.0) or 0.0)
            return self._spread(cmd.device_id, -min(pv, float(v))) if float(v) < pv else None
        return None

    # ------------------------------------------------------------------------------------- the room
    def room(self, snap) -> Room:
        lim = self.limit
        if snap is None or not snap.grid_valid or snap.grid_device_id is None:
            return Room("blocked", (0.0, 0.0, 0.0), "geen geldige netmeting", lim)
        st = snap.devices.get(snap.grid_device_id)
        if self.config.grid.phases == 1:
            cur = None if st is None else st.get(_PHASE_CURRENT[0])
            pw = None if st is None else st.get(_PHASE_POWER[0])
            if cur is not None:
                c = -abs(float(cur)) if pw is not None and float(pw) < 0 else abs(float(cur))
                return Room("measured", (c, 0.0, 0.0), "", lim)
            return Room("measured", (float(snap.grid_power_w) / self.volt, 0.0, 0.0), "", lim)
        cur = [None if st is None else st.get(m) for m in _PHASE_CURRENT]
        pw = [None if st is None else st.get(m) for m in _PHASE_POWER]
        if st is not None and st.usable and all(c is not None for c in cur):
            base = tuple(-abs(float(c)) if p is not None and float(p) < 0 else abs(float(c))
                         for c, p in zip(cur, pw, strict=True))
            return Room("measured", base, "", lim)  # type: ignore[arg-type]
        missing = [f"L{i + 1}" for i, c in enumerate(cur) if c is None]
        why = (f"fasemeting {', '.join(missing)} ontbreekt" if missing and len(missing) < 3
               else "netmeter levert geen fasestromen")
        gen = 0.0
        for g in snap.states(*_GENERATORS):
            if not g.usable:
                return Room("blocked", (0.0, 0.0, 0.0), f"{why}; opwek van {g.device_id} niet gemeten — "
                            "geen veilige grens te bepalen", lim)
            gen += max(0.0, float(g.get(Metric.PV_POWER_W) or 0.0))
            gen += max(0.0, -float(g.get(Metric.BATTERY_POWER_W) or 0.0))
        worst = (max(0.0, float(snap.grid_power_w)) + gen) / self.volt
        return Room("bound", (worst, worst, worst), f"{why}; veilige grens: alle afname op één fase ({worst:.1f} A)",
                    lim)

    def pending(self, snap, exclude: str | None = None) -> tuple[float, float, float]:
        """Reserved current per phase that the meter does not show yet (all devices except ``exclude``)."""
        self._readback(snap)
        tot = [0.0, 0.0, 0.0]
        for r in self.reservations.values():
            if r.device_id == exclude:
                continue
            meas = self.measured(r.device_id, snap)
            for i in range(3):
                tot[i] += max(0.0, r.target[i] - max(0.0, meas[i]))
        return tuple(tot)  # type: ignore[return-value]

    def _readback(self, snap) -> None:
        """A charger that reports its current limit is reserved at that limit (also after a restart)."""
        if snap is None:
            return
        for st in snap.states(DeviceCategory.EV_CHARGER):
            if st.device_id in self.reservations or not st.usable:
                continue
            lim = st.get(Metric.EV_CURRENT_LIMIT_A)
            if lim and float(lim) > 0 and st.get(Metric.EV_CONNECTED) is not False:
                idx = self.phases_of(st.device_id)
                self.reservations[st.device_id] = Reservation(
                    st.device_id, CommandAction.EV_CURRENT, tuple(float(lim) if i in idx else 0.0 for i in range(3)),
                    snap.timestamp, "readback")

    def available(self, device_id: str, snap) -> tuple[Room, tuple[float, float, float]]:
        """Room per phase for ``device_id``'s total current (its own present draw is free again)."""
        room = self.room(snap)
        if room.mode == "blocked":
            return room, (0.0, 0.0, 0.0)
        own = self.measured(device_id, snap)
        others = self.pending(snap, exclude=device_id)
        if room.mode == "measured":
            free = tuple(room.limit - (room.base[i] - own[i]) - others[i] for i in range(3))
        else:   # worst case: everything on one phase
            worst = room.base[0] - max(0.0, sum(own))
            free = tuple(room.limit - worst - sum(others) for _ in range(3))
        return room, free  # type: ignore[return-value]

    # ------------------------------------------------------------------------------------ the check
    def check(self, cmd: Command, now: datetime, min_ev_a: float = 6.0) -> tuple[Command, list[str]]:
        """Return the command to send (possibly reduced or a release) and notes; raise GuardRejected."""
        snap = self.snapshot_fn()
        try:
            tgt = self.target(cmd, snap)
        except GuardRejected:
            self._drop(cmd)
            raise
        if tgt is None:                                  # removes load / hands control back
            self._drop(cmd)
            return cmd, []
        room, free = self.available(cmd.device_id, snap)
        idx = [i for i in range(3) if tgt[i] > 0]
        if room.mode == "blocked":
            return self._no_room(cmd, f"Verbindingsbewaking: {room.reason} — geen verhoging toegestaan", now)
        notes = [f"Verbindingsbewaking: {room.reason}"] if room.mode == "bound" else []
        if all(tgt[i] <= free[i] + 1e-6 for i in idx):
            self._reserve(cmd, tgt, now)
            return cmd, notes
        worst_i = min(idx, key=lambda i: free[i] - tgt[i])
        msg = (f"Verbindingsbewaking: op L{worst_i + 1} is {max(0.0, free[worst_i]):.1f} A vrij, "
               f"{tgt[worst_i]:.1f} A nodig (max {room.limit:.1f} A per fase)")
        if cmd.action == CommandAction.EV_CURRENT:
            amps = math.floor(min(free[i] for i in idx) + 1e-6)
            if amps >= min_ev_a:
                new = replace(cmd, value=float(amps))
                self._reserve(new, self.target(new, snap), now)
                return new, notes + [msg + f" — laadstroom begrensd tot {amps} A"]
            return self._no_room(cmd, msg + " — laden gepauzeerd", now, release=replace(cmd, value=0.0))
        if cmd.action == CommandAction.BATTERY_CHARGE:
            n = 3 if self._three_phase(cmd.device_id) else 1
            watts = math.floor(max(0.0, min(free[i] for i in idx)) * self.volt * n / 100) * 100
            if watts >= 100:
                new = replace(cmd, value=float(watts))
                self._reserve(new, self.target(new, snap), now)
                return new, notes + [msg + f" — laadvermogen begrensd tot {watts:.0f} W"]
            return self._no_room(cmd, msg + " — batterij laadt niet uit het net",
                                 now, release=Command(cmd.device_id, CommandAction.BATTERY_AUTO, None))
        return self._no_room(cmd, msg + " — uitgesteld", now)

    def _no_room(self, cmd: Command, msg: str, now: datetime, release: Command | None = None):
        """No room. A load that is already running gets its safe release; a new start is refused."""
        active = self.reservations.get(cmd.device_id)
        if release is None and cmd.action in RELEASE and RELEASE[cmd.action] is not None:
            release = replace(cmd, value=RELEASE[cmd.action])
        if release is not None and (active is not None or cmd.action in ADJUSTABLE):
            self._drop(cmd)
            return release, [msg]
        self._drop(cmd)
        raise GuardRejected(msg)

    def _reserve(self, cmd: Command, tgt, now: datetime) -> None:
        self.reservations[cmd.device_id] = Reservation(cmd.device_id, cmd.action, tuple(tgt), now)
        self._save()

    def _drop(self, cmd: Command) -> None:
        if self.reservations.pop(cmd.device_id, None) is not None:
            self._save()

    def _save(self) -> None:
        if self.persist is not None:
            try:
                self.persist([r.to_dict() for r in self.reservations.values() if r.source != "readback"])
            except Exception:   # noqa: BLE001 — persistence is best effort; the readback still protects
                pass

    def restore(self, items: list[dict] | None) -> None:
        for it in items or []:
            try:
                self.reservations[it["device_id"]] = Reservation(
                    it["device_id"], CommandAction(it["action"]), tuple(float(x) for x in it["target"]),
                    datetime.fromisoformat(it["since"]), "restored")
            except (KeyError, ValueError, TypeError):
                continue

    # ------------------------------------------------------------------------------------- ordering
    @staticmethod
    def order(decisions: list) -> list:
        """On/off loads first, adjustable loads (charge current, battery charge power) last."""
        return sorted(decisions, key=lambda d: d.command.action in ADJUSTABLE)

    def status(self) -> GuardStatus:
        snap = self.snapshot_fn()
        room = self.room(snap)
        pend = self.pending(snap) if room.mode != "blocked" else (0.0, 0.0, 0.0)
        head = ([round(room.limit - room.base[i] - pend[i], 2) for i in range(3)] if room.mode != "blocked"
                else [0.0, 0.0, 0.0])
        return GuardStatus(room.mode, room.reason, round(room.limit, 2), [round(b, 2) for b in room.base],
                           [round(p, 2) for p in pend], head, [r.to_dict() for r in self.reservations.values()])
