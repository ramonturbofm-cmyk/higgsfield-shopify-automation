"""Catalog status per entry, straight from devices/library/manufacturers.json.

    python tools/catalog_status.py            # Markdown table on stdout
    python tools/catalog_status.py --summary  # counts only

direct          the model has its own driver in Energy Manager (support "supported" or "read_only")
tussenstap      no own driver, but a route via a standard or gateway (SunSpec, SG Ready/PV-contact relay,
                Shelly relay, Home Assistant)
ontbreekt       nothing usable in this version
Simulator-only entries (Testomgeving) are left out.
"""

from __future__ import annotations

import json
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / "backend" / "ems" / "devices" / "library" / "manufacturers.json"
ROUTE_LABEL = {"sunspec": "SunSpec", "sgready": "SG Ready-relais", "pvcontact": "PV-contact-relais",
               "shelly": "Shelly-relais", "homeassistant": "Home Assistant"}


def rows() -> list[dict]:
    data = json.loads(CATALOG.read_text(encoding="utf-8"))
    out = []
    for e in data["entries"]:
        for m in e["models"]:
            if m.get("support") == "simulator":
                continue
            alts = [ROUTE_LABEL.get(a, a) for a in m.get("alternatives", [])]
            if (m.get("driver_id") or m.get("profile_id")) and m.get("support") in ("supported", "read_only",
                                                                                    "community_read_only"):
                status = "direct" + (" (alleen uitlezen)" if m["support"] != "supported" else "")
            elif alts:
                status = "tussenstap"
            else:
                status = "ontbreekt"
            out.append({"manufacturer": e["manufacturer"], "model": m["model"],
                        "categories": ", ".join(m.get("categories", e.get("categories", []))),
                        "status": status, "driver": m.get("driver_id") or m.get("profile_id") or "",
                        "via": ", ".join(alts)})
    return out


def main() -> int:
    rs = rows()
    count = Counter(r["status"].split(" ")[0] for r in rs)
    if "--summary" in sys.argv:
        print(f"{len(rs)} echte apparaatregels: " + ", ".join(f"{k} {v}" for k, v in sorted(count.items())))
        return 0
    print("| Fabrikant | Model | Soort | Status | Driver | Via tussenstap |")
    print("|---|---|---|---|---|---|")
    for r in rs:
        print(f"| {r['manufacturer']} | {r['model']} | {r['categories']} | {r['status']} | {r['driver']} | {r['via']} |")
    print()
    print(f"Totaal {len(rs)}: " + ", ".join(f"{k} {v}" for k, v in sorted(count.items())))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
