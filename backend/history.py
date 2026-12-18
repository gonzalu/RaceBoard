"""Every Grand Prix winner since 1950, for the track and "on this day" pages.

One list of about 1,200 races from Jolpica, fetched in pages of 100 and kept
in data/history.json so a restart doesn't fetch it again. Refreshed weekly,
which picks up each new winner.
"""

import asyncio
import json
import logging
import math
import time
import unicodedata
from collections import Counter
from pathlib import Path

from . import config

log = logging.getLogger("raceboard.history")

CACHE = Path(__file__).resolve().parent.parent / "data" / "history.json"
MAX_AGE_S = 7 * 24 * 3600
PAGE = 100
VERSION = 2   # bump when the fields kept per race change, to fetch again

# The first season of each track's current layout, where an older, shorter or
# faster one would otherwise hold the lap record. Jolpica has fastest laps
# from 2004 on.
LAYOUT_SINCE = {"bahrain": 2005, "catalunya": 2007, "silverstone": 2010, "spa": 2007,
                "albert_park": 2022, "yas_marina": 2021}
OTHER_LAYOUT = {"Sakhir Grand Prix"}   # 2020, on Bahrain's short outer circuit

_races = []
_records = {}   # circuitId -> (races held there when fetched, record or None)


def _code(driver):
    return driver.get("code") or driver["familyName"][:3].upper()


def _load():
    global _races
    try:
        data = json.loads(CACHE.read_text(encoding="utf-8"))
        if data.get("v") != VERSION:
            return 0
        _races = data["races"]
        return data.get("fetched", 0)
    except (OSError, ValueError, KeyError):
        return 0


async def refresh(c):
    """Fetch the whole winners list unless the cached copy is recent."""
    global _races
    fetched = _load()
    if _races and time.time() - fetched < MAX_AGE_S:
        return
    races, offset, total = {}, 0, 1
    while offset < total:
        r = await c.get(f"{config.JOLPICA}/results/1.json", params={"limit": PAGE, "offset": offset})
        r.raise_for_status()
        d = r.json()["MRData"]
        total = int(d["total"])
        for race in d["RaceTable"]["Races"]:
            key = (race["season"], race["round"])
            if key in races:   # a shared drive: two winners, keep the first
                continue
            w = race["Results"][0]
            races[key] = {
                "season": int(race["season"]), "round": int(race["round"]),
                "name": race["raceName"], "date": race["date"],
                "circuitId": race["Circuit"]["circuitId"],
                "locality": race["Circuit"]["Location"]["locality"],
                "code": _code(w["Driver"]),
                "driver": w["Driver"]["familyName"],
                "team": w["Constructor"]["constructorId"],
                "driverId": w["Driver"]["driverId"],
                "points": float(w.get("points") or 0),
                "url": race.get("url"),
            }
        offset += PAGE
        await asyncio.sleep(1)   # Jolpica asks for a few requests a second at most
    _races = sorted(races.values(), key=lambda x: (x["season"], x["round"]))
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    CACHE.write_text(json.dumps({"v": VERSION, "fetched": time.time(), "races": _races}), encoding="utf-8")
    log.info("history: %d races", len(_races))


def at_circuit(circuit_id):
    """What has happened at this track: first GP, how many, who wins here."""
    here = [r for r in _races if r["circuitId"] == circuit_id]
    if not here:
        return None
    wins = Counter(r["driver"] for r in here).most_common()
    top = wins[0] if wins and wins[0][1] > 1 else None
    return {
        "first": here[0]["season"],
        "count": len(here),
        "most_wins": {"driver": top[0].upper(), "wins": top[1]} if top else None,
        "recent": [{"season": r["season"], "code": r["code"], "team": r["team"]} for r in here[-5:][::-1]],
    }


def _name(driver):
    """A surname the panel's plain ASCII font can draw."""
    name = driver["familyName"].replace("Pablo Montoya", "Montoya")
    return unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode().upper()


def _lap_s(text):
    m, _, s = text.rpartition(":")
    return int(m or 0) * 60 + float(s)


async def fetch_record(c, circuit_id):
    """The fastest race lap on this track's current layout, kept until the next race there."""
    held = sum(r["circuitId"] == circuit_id for r in _races)
    if circuit_id in _records and _records[circuit_id][0] == held:
        return
    r = await c.get(f"{config.JOLPICA}/circuits/{circuit_id}/fastest/1/results.json", params={"limit": PAGE})
    r.raise_for_status()
    best = None
    for race in r.json()["MRData"]["RaceTable"]["Races"]:
        x = race["Results"][0]
        lap = ((x.get("FastestLap") or {}).get("Time") or {}).get("time")
        season = int(race["season"])
        if not lap or race["raceName"] in OTHER_LAYOUT or season < LAYOUT_SINCE.get(circuit_id, 0):
            continue
        if not best or _lap_s(lap) < _lap_s(best["time"]):
            best = {"time": lap, "driver": _name(x["Driver"]), "season": season,
                    "team": x["Constructor"]["constructorId"]}
    _records[circuit_id] = (held, best)


def facts(circuit_id, length_m):
    """The track in numbers: laps, distance, lap record, last winner."""
    out = {"record": _records.get(circuit_id, (0, None))[1]}
    if length_m:
        # the rule for a Grand Prix: the fewest laps to pass 305 km, 260 in Monaco
        out["length_m"] = length_m
        out["laps"] = math.ceil((260000 if circuit_id == "monaco" else 305000) / length_m)
    here = [r for r in _races if r["circuitId"] == circuit_id]
    if here:
        w = here[-1]
        out["winner"] = {"driver": _name({"familyName": w["driver"]}), "season": w["season"], "team": w["team"]}
    return out if len(out) > 1 or out["record"] else None


def races():
    """Every Grand Prix winner, oldest first."""
    return _races
