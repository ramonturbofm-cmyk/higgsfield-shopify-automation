"""Connection safety at 3 × 25 A — regression tests for the two findings in 0.6.1.

Every assertion is on what the receiving (bench) driver got, and on the phase current that results when
the devices carry out what they received. The planner's intention alone is not evidence.
"""

import asyncio

from bench import Fixed, bench, decision, l1_if_executed, registry, tick
from ems.core.models import CommandAction

LIMIT = 25 * 0.95   # fuse minus the default 5 % safety margin


def ev_values(world):
    return [float(c.value or 0) for c in world.received if c.action == CommandAction.EV_CURRENT]


# ----------------------------------------------------------------------------------------- finding 1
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


async def test_f1_one_phase_value_missing_counts_as_no_phase_data():
    engine, world, clock = await bench()
    world.phase_a = [21.0, 1.0, 1.0]
    world.phase_valid = [False, True, True]                        # L1 value missing, L2/L3 present
    for _ in range(3):
        await tick(engine, clock)
    assert max(ev_values(world), default=0.0) < 6.0, ev_values(world)
    assert l1_if_executed(world) <= LIMIT


# ----------------------------------------------------------------------------------------- finding 2
async def test_f2_simultaneous_ev_and_heat_pump_start_are_budgeted_per_phase():
    """House 6 A/phase; planner wants EV 16 A (3-phase) and the single-phase heat pump (8 A, L1) at once."""
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed)
    world.phase_a = [6.0, 6.0, 6.0]
    await tick(engine, clock)
    fixed.next = [decision("ev", CommandAction.EV_CURRENT, 16), decision("hp", CommandAction.HP_MODE, "boost")]
    await tick(engine, clock)
    assert l1_if_executed(world) <= LIMIT, (world.received, world.phase_currents())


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


# ------------------------------------------------------------------------------------ more scenarios
def max_phase(world):
    return max(world.phase_currents())


async def test_phase_value_lost_while_charging_turns_the_charger_down():
    engine, world, clock = await bench()
    world.phase_a = [8.0, 4.0, 4.0]
    for _ in range(2):
        await tick(engine, clock)
    assert world.ev_limit_a == 15.0                       # 23.75 − 8 → 15 A
    world.phase_valid = [True, False, True]               # L2 value disappears while the car charges
    for _ in range(2):
        await tick(engine, clock)
    # Provable bound: all 16 A house load on one phase → 23.75 − 16 = 7.75 → 7 A (not 15 A any more)
    assert world.ev_limit_a == 7.0, ev_values(world)
    assert max_phase(world) <= LIMIT and 16.0 + world.ev_limit_a <= LIMIT
    status = engine.guard.status()
    assert status.mode == "bound" and "L2" in status.reason


async def test_meter_recovery_restores_normal_charging():
    engine, world, clock = await bench()
    world.phase_a = [8.0, 4.0, 4.0]
    world.total_only = True
    for _ in range(2):
        await tick(engine, clock)
    assert world.ev_limit_a == 7.0                        # worst-case bound while only the total is known
    world.total_only = False                              # phase values back
    for _ in range(2):
        await tick(engine, clock)
    assert world.ev_limit_a == 15.0 and max_phase(world) <= LIMIT


async def test_pv_drop_reduces_a_running_load():
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed,
                                       extra=[{"id": "pv", "name": "PV", "category": "pv_inverter",
                                               "driver": "bench.pv", "phase": "3P"}])
    world.phase_a = [10.0, 10.0, 10.0]
    world.pv_w = 3 * 230 * 10.0                            # 10 A per phase of PV
    await tick(engine, clock)
    fixed.next = [decision("ev", CommandAction.EV_CURRENT, 16)]
    await tick(engine, clock)
    assert world.ev_limit_a == 16.0 and max_phase(world) <= LIMIT
    world.pv_w = 0.0                                       # a cloud: PV gone
    await tick(engine, clock)
    await tick(engine, clock)
    assert world.ev_limit_a <= 13.0, ev_values(world)      # 23.75 − 10 → 13 A
    assert max_phase(world) <= LIMIT


async def test_restart_with_an_open_charger_command_keeps_the_reservation():
    """Before the restart the charger got 16 A, but the car did not draw yet. After the restart the heat pump
    may not take the room: the charger's own limit (readback) is reserved."""
    from ems.control.self_consumption import SelfConsumptionController  # noqa: F401  (engine default)
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed)
    world.phase_a = [6.0, 6.0, 6.0]
    world.ev_drawing = False
    world.ev_limit_a = 16.0                                # set before the restart
    fixed.next = [decision("hp", CommandAction.HP_MODE, "boost")]
    await tick(engine, clock)
    world.ev_drawing = True
    assert l1_if_executed(world) <= LIMIT, (world.received, world.phase_currents())


async def test_restored_reservation_after_restart(tmp_path):
    """A heat-pump boost sent before the restart (not yet visible) is restored from storage."""
    from ems.control.phase_guard import ConnectionGuard
    store = {}
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed)
    engine.guard.persist = lambda items: store.update(items=items)
    world.phase_a = [6.0, 6.0, 6.0]
    await tick(engine, clock)
    fixed.next = [decision("hp", CommandAction.HP_MODE, "boost")]
    await tick(engine, clock)
    assert store["items"][0]["device_id"] == "hp"
    engine2, _, clock2 = await bench(controller=Fixed())
    engine2.guard.restore(store["items"])
    assert isinstance(engine2.guard, ConnectionGuard) and "hp" in engine2.guard.reservations


async def test_single_phase_charger_with_unknown_phase_is_checked_on_every_phase():
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed, ev_phase="NA")
    world.ev_phases = 1
    world.phase_a = [4.0, 4.0, 18.0]                       # the charger could be on L3
    await tick(engine, clock)
    fixed.next = [decision("ev", CommandAction.EV_CURRENT, 16)]
    await tick(engine, clock)
    assert world.ev_limit_a <= 5.75 or world.ev_limit_a == 0.0
    assert world.ev_limit_a == 0.0                          # 23.75 − 18 = 5.75 A < 6 A minimum → paused


async def test_manual_override_and_external_requests_pass_the_same_check():
    engine, world, clock = await bench(controller=Fixed())
    world.phase_a = [20.0, 2.0, 2.0]
    await tick(engine, clock)
    from ems.core.models import Command
    engine.overrides.set(Command("ev", CommandAction.EV_CURRENT, 16), 30)       # manual / automation path
    await tick(engine, clock)
    assert world.ev_limit_a < 6.0, ev_values(world)
    r = await engine.gate.submit(decision("hp", CommandAction.HP_MODE, "boost"), clock.now(), requester="node-2")
    assert r.outcome.value == "rejected" and "L1" in r.error                   # external node
    assert max_phase(world) <= LIMIT


async def test_existing_consumption_counted_once():
    """A charger already drawing 10 A asks for 12 A: only the extra 2 A must fit."""
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed)
    world.phase_a = [10.0, 10.0, 10.0]
    world.ev_limit_a = 10.0
    await tick(engine, clock)                               # meter: 20 A per phase incl. the charger
    fixed.next = [decision("ev", CommandAction.EV_CURRENT, 12)]
    await tick(engine, clock)
    assert world.ev_limit_a == 12.0                          # 10 + 12 = 22 ≤ 23.75 (not 20 + 12)


async def test_heat_pump_without_known_power_is_not_started():
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed)
    engine.config.device("hp").params.pop("rated_power_w")
    world.phase_a = [2.0, 2.0, 2.0]
    await tick(engine, clock)
    fixed.next = [decision("hp", CommandAction.HP_MODE, "boost")]
    res = await tick(engine, clock)
    assert not world.hp_on and "vermogen" in res.results[0].error


def test_bench_registry_has_pv():
    assert "bench.pv" in {d.manifest.driver_id for d in registry().list()}


# ------------------------------------------------------- measured / sent / confirmed / physical effect
async def test_stationary_car_confirms_the_limit_but_draws_nothing():
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed)
    world.phase_a = [4.0, 4.0, 4.0]
    world.ev_drawing = False                                  # car connected but not charging (full / delayed)
    await tick(engine, clock)
    fixed.next = [decision("ev", CommandAction.EV_CURRENT, 10)]
    await tick(engine, clock)
    await tick(engine, clock)
    x = next(e for e in engine.executions.for_device("ev") if e["sent"])
    assert x["sent"]["value"] == 10
    assert x["setting"]["status"] == "confirmed" and x["setting"]["value"] == 10.0
    assert x["effect"]["status"] == "not_seen" and "0 W" in x["effect"]["detail"]
    world.ev_drawing = True                                   # the car starts charging later
    await tick(engine, clock)
    x = next(e for e in engine.executions.for_device("ev") if e["sent"])
    assert x["effect"]["status"] == "seen"


async def test_heat_pump_mode_request_has_no_claimed_physical_effect():
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed)
    world.phase_a = [2.0, 2.0, 2.0]
    await tick(engine, clock)
    fixed.next = [decision("hp", CommandAction.HP_MODE, "boost")]
    await tick(engine, clock)
    await tick(engine, clock)
    x = next(e for e in engine.executions.for_device("hp") if e["sent"])
    assert x["setting"]["status"] == "confirmed" and x["effect"]["status"] == "not_applicable"
