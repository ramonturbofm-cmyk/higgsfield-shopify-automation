"""Lost connection: a command that could not be delivered is gone. When the device comes back it receives what is
decided *then*, from fresh measurements — never an old command."""

from bench import Fixed, bench, decision, tick
from ems.core.models import CommandAction


async def test_command_that_failed_during_the_outage_is_never_delivered_later():
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed)
    world.phase_a = [4.0, 4.0, 4.0]
    await tick(engine, clock)
    world.charger_offline = True
    fixed.next = [decision("ev", CommandAction.EV_CURRENT, 16)]       # decided while the charger is away
    for _ in range(3):
        await tick(engine, clock)
    assert world.received == []
    fixed.next = [decision("ev", CommandAction.EV_CURRENT, 8)]        # the situation changed meanwhile
    await tick(engine, clock)
    world.charger_offline = False                                     # charger back
    for _ in range(3):
        await tick(engine, clock)
    sent = [float(c.value) for c in world.received if c.action == CommandAction.EV_CURRENT]
    assert sent == [8.0], sent                                        # only today's decision, once


async def test_nothing_is_sent_when_nothing_is_decided_after_the_return():
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed)
    world.phase_a = [4.0, 4.0, 4.0]
    world.charger_offline = True
    fixed.next = [decision("ev", CommandAction.EV_CURRENT, 16)]
    await tick(engine, clock)
    fixed.next = []                                                    # no decision any more (e.g. car left)
    world.charger_offline = False
    for _ in range(3):
        await tick(engine, clock)
    assert world.received == []


async def test_returning_device_gets_the_current_decision_even_if_it_equals_the_last_sent_one():
    """Before the outage 10 A was sent; after the return the charger may have reverted to its own default, so the
    current decision (10 A) is sent again instead of being skipped as 'unchanged'."""
    from datetime import timedelta
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed)
    engine.gate.refresh = timedelta(hours=1)                           # no periodic refresh in this test
    world.phase_a = [4.0, 4.0, 4.0]
    fixed.next = [decision("ev", CommandAction.EV_CURRENT, 10)]
    await tick(engine, clock)
    assert [c.value for c in world.received] == [10]
    world.charger_offline = True
    await tick(engine, clock)
    world.charger_offline = False
    world.ev_limit_a = 16.0                                            # own default after a reboot
    await tick(engine, clock)
    await tick(engine, clock)
    assert [c.value for c in world.received] == [10, 10]


async def test_restart_does_not_replay_old_commands():
    store = {}
    fixed = Fixed()
    engine, world, clock = await bench(controller=fixed)
    engine.guard.persist = lambda items: store.update(items=items)
    world.phase_a = [6.0, 6.0, 6.0]
    fixed.next = [decision("hp", CommandAction.HP_MODE, "boost")]
    await tick(engine, clock)
    n = len(world.received)
    engine2, world2, clock2 = await bench(controller=Fixed())          # restart: nothing decided yet
    engine2.guard.restore(store.get("items"))
    world2.phase_a = [6.0, 6.0, 6.0]
    for _ in range(3):
        await tick(engine2, clock2)
    assert world2.received == [] and n == 1                            # reservations restored, commands not
