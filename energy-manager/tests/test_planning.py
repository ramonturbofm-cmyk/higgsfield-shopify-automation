"""Planning: price shifts, departure targets, negative/missing prices, DST, battery reserve, hot water, a full day.

Model tests check the plan; end-to-end tests run simulated house -> drivers -> engine -> optimizer -> controller ->
connection guard -> devices and check what the devices received and did.
"""

from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from conftest import local, make_config
from ems.core.models import CommandAction, Decision
from ems.optimizer import DHWModel, EVModel, OptimizerInput, solve
from test_e2e_scenarios import TARIFF, build, devices, run_minutes

AMS = ZoneInfo("Europe/Amsterdam")
T0 = datetime(2026, 7, 1, tzinfo=UTC)


def _inp(price, n=None, **kw):
    n = n or len(price)
    return OptimizerInput([T0 + timedelta(minutes=15 * i) for i in range(n)], 0.25, price, [p - 0.05 for p in price],
                          [0.0] * n, [400.0] * n, 17250, 17250, **kw)


def _ev_kwh(plan, dev="ev", upto=None):
    rows = plan.slots if upto is None else plan.slots[:upto]
    return sum(r["ev_w"][dev] for r in rows) * 0.25 / 1000 * 0.9


# ------------------------------------------------------------------------------- cheapest quarters / EV
@pytest.mark.parametrize("cheap", [10, 23, 37])
def test_ev_follows_the_cheapest_quarters_and_meets_the_departure_target(cheap):
    price = [0.30] * 48
    for i in range(cheap, cheap + 4):
        price[i] = 0.05                                     # one cheap hour; it moves between the cases
    ev = EVModel("ev", [True] * 48, 11000, 4140, 9.0, 44)
    plan = solve(_inp(price, evs=[ev]))
    assert _ev_kwh(plan, upto=44) == pytest.approx(9.0, abs=0.05)
    charging = [i for i, r in enumerate(plan.slots) if r["ev_w"]["ev"] > 1]
    assert set(range(cheap, cheap + 4)) <= set(charging)      # every cheap quarter is used first
    assert plan.inputs_summary["ev_shortfall_kwh"]["ev"] == pytest.approx(0, abs=1e-3)


def test_infeasible_departure_target_shows_the_shortfall():
    ev = EVModel("ev", [True] * 8 + [False] * 8, 11000, 4140, 40.0, 8)   # 40 kWh in 2 h at 11 kW: impossible
    plan = solve(_inp([0.20] * 16, evs=[ev]))
    possible = 11.0 * 2 * 0.9
    assert _ev_kwh(plan, upto=8) == pytest.approx(possible, abs=0.1)        # charges all it can
    assert plan.inputs_summary["ev_shortfall_kwh"]["ev"] == pytest.approx(40 - possible, abs=0.1)


async def test_shortfall_is_shown_to_the_user():
    start = local(2026, 6, 15, 5, 0)
    devs = devices(50, ev=True)
    devs[-1]["params"].update({"target_soc_pct": 100, "departure": "07:00", "rated_current_a": 16,
                               "sim": {"arrive": "00:00", "depart": "07:00", "arrival_soc_pct": 10}})
    cfg = make_config(devs, tariff=TARIFF)
    site, clock, engine, opt = await build(start, cfg, lambda ts: 0.20)
    await run_minutes(site, clock, engine, 1)
    plan = await opt.run(engine.last_snapshot, clock.now(), "test")
    assert plan.inputs_summary["ev_shortfall_kwh"]["ev"] > 20
    await run_minutes(site, clock, engine, 15)                 # into the first planned quarter
    reasons = " ".join(engine.last_decisions["ev"]["reasons"])
    assert "niet haalbaar" in reasons and "tekort" in reasons


# ---------------------------------------------------------------------------------- negative prices
def test_negative_prices_pull_flexible_load_in_and_never_export():
    n = 32
    price = [0.25] * 8 + [-0.10] * 8 + [0.25] * 16
    pv = [0.0] * 8 + [5000.0] * 8 + [0.0] * 16
    ev = EVModel("ev", [True] * n, 11000, 4140, 8.0, n)
    w = DHWModel("boiler", 600, 2.8, 2.0, 1.5, 6.0, [0.0] * n, 40, 2)
    inp = _inp(price, evs=[ev], dhws=[w])
    inp.pv_w = pv
    plan = solve(inp)
    neg = plan.slots[8:16]
    assert sum(r["ev_w"]["ev"] for r in neg) * 0.25 / 1000 * 0.9 >= 7.9          # EV charges in negative slots
    assert all(r["dhw_w"]["boiler"] > 0 for r in neg[:2])                          # boiler heats then too
    assert all(r["grid_w"] >= -1 for r in neg)                                      # no export at a negative price


# ------------------------------------------------------------------------------------- missing prices
async def test_missing_prices_fall_back_to_self_consumption_and_say_why():
    start = local(2026, 6, 15, 12, 0)
    cfg = make_config(devices(50, ev=True), tariff=TARIFF)
    site, clock, engine, opt = await build(start, cfg, lambda ts: 0.20)
    later = clock.now() + timedelta(hours=48)                  # beyond every known price
    plan = await opt.run(engine.last_snapshot, later, "test")
    assert plan.status == "no_prices" and "prijs" in plan.message
    assert opt.current_slot(clock.now()) is None
    await run_minutes(site, clock, engine, 0.5)
    reasons = [r for d in engine.last_decisions.values() for r in d["reasons"]]
    assert reasons and any("Terugval op zelfconsumptie" in r and "planning niet bruikbaar" in r for r in reasons)


# --------------------------------------------------------------------------------------- DST days
@pytest.mark.parametrize("day,quarters", [((2026, 3, 28), 42), ((2026, 10, 24), 50)])
async def test_departure_across_a_dst_change(day, quarters):
    """20:00 local on the evening before the change, departure 07:30 local: 10.5 h (spring) / 12.5 h (autumn)."""
    start = local(*day, 20, 0)
    devs = devices(50, ev=True)
    devs[-1]["params"].update({"target_soc_pct": 80, "departure": "07:30",
                               "sim": {"arrive": "17:00", "depart": "07:30", "arrival_soc_pct": 40}})
    cfg = make_config(devs, tariff=TARIFF)
    site, clock, engine, opt = await build(start, cfg, lambda ts: 0.30 if ts.astimezone(AMS).hour < 2 else 0.10)
    await run_minutes(site, clock, engine, 1)
    plan = await opt.run(engine.last_snapshot, clock.now(), "test")
    assert plan.ok
    depart = datetime(*day, 7, 30, tzinfo=AMS) + timedelta(days=1)
    before = [r for r in plan.slots if datetime.fromisoformat(r["end"]) <= depart]
    assert len(before) == quarters
    assert sum(r["ev_w"]["ev"] for r in before) * 0.25 / 1000 * 0.9 == pytest.approx(0.4 * 60, abs=0.2)
    assert all(r["ev_w"]["ev"] < 1 for r in plan.slots if datetime.fromisoformat(r["start"]) >= depart)


# ---------------------------------------------------------------------------- battery reserve 14/15/15.1
@pytest.mark.parametrize("soc", [14.0, 15.0, 15.1])
async def test_battery_reserve_in_the_plan_and_in_the_final_check(soc):
    start = local(2026, 1, 15, 18, 0)
    cfg = make_config(devices(soc), tariff=TARIFF, battery={"reserve_soc": 15.0, "min_soc": 10.0})
    site, clock, engine, opt = await build(start, cfg, lambda ts: 0.60, weather_override=lambda t: 0.0)
    await run_minutes(site, clock, engine, 0.2)
    plan = await opt.run(engine.last_snapshot, clock.now(), "test")
    assert plan.ok
    floor = min(soc, 15.0)
    assert min(r["soc_pct"] for r in plan.slots) >= floor - 0.05          # never planned below the reserve
    discharged = sum(max(0.0, -r["battery_w"]) for r in plan.slots) * 0.25 / 1000
    assert discharged <= max(0.0, (soc - 15.0) / 100 * 15) + 0.01       # 15.1 %: at most 0.1 % of 15 kWh
    # The final pre-send check, whatever the plan says:
    from ems.core.models import Command
    res = await engine.gate.submit(Decision(Command("bat", CommandAction.BATTERY_DISCHARGE, 2000), "test", []),
                                   clock.now(), requester="test")
    if soc <= 15.0:
        assert res.outcome.value == "rejected" and "reserve" in res.error
    else:
        assert res.outcome.value in ("sent", "refreshed")


# ------------------------------------------------------------------------------------------ hot water
def _boiler_plan(price, temp_known=True):
    n = len(price)
    draw = [0.0] * n
    for i in range(76, 84):
        draw[i] = 0.6                                           # evening showers
    w = DHWModel("boiler", 600, 2.8, stored_kwh=3.0, comfort_kwh=2.0, max_kwh=7.0, draw_kwh=draw, loss_w=40,
                 min_run_slots=4, temp_known=temp_known)
    return solve(_inp(price, dhws=[w]))


def test_hot_water_heat_up_moment_follows_the_price_and_keeps_comfort():
    morning = _boiler_plan([0.30] * 24 + [0.05] * 16 + [0.30] * 56)
    afternoon = _boiler_plan([0.30] * 52 + [0.05] * 16 + [0.30] * 28)
    first = [next(i for i, r in enumerate(p.slots) if r["dhw_w"]["boiler"] > 0) for p in (morning, afternoon)]
    assert 24 <= first[0] < 40 and 52 <= first[1] < 68          # the heat-up moment moves with the cheap window
    for p in (morning, afternoon):
        assert min(r["dhw_kwh"]["boiler"] for r in p.slots) >= 2.0 - 1e-6          # comfort level held
        assert p.inputs_summary["dhw_comfort_shortfall_kwh"]["boiler"] == pytest.approx(0, abs=1e-6)
        runs, cur = [], 0
        for r in p.slots:                                        # minimum run time of 4 quarters
            if r["dhw_w"]["boiler"] > 0:
                cur += 1
            elif cur:
                runs.append(cur)
                cur = 0
        assert all(x >= 4 for x in runs + ([cur] if cur else []))


def _boiler_device(**params):
    return {"id": "boiler", "name": "Warmtepompboiler", "category": "heat_pump_boiler",
            "driver": "mock.heat_pump_boiler", "phase": "L2",
            "params": {"rated_power_w": 600, "volume_l": 200, "setpoint_min_c": 45, "normal_setpoint_c": 50,
                       "setpoint_max_c": 60, "daily_draw_kwh": 4, "min_run_min": 30, **params,
                       "sim": {"tank_c": 50.0}}}


@pytest.mark.parametrize("cheap_hour", [3, 14])
async def test_heat_pump_boiler_command_reaches_its_driver_in_the_cheap_window(cheap_hour):
    start = local(2026, 3, 10, 0, 0)
    cfg = make_config(devices(50) + [_boiler_device()], tariff=TARIFF)
    price = lambda ts: 0.05 if ts.astimezone(AMS).hour == cheap_hour else 0.30  # noqa: E731
    site, clock, engine, opt = await build(start, cfg, price, weather_override=lambda t: 0.0)
    await run_minutes(site, clock, engine, 0.2)
    plan = await opt.run(engine.last_snapshot, clock.now(), "test")
    assert plan.ok and plan.inputs_summary["hot_water"] == ["boiler"]
    heating = [datetime.fromisoformat(r["start"]).astimezone(AMS).hour for r in plan.slots
               if r["dhw_w"]["boiler"] > 0 and datetime.fromisoformat(r["start"]) < start + timedelta(hours=18)]
    assert cheap_hour in heating
    drv = engine.devices.devices["boiler"].driver
    clock_target = start + timedelta(hours=cheap_hour, minutes=5)
    await run_minutes(site, clock, engine, (clock_target - clock.now()).total_seconds() / 60, step=60)
    assert any(c.action == CommandAction.HP_MODE and c.value == "boost" for c in drv.applied), drv.applied
    assert site.components["boiler"].mode == "boost"
    reasons = " ".join(r for e in engine.journal.recent if e.device == "boiler" for r in e.reasons)
    assert "opwarmen" in reasons and "bedrijfsverzoek" in reasons


async def test_relay_advice_device_through_the_real_wizard(lab_api):
    """A heat-pump boiler with only a PV contact, added through the device API like the wizard does; the plan's
    'heat now' arrives as an operating request on the relay, nothing else is claimed."""
    rt, c = lab_api
    p1 = {"name": "P1-meter", "category": "smart_meter", "driver": "homewizard.p1", "primary_grid_meter": True,
          "connection": {"host": "127.0.0.1", "port": rt.lab.ports["p1"], "api": "v1"}}
    assert (await c.post("/api/v1/devices", json=p1)).status_code == 200
    await rt.tick_once()
    host = f"127.0.0.1:{rt.lab.ports['boiler']}"
    body = {"name": "Warmtepompboiler (PV-contact)", "category": "heat_pump_boiler", "driver": "pvcontact.relay",
            "connection": {"host": host, "min_state_s": 0},
            "params": {"rated_power_w": 600, "volume_l": 200, "daily_draw_kwh": 4}}
    r = await c.post("/api/v1/devices", json=body)
    assert r.status_code == 200, r.text
    did = r.json()["id"]
    assert (await c.post(f"/api/v1/devices/{did}/test")).json()["reachable"]
    rows = {x["capability"]: x for x in (await c.get(f"/api/v1/devices/{did}/capability-report")).json()["rows"]}
    assert rows["read_dhw_temp"]["status"] == "NOT_SUPPORTED"                          # no temperature claimed
    assert rows["control_hp_mode"]["status"] == "REQUIRES_COMMISSIONING"
    from ems.prices.providers import PricePoint

    async def plan_now():                                      # every configuration change starts a fresh optimizer
        now = rt.now().replace(minute=0, second=0, microsecond=0)
        rt.prices.add_points([PricePoint(now + timedelta(minutes=15 * i), 0.05 if i < 4 else 0.30, 15)
                              for i in range(4 * 30)], "test")
        plan = await rt.optimizer.run(rt.engine.last_snapshot, rt.now(), "test")
        assert plan.ok and did in plan.inputs_summary["hot_water"], plan.message
        assert rt.optimizer.current_slot(rt.now())["dhw_w"][did] > 0          # cheap now: heat now
    assert (await c.put(f"/api/v1/devices/{did}/commissioning", json={"level": "shadow"})).status_code == 200
    await plan_now()
    await rt.tick_once()
    assert rt.engine.last_decisions[did]["value"] == "boost"
    assert (await c.put(f"/api/v1/devices/{did}/commissioning", json={"level": "limited"})).status_code == 200, \
        (await c.get(f"/api/v1/devices/{did}/commissioning")).json()["levels"]["limited"]
    await plan_now()
    before = len(rt.lab.write_log)
    await rt.tick_once()
    writes = [w for w in rt.lab.write_log[before:] if w[0] == "boiler"]
    assert writes and writes[-1][2] == [1], rt.engine.last_decisions.get(did)       # contact closed: 'heat now'


# ------------------------------------------------------------------------------------------ a full day
async def test_full_day_pv_battery_ev_and_hot_water():
    from ems.control.optimizing import OptimizingController
    from ems.forecasting.service import ForecastService
    from ems.optimizer.service import OptimizerService
    from ems.prices.providers import PricePoint
    from ems.prices.service import PriceService
    from ems.simulator.runner import SimulationRunner
    from ems.tariffs import TariffEngine
    from test_e2e_scenarios import PinnedWeather

    start = local(2026, 6, 15, 0, 0)
    devs = devices(40, ev=True) + [_boiler_device()]
    devs[3]["params"].update({"departure": "07:30", "target_soc_pct": 80, "max_current_a": 16,
                              "sim": {"arrive": "18:00", "depart": "07:30", "arrival_soc_pct": 30}})
    devs[3]["phase"] = "3P"
    cfg = make_config(devs, tariff=TARIFF, battery={"grid_charging_allowed": True})

    def price(ts):
        h = ts.astimezone(AMS).hour
        return 0.40 if 17 <= h < 21 else (0.02 if 11 <= h < 15 else (0.12 if h < 6 else 0.22))

    runner = SimulationRunner(cfg, start, step_s=30)
    prices = PriceService(None, "TEST", None)
    t = start.astimezone(UTC) - timedelta(hours=1)
    prices.add_points([PricePoint(t + timedelta(minutes=15 * i), price(t + timedelta(minutes=15 * i)), 15)
                       for i in range(4 * 50)], "test")
    fc = ForecastService(cfg, None, PinnedWeather(runner.site.env))
    await fc.refresh_weather(start)
    caps = {i: d.driver.capabilities() for i, d in runner.devices.devices.items()}
    opt = OptimizerService(cfg, prices, TariffEngine(cfg.tariff, prices.spot, cfg.site.timezone), fc, caps)
    runner.engine.controller = OptimizingController(opt)
    plans = []

    async def replan(r):
        await r.engine.observe()
        plans.append(await opt.run(r.engine.last_snapshot, r.clock.now(), "uur"))
    for hour in range(24):
        runner.at(start + timedelta(hours=hour, seconds=30), replan)
    result = await runner.run(timedelta(days=1))
    s = result.summary
    assert all(p.ok for p in plans), [p.message for p in plans if not p.ok]
    # energy balance over the day (simulated meter vs. what every device used / produced)
    used = s.base_load_kwh + s.heat_pump_kwh + s.ev_kwh + s.hot_water_kwh + s.battery_charged_kwh \
        - s.battery_discharged_kwh - s.pv_kwh
    assert s.import_kwh - s.export_kwh == pytest.approx(used, abs=0.005)      # 7 terms rounded to 0.001 kWh
    # per time step: phase currents within 3 x 25 A
    assert s.phase_overload_s == 0
    assert all(max(r["l1_a"], r["l2_a"], r["l3_a"]) <= 25.0 for r in result.rows)
    # hot water comfort held and heating happened in the cheap or sunny hours
    tank = runner.site.components["boiler"]
    assert tank.min_tank_c >= 45.0 - 0.5
    # The plan puts the hot-water heating it chooses in cheap quarters or on solar surplus (grid <= 0); the rest keeps
    # the comfort level right after the morning tapping ...
    day = [r for r in plans[0].slots if datetime.fromisoformat(r["start"]) < start + timedelta(days=1)]
    heat = [r for r in day if r["dhw_w"]["boiler"] > 0]
    cheap_or_sun = [r for r in heat if r["import_price"] <= 0.12 or r["grid_w"] <= 0]
    assert len(cheap_or_sun) > len(heat) / 2, [(r["start"], r["import_price"], r["grid_w"]) for r in heat]
    peak = [(r["start"], r["grid_w"], r["battery_w"], r["pv_w"]) for r in heat if r["import_price"] >= 0.40]
    assert all(g <= 1 for _, g, _, _ in peak), peak       # in the evening peak only on PV/battery, never from the grid
    # ... and the boiler really uses more in the sunny/cheap middle of the day than in the evening peak. (Its own
    # thermostat may still reheat after tapping when it falls below its setpoint — that is allowed.)
    hot = [datetime.fromisoformat(r["timestamp"]).astimezone(AMS).hour for r in result.rows if r["hot_water_w"] > 0]
    assert sum(1 for h in hot if 9 <= h < 16) > sum(1 for h in hot if 17 <= h < 21), hot
    # afterwards: which devices were controlled, why, and on what data
    by_dev = {}
    for e in result.journal.recent:
        by_dev.setdefault(e.device, []).append(e)
    assert {"bat", "boiler"} <= set(by_dev)
    for dev in ("bat", "boiler"):
        assert all(e.reasons for e in by_dev[dev])
        assert any("prijs" in " ".join(e.reasons).lower() for e in by_dev[dev])
