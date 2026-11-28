"""Connection safety at 3 × 25 A — regression tests for the two findings in 0.6.1.

Every assertion is on what the receiving (bench) driver got, and on the phase current that results when
the devices carry out what they received. The planner's intention alone is not evidence.
"""

import asyncio

import pytest

from bench import Fixed, bench, decision, l1_if_executed, tick
from ems.core.models import CommandAction

LIMIT = 25 * 0.95   # fuse minus the default 5 % safety margin
# Reproduces the 0.6.1 behaviour; removed by the commit that fixes it.
BUG_061 = pytest.mark.xfail(strict=True, reason="0.6.1: no per-phase check at the last step before the driver")


def ev_values(world):
    return [float(c.value or 0) for c in world.received if c.action == CommandAction.EV_CURRENT]


# ----------------------------------------------------------------------------------------- finding 1
@BUG_061
async def test_f1_missing_phase_values_create_no_extra_charging_room():
    """Car idle, house 21/1/1 A. With phase values the charger gets 0 A; with only the total it must not get more."""
    engine, world, clock = await bench()
    world.phase_a = [21.0, 1.0, 1.0]
    world.ev_drawing = True
    for _ in range(3):
        await tick(engine, clock)
    assert max(ev_values(world), default=0.0) == 0.0             # with phase values: no room on L1
    world.total_only = True                                       # meter now reports only the total
    for _ in range(3):
        await tick(engine, clock)
    assert max(ev_values(world), default=0.0) < 6.0, ev_values(world)
    assert l1_if_executed(world) <= LIMIT, world.phase_currents()
    reasons = " ".join(engine.last_decisions["ev"]["reasons"]).lower()
    assert "fase" in reasons, reasons                              # the app shows why


@BUG_061
async def test_f1_one_phase_value_missing_counts_as_no_phase_data():
    engine, world, clock = await bench()
    world.phase_a = [21.0, 1.0, 1.0]
    world.phase_valid = [False, True, True]                        # L1 value missing, L2/L3 present
    for _ in range(3):
        await tick(engine, clock)
    assert max(ev_values(world), default=0.0) < 6.0, ev_values(world)
    assert l1_if_executed(world) <= LIMIT


# ----------------------------------------------------------------------------------------- finding 2
@BUG_061
async def test_f2_simultaneous_ev_and_heat_pump_start_are_budgeted_per_phase():
    """House 6 A/phase; planner wants EV 16 A (3-phase) and the single-phase heat pump (8 A, L1) at once."""
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed)
    world.phase_a = [6.0, 6.0, 6.0]
    await tick(engine, clock)
    fixed.next = [decision("ev", CommandAction.EV_CURRENT, 16), decision("hp", CommandAction.HP_MODE, "boost")]
    await tick(engine, clock)
    assert l1_if_executed(world) <= LIMIT, (world.received, world.phase_currents())


@BUG_061
async def test_f2_two_concurrent_requests_cannot_both_take_the_same_room():
    """Two sources submit at the same moment (e.g. the planner and an external API) while writes are slow."""
    engine, world, clock = await bench(controller=Fixed())
    world.phase_a = [6.0, 6.0, 6.0]
    await tick(engine, clock)
    world.apply_delay_s = 0.2
    now = clock.now()
    await asyncio.gather(engine.gate.submit(decision("ev", CommandAction.EV_CURRENT, 16), now),
                         engine.gate.submit(decision("hp", CommandAction.HP_MODE, "boost"), now, requester="remote"))
    assert l1_if_executed(world) <= LIMIT, (world.received, world.phase_currents())


@BUG_061
async def test_f2_delayed_feedback_keeps_the_room_reserved():
    """The charger accepted 16 A but the car does not draw yet: the meter does not show it. A heat pump start
    in the next cycle must still see the reserved 16 A."""
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed)
    world.phase_a = [6.0, 6.0, 6.0]
    world.ev_drawing = False
    await tick(engine, clock)
    fixed.next = [decision("ev", CommandAction.EV_CURRENT, 16)]
    await tick(engine, clock)
    assert world.ev_limit_a == 16.0
    fixed.next = [decision("ev", CommandAction.EV_CURRENT, 16), decision("hp", CommandAction.HP_MODE, "boost")]
    await tick(engine, clock)
    world.ev_drawing = True                                         # the car starts drawing later
    assert l1_if_executed(world) <= LIMIT, (world.received, world.phase_currents())
