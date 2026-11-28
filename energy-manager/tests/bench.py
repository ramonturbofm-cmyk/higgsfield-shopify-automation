"""Test bench for connection-safety tests: devices whose readings the test sets and that record every
command they *receive*. A test asserts on what arrived at the driver, not on what a planner intended.

Reference house: 3 × 25 A (default config), meter, charger, heat pump (single-phase L1), battery.
"""

from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

from ems.core.clock import SimulatedClock
from ems.core.config import config_from_dict
from ems.core.models import Capability as C
from ems.core.models import Command, CommandAction, Decision, DeviceCategory, Metric
from ems.devices.base import DeviceDriver, DeviceUnavailableError, DriverContext, DriverManifest
from ems.devices.registry import DriverRegistry

TZ = ZoneInfo("Europe/Amsterdam")
V = 230.0


class World:
    """Shared truth of the bench: what the meter shows and what the devices really do."""

    def __init__(self) -> None:
        self.phase_a: list[float | None] = [0.0, 0.0, 0.0]   # house load per phase (without EV/heat pump)
        self.phase_valid = [True, True, True]                 # False: that phase value is missing
        self.total_only = False                                # meter reports only the total
        self.meter_offline = False
        self.pv_w = 0.0                                        # PV production (symmetric, 3-phase)
        self.ev_phases = 3
        self.ev_drawing = True        # False: the car accepts a limit but does not draw (delayed / full)
        self.ev_limit_a = 0.0         # limit set in the charger
        self.hp_on = False
        self.hp_w = 1840.0            # 8 A on L1
        self.received: list[Command] = []
        self.apply_delay_s = 0.0
        self.fail_next: Exception | None = None
        self.charger_offline = False

    # --- physics -------------------------------------------------------------------------------------
    def ev_a(self) -> float:
        return self.ev_limit_a if self.ev_drawing and self.ev_limit_a >= 6 else 0.0

    def phase_currents(self) -> list[float]:
        ev = self.ev_a()
        out = []
        for i in range(3):
            base = self.phase_a[i] or 0.0
            ev_i = ev if (self.ev_phases == 3 or i == 0) else 0.0
            hp_i = self.hp_w / V if (self.hp_on and i == 0) else 0.0
            pv_i = self.pv_w / 3 / V
            out.append(base + ev_i + hp_i - pv_i)
        return out


class _Bench(DeviceDriver):
    async def release_control(self) -> None:
        pass


class BenchMeter(_Bench):
    manifest = DriverManifest("bench.meter", "Bench meter", "bench", (DeviceCategory.SMART_METER,),
                              frozenset({C.READ_GRID_POWER, C.READ_GRID_PHASES, C.READ_GRID_ENERGY}),
                              simulated=True, grid_meter_kind="simulated")

    async def connect(self) -> None:
        pass

    async def read(self) -> dict[Metric, Any]:
        w = self.context.simulator
        if w.meter_offline:
            raise DeviceUnavailableError("meter offline")
        cur = w.phase_currents()
        out: dict[Metric, Any] = {Metric.GRID_POWER_W: sum(c * V for c in cur),
                                  Metric.GRID_IMPORT_ENERGY_KWH: 1.0, Metric.GRID_EXPORT_ENERGY_KWH: 0.0}
        if not w.total_only:
            for i, (m_a, m_w) in enumerate(((Metric.GRID_CURRENT_L1_A, Metric.GRID_POWER_L1_W),
                                            (Metric.GRID_CURRENT_L2_A, Metric.GRID_POWER_L2_W),
                                            (Metric.GRID_CURRENT_L3_A, Metric.GRID_POWER_L3_W))):
                if w.phase_valid[i]:
                    out[m_a] = abs(cur[i])          # like a P1 meter: current without sign, power with sign
                    out[m_w] = cur[i] * V
        return out

    async def apply(self, command: Command) -> None:
        raise NotImplementedError


class BenchCharger(_Bench):
    manifest = DriverManifest("bench.charger", "Bench charger", "bench", (DeviceCategory.EV_CHARGER,),
                              frozenset({C.READ_EV_POWER, C.READ_EV_CONNECTED, C.CONTROL_EV_CURRENT}), simulated=True)

    async def connect(self) -> None:
        pass

    async def read(self) -> dict[Metric, Any]:
        w = self.context.simulator
        if w.charger_offline:
            raise DeviceUnavailableError("laadpaal offline")
        return {Metric.EV_POWER_W: w.ev_a() * V * w.ev_phases, Metric.EV_CONNECTED: True,
                Metric.EV_CURRENT_LIMIT_A: w.ev_limit_a}

    async def apply(self, command: Command) -> None:
        w = self.context.simulator
        if w.apply_delay_s:
            await asyncio.sleep(w.apply_delay_s)
        if w.charger_offline:
            raise DeviceUnavailableError("laadpaal offline")
        if w.fail_next is not None:
            exc, w.fail_next = w.fail_next, None
            raise exc
        w.received.append(command)
        w.ev_limit_a = float(command.value or 0)


class BenchHeatPump(_Bench):
    manifest = DriverManifest("bench.heat_pump", "Bench heat pump", "bench", (DeviceCategory.HEAT_PUMP,),
                              frozenset({C.READ_HP_POWER, C.CONTROL_HP_MODE}), simulated=True)

    async def connect(self) -> None:
        pass

    async def read(self) -> dict[Metric, Any]:
        w = self.context.simulator
        return {Metric.HP_POWER_W: w.hp_w if w.hp_on else 0.0, Metric.HP_MODE: "boost" if w.hp_on else "normal"}

    async def apply(self, command: Command) -> None:
        w = self.context.simulator
        if w.apply_delay_s:
            await asyncio.sleep(w.apply_delay_s)
        w.received.append(command)
        w.hp_on = command.value in ("boost", "forced")


class BenchPV(_Bench):
    manifest = DriverManifest("bench.pv", "Bench PV", "bench", (DeviceCategory.PV_INVERTER,),
                              frozenset({C.READ_PV_POWER}), simulated=True)

    async def connect(self) -> None:
        pass

    async def read(self) -> dict[Metric, Any]:
        return {Metric.PV_POWER_W: self.context.simulator.pv_w}

    async def apply(self, command: Command) -> None:
        raise NotImplementedError


class Fixed:
    """Planner stand-in: returns the decisions the test wants to send this cycle."""
    name = "fixed"

    def __init__(self) -> None:
        self.next: list[Decision] = []

    def decide(self, snap, ctx) -> list[Decision]:
        return list(self.next)


def decision(device: str, action: CommandAction, value) -> Decision:
    return Decision(Command(device, action, value), f"test {device}", ["test"], source="test")


def registry() -> DriverRegistry:
    reg = DriverRegistry()
    for cls in (BenchMeter, BenchCharger, BenchHeatPump, BenchPV):
        reg.register(cls)
    return reg


def config(*, ev_phase: str = "3P", hp_phase: str | None = "L1", extra: list[dict] | None = None, **grid):
    devices = [
        {"id": "meter", "name": "Meter", "category": "smart_meter", "driver": "bench.meter", "role": "grid_reference",
         "control_level": "full"},
        {"id": "ev", "name": "Laadpaal", "category": "ev_charger", "driver": "bench.charger", "phase": ev_phase,
         "control_level": "full", "params": {"rated_current_a": 16, "max_current_a": 16, "min_current_a": 6,
                                             "charge_mode": "max"}},
        {"id": "hp", "name": "Warmtepomp", "category": "heat_pump", "driver": "bench.heat_pump",
         "control_level": "full", "params": {"rated_power_w": 1840}},
    ]
    if hp_phase is not None:
        devices[2]["phase"] = hp_phase
    return config_from_dict({"devices": devices + (extra or []),
                             "grid": {"phases": 3, "ampere_per_phase": 25, **grid},
                             "runtime": {"mode": "demo"}}, {})


async def bench(controller=None, **cfg):
    from ems.control.self_consumption import SelfConsumptionController
    from ems.core.engine import EMSEngine
    from ems.devices.manager import DeviceManager

    world = World()
    clock = SimulatedClock(datetime(2026, 6, 15, 21, 0, tzinfo=TZ))
    conf = config(**cfg)
    dm = DeviceManager(conf, DriverContext(clock, simulator=world), registry())
    engine = EMSEngine(conf, dm, controller or SelfConsumptionController(), clock)
    await engine.start()
    return engine, world, clock


async def tick(engine, clock, seconds: float = 10.0):
    res = await engine.tick()
    clock.advance(seconds)
    return res


def l1_if_executed(world: World) -> float:
    """Phase current L1 when every command the devices received is carried out (house load unchanged)."""
    return world.phase_currents()[0]
