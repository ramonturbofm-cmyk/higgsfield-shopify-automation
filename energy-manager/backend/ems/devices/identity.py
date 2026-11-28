"""One physical device, one controller.

The same device can be reachable through several routes (e.g. a charger through the manufacturer's cloud, through
Modbus and through Home Assistant). Each configured device gets *identity keys*:

* ``serial:<manufacturer>:<serial>`` — the identity the device itself reported in the wizard test
  (``params.identity``), and
* the driver's own key (``DeviceDriver.identity_of(config)``), e.g. ``zaptec:installation:<id>`` — one Zaptec
  installation has one controllable limit, whichever charger device it is reached through.

Two devices that share a key are the same physical device. Rules:

* adding a second route is refused unless the installer confirms it; the second route then stays read-only
  (``params.second_route_of``), so it is never counted as a separate controllable device;
* only one of them may be in a controlling commissioning level (limited / full) at a time.

Routes without any identity (a Home Assistant entity mapping, a manual Modbus map) cannot be matched
automatically; the Home Assistant route therefore keeps its explicit "not also controlled directly" confirmation.
"""

from __future__ import annotations

CONTROLLING = ("limited", "full")


def identity_keys(cfg, registry=None) -> set[str]:
    keys: set[str] = set()
    ident = (cfg.params or {}).get("identity") or {}
    serial = str(ident.get("serial") or "").strip()
    if serial:
        keys.add(f"serial:{str(ident.get('manufacturer') or '').strip().lower()}:{serial.lower()}")
    if registry is not None:
        try:
            cls = registry.get(cfg.driver)
        except KeyError:
            cls = None
        fn = getattr(cls, "identity_of", None)
        if fn is not None:
            try:
                k = fn(cfg)
            except Exception:   # noqa: BLE001 — an incomplete configuration simply has no identity yet
                k = None
            if k:
                keys.add(str(k))
    return keys


def same_device(config, cfg, registry=None) -> list:
    """Other configured devices that are the same physical device as ``cfg``."""
    mine = identity_keys(cfg, registry)
    if not mine:
        return []
    return [d for d in config.devices if d.id != cfg.id and identity_keys(d, registry) & mine]


def controlling_twin(config, cfg, registry=None):
    """Another route to the same device that already controls it (limited/full), or None."""
    return next((d for d in same_device(config, cfg, registry) if d.control_level in CONTROLLING), None)
