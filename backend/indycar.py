"""IndyCar: a timing tower during IndyCar sessions, and its pages around a race.

Two free sources, no key, no login:
- live timing: IndyCar's own Race Control page reads a JSON file from a
  public blob, timingscoring-ris.json, rewritten every few seconds while a
  session runs. It carries positions, gaps, lap times, tyres, pit stops,
  laps since the last stop and the flag; no race control messages;
- the season, standings and the last result: ESPN's public API. ESPN has
  each race's day, not its practice and qualifying times.

So the tower doesn't wait for a schedule: across a race weekend the file is
watched, and the tower shows while a session is writing to it, and for a
while after its flag. F1 comes first, then MotoGP. The spoiler delay and
recording work as they do for F1.
"""

import asyncio
import json
import logging
import re
import time
import unicodedata
from collections import deque
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path

import httpx

from . import config, flags

log = logging.getLogger("raceboard.indycar")

BLOB = "https://indycar.blob.core.windows.net/racecontrol"
TIMING = f"{BLOB}/timingscoring-ris.json"
DRIVERS = f"{BLOB}/driversfeed.json"
ESPN = "https://site.api.espn.com/apis/site/v2/sports/racing/irl/scoreboard"
ESPN_STANDINGS = "https://site.web.api.espn.com/apis/v2/sports/racing/irl/standings"
HEADERS = {"User-Agent": "RaceBoard (https://github.com/gonzalu/RaceBoard)"}
DATA = Path(__file__).resolve().parent.parent / "data"
CACHE = DATA / "indycar.json"
RECORD_DIR = DATA / "recordings"

POLL_S = 4                  # while a session is writing to the file
WATCH_S = 30                # the rest of a race weekend
SLOW_S = 1800               # season, standings, results
NEAR = timedelta(days=7)    # IndyCar's pages show this close to a race, either side
WEEKEND = (timedelta(days=3), timedelta(days=1))   # watch the timing file from, until the race day
LIVE_GAP = timedelta(minutes=3)   # no write for this long: the session isn't running
SERIES_SKIP = {"L"}         # Indy NXT shares the file; "L", from its Lights days

RUNNING_FLAGS = {"GREEN", "YELLOW", "RED", "WHITE"}
ENGINE_COLOURS = {"Honda": "e40521", "Chevrolet": "d4a017"}
OUT_WORDS = ("contact", "mechanical", "accident", "retired", "off course", "dnf", "dns", "disq")

_d = {"calendar": [], "standings": [], "standings_round": None, "result": None,
      "engines": {}, "codes": {}, "season": None}
_live = {"buf": deque(), "latest": None, "modified": None, "rec": None, "rec_name": None, "last_line": None}


def _load():
    try:
        _d.update(json.loads(CACHE.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        pass


def _save():
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    CACHE.write_text(json.dumps(_d), encoding="utf-8")


_load()


def _json(r):
    # the blob's files start with a byte order mark
    return json.loads(r.content.decode("utf-8-sig"))


def _plain(s):
    """Accents off, for the panel's ASCII font: 'Bäl' -> 'Bal'."""
    return unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode()


def _code(last):
    """ESPN's three letters where it has the driver, else the surname's first three."""
    key = _plain(last).lower()
    return _plain(_d["codes"].get(key) or "") or "".join(ch for ch in _plain(last).upper() if ch.isalpha())[:3]


def _flag(alt):
    return flags.country(alt)


def _short(name):
    """'Firestone Grand Prix of St. Petersburg' -> 'ST. PETERSBURG'; 'Indianapolis 500
    presented by Gainbridge' -> 'INDIANAPOLIS 500'."""
    n = re.sub(r"\s+presented by.*$", "", name or "", flags=re.I)
    m = re.search(r"grand prix of (.+)$", n, flags=re.I)
    return (m.group(1) if m else n).strip().upper()


# ---- season, standings, results (ESPN) ----

async def _espn(c):
    year = datetime.now(timezone.utc).year
    r = await c.get(ESPN, params={"season": year})
    r.raise_for_status()
    board = r.json()
    league = (board.get("leagues") or [{}])[0]
    cal = []
    for i, e in enumerate(league.get("calendar") or []):
        cal.append({"round": i + 1, "season": (league.get("season") or {}).get("year") or year,
                    "name": e.get("label") or "", "utc": e.get("startDate")})
    if cal:
        _d["calendar"] = cal

    s = (await c.get(ESPN_STANDINGS)).json()
    entries = ((s.get("children") or [s])[0].get("standings") or {}).get("entries") or []
    codes, standings, played = {}, [], 0
    for x in entries:
        a = x.get("athlete") or {}
        stats = {st.get("name"): st for st in x.get("stats") or [] if st.get("name")}
        last = (a.get("displayName") or "").split(" ")[-1]
        if a.get("abbreviation"):
            codes[_plain(last).lower()] = a["abbreviation"]
        played = max(played, sum(1 for st in x.get("stats") or [] if st.get("played")))
        standings.append({
            "pos": int((stats.get("rank") or {}).get("value") or 0) or None,
            "code": _plain(a.get("abbreviation") or last[:3].upper()),
            "flag": _flag((a.get("flag") or {}).get("alt")),
            "points": (stats.get("championshipPts") or {}).get("displayValue") or "0",
            "colour": ENGINE_COLOURS.get(_d["engines"].get(_plain(last).lower()), "ffffff"),
            "change": 0,
        })
    standings.sort(key=lambda x: x["pos"] or 99)
    if standings:
        _d["codes"].update(codes)
        _d["standings"], _d["standings_round"] = standings, played or None

    # the scoreboard with no date is the latest race, in finishing order
    ev = (board.get("events") or [None])[0]
    if ev and ev.get("competitions"):
        rows = []
        for x in sorted(ev["competitions"][0].get("competitors") or [], key=lambda x: x.get("order") or 99):
            a = x.get("athlete") or {}
            last = (a.get("displayName") or "").split(" ")[-1]
            rows.append({"pos": str(x.get("order") or ""), "code": _code(last),
                         "flag": _flag((a.get("flag") or {}).get("alt")),
                         "colour": ENGINE_COLOURS.get(_d["engines"].get(_plain(last).lower()), "ffffff"),
                         "result": "WINNER" if x.get("winner") else ""})
        _d["result"] = {"name": _short(ev.get("name")), "rows": rows}
    _save()


async def _drivers(c):
    d = _json(await c.get(DRIVERS))
    for x in ((d.get("drivers") or {}).get("driver") or []):
        if x.get("lastname") and x.get("engine"):
            _d["engines"][_plain(x["lastname"]).lower()] = x["engine"]


# ---- live timing ----

def _record(snap):
    if not config.RECORD:
        return
    hb = (snap.get("timing_results") or {}).get("heartbeat") or {}
    sess = re.sub(r"\W+", "_", hb.get("SessionName") or "session").strip("_")
    name = f"{datetime.now().strftime('%Y-%m-%d')}_IndyCar_{sess}.jsonl"
    line = json.dumps(snap, separators=(",", ":"))
    if line == _live["last_line"]:
        return
    _live["last_line"] = line
    if _live["rec_name"] != name:
        if _live["rec"]:
            _live["rec"].close()
        RECORD_DIR.mkdir(parents=True, exist_ok=True)
        _live["rec"], _live["rec_name"] = open(RECORD_DIR / name, "a", encoding="utf-8"), name
        log.info("indycar: recording %s", name)
    _live["rec"].write(f'{{"t":{time.time():.3f},"d":{line}}}\n')
    _live["rec"].flush()


def _take(snap):
    hb = (snap.get("timing_results") or {}).get("heartbeat") or {}
    if hb.get("Series") in SERIES_SKIP or not (snap.get("timing_results") or {}).get("Item"):
        return
    _live["buf"].append((time.time(), snap))
    _record(snap)


def _current():
    """The newest snapshot old enough to show, under the spoiler delay, and
    when the feed wrote it (board time)."""
    buf, cutoff = _live["buf"], time.time() - config.DELAY_S
    while len(buf) > 1 and buf[1][0] <= cutoff:
        buf.popleft()
    if buf and buf[0][0] <= cutoff:
        _live["latest"] = buf[0][1]
        _live["modified"] = datetime.fromtimestamp(buf[0][0], timezone.utc)
    return _live["latest"]


async def _replay():
    """Play an IndyCar recording into the board, at RACEBOARD_REPLAY_SPEED."""
    lines = [json.loads(x) for x in Path(config.INDYCAR_REPLAY).read_text(encoding="utf-8").splitlines() if x.strip()]
    if not lines:
        return
    log.info("indycar: replaying %s (%d snapshots)", config.INDYCAR_REPLAY, len(lines))
    t0, started = lines[0]["t"], time.monotonic()
    for m in lines:
        wait = (m["t"] - t0) / (config.REPLAY_SPEED or 1) - (time.monotonic() - started)
        if wait > 0:
            await asyncio.sleep(wait)
        _live["latest"] = m["d"]
        _live["modified"] = datetime.now(timezone.utc)


def _race_weekend(now):
    for e in _d["calendar"]:
        try:
            day = datetime.fromisoformat(e["utc"].replace("Z", "+00:00"))
        except (KeyError, ValueError, AttributeError):
            continue
        if day - WEEKEND[0] <= now <= day + WEEKEND[1]:
            return e
    return None


async def run():
    if not config.INDYCAR:
        return
    if config.INDYCAR_REPLAY:
        asyncio.create_task(_replay())
    async with httpx.AsyncClient(timeout=20, headers=HEADERS) as c:
        next_slow, modified = 0.0, None
        while True:
            try:
                if time.monotonic() >= next_slow:
                    await _drivers(c)
                    await _espn(c)
                    next_slow = time.monotonic() + SLOW_S
                now = datetime.now(timezone.utc)
                if _race_weekend(now) and not config.INDYCAR_REPLAY:
                    # only fetch the file when it has changed
                    h = {"If-Modified-Since": modified} if modified else {}
                    r = await c.get(TIMING, headers=h)
                    if r.status_code == 200:
                        modified = r.headers.get("Last-Modified")
                        written = parsedate_to_datetime(modified) if modified else now
                        if now - written <= LIVE_GAP:   # a session is writing to it
                            _take(_json(r))
                    fresh = _live["buf"] and time.time() - _live["buf"][-1][0] < LIVE_GAP.total_seconds()
                    await asyncio.sleep(POLL_S if fresh else WATCH_S)
                else:
                    await asyncio.sleep(60)
            except asyncio.CancelledError:
                raise
            except Exception as ex:   # noqa: BLE001 - keep the last good data
                log.warning("indycar: %s: %s", type(ex).__name__, ex)
                await asyncio.sleep(60)


# ---- what the board shows ----

def _secs(v):
    """'1:21.4164' / '21:00' / '1:02:03' -> seconds; None if not a time."""
    try:
        parts = [float(p) for p in str(v).split(":")]
    except ValueError:
        return None
    s = 0.0
    for p in parts:
        s = s * 60 + p
    return s


def _time(v):
    """A lap time as the board writes it: '1:21.4164' -> '1:21.416'."""
    s = _secs(v)
    if not s:
        return ""
    m, sec = divmod(s, 60)
    return f"{int(m)}:{sec:06.3f}" if m else f"{sec:.3f}"


def _gap(v):
    """'0.3159' -> '+0.316'; '1 Lap' -> '+1 LAP'; 0 -> ''."""
    v = str(v or "").strip()
    try:
        f = float(v)
        return f"+{f:.3f}" if f > 0 else ""
    except ValueError:
        return ("+" + v.upper()) if v and v[0].isdigit() else v.upper()


def timing(now=None):
    """The timing board, in the same shape as F1's, while an IndyCar session
    is on or just finished; otherwise None."""
    if not config.INDYCAR:
        return None
    snap = _current()
    if not snap:
        return None
    now = now or datetime.now(timezone.utc)
    tr = snap.get("timing_results") or {}
    hb = tr.get("heartbeat") or {}
    items = sorted(tr.get("Item") or [], key=lambda x: x.get("overallRank") or x.get("rank") or 99)
    flag = (hb.get("currentFlag") or hb.get("SessionStatus") or "").upper()
    typ = {"R": "Race", "Q": "Qualifying"}.get(hb.get("SessionType"), "Practice")
    laps_run = max((int(_secs(x.get("laps")) or 0) for x in items), default=0)
    running = flag in RUNNING_FLAGS
    finished = flag == "CHECKERED" or (not running and laps_run > 0)
    # how long it stays up after the session: as F1's
    hold = timedelta(minutes=config.RESULT_HOLD_MIN if typ == "Race" else config.PRACTICE_HOLD_MIN)
    since = now - (_live["modified"] or now)
    if not config.INDYCAR_REPLAY and (since > (LIVE_GAP if running else hold) or not (running or finished)):
        return None

    rows = []
    for i, x in enumerate(items):
        last = x.get("lastName") or ""
        status = str(x.get("status") or "").lower()
        on_track = str(x.get("onTrack")).lower() == "true"
        out = any(w in status for w in OUT_WORDS)
        tyre = {"P": "P", "A": "A", "W": "W"}.get(str(x.get("Tire") or "").upper(), "")
        rows.append({
            "num": str(x.get("no") or ""),
            "number": str(x.get("no") or ""),
            "pos": x.get("overallRank") or x.get("rank") or (i + 1),
            "tla": _code(last),
            "colour": ENGINE_COLOURS.get(_d["engines"].get(_plain(last).lower()), "ffffff"),
            "team": x.get("team") or "",
            "tyre": tyre, "tyre_laps": x.get("sincePitLap") if tyre else None,
            "pits": x.get("pitStops"),
            "in_pit": running and not on_track and not out,
            "pit_out": False, "retired": out, "stopped": False, "out": False,
            "last": _time(x.get("lastLapTime")),
            "best": _time(x.get("bestLapTime")),
            "fastest": False,
            "laps_done": int(_secs(x.get("laps")) or 0),
            "gap": _gap(x.get("diff")),
            "interval": _gap(x.get("gap")),
        })
        if typ == "Race":
            grid = x.get("startPosition") or None
            rows[-1]["grid"] = grid
            rows[-1]["gained"] = grid - rows[-1]["pos"] if grid and rows[-1]["pos"] else None
    bests = [(_secs(x.get("bestLapTime")) or 1e9, i) for i, x in enumerate(items)]
    if bests and min(bests)[0] < 1e9:
        rows[min(bests)[1]]["fastest"] = True

    track = {"text": "CHEQUERED FLAG", "colour": "white", "code": ""} if finished and not running \
        else {"text": "YELLOW FLAG", "colour": "yellow", "code": "4"} if flag == "YELLOW" \
        else {"text": "RED FLAG", "colour": "red", "code": "5"} if flag == "RED" \
        else {"text": "WHITE FLAG", "colour": "white", "code": ""} if flag == "WHITE" \
        else {"text": "GREEN", "colour": "green", "code": "1"}
    total = next((int(_secs(hb[k]) or 0) for k in ("totalLaps", "TotalLaps", "scheduledLaps") if hb.get(k)), None)
    lap = laps_run if finished else laps_run + 1
    remaining = None if typ == "Race" else (int(_secs(hb.get("overallTimeToGo")) or 0) or None)
    return {
        "series": "indycar",
        "meeting": f"INDYCAR {_short(hb.get('eventName'))}".strip(),
        "session": (hb.get("SessionName") or "").upper().replace("QUALIFICATIONS", "QUALIFYING"),
        "type": typ,
        "status": "Finished" if finished and not running else "Started",
        "track": track,
        "lap": min(lap, total) if total else lap if typ == "Race" else None,
        "laps": total if typ == "Race" else None,
        "remaining_s": remaining,
        "starts_in_s": None,
        "rows": rows,
        "race_control": [],
        "weather": {"air": None, "track": None, "rain": False},
    }


def idle(now=None):
    """IndyCar's between-sessions pages, close to a race; None the rest of the year."""
    if not config.INDYCAR or not _d["calendar"]:
        return None
    now = now or datetime.now(timezone.utc)

    def day(e):
        return datetime.fromisoformat(e["utc"].replace("Z", "+00:00"))

    nxt = next((e for e in _d["calendar"] if day(e) + timedelta(hours=4) > now), None)
    last = next((e for e in reversed(_d["calendar"]) if day(e) + timedelta(hours=4) <= now), None)
    near_next = nxt and day(nxt) - now <= NEAR
    near_last = last and now - day(last) <= NEAR
    if not (near_next or near_last):
        return None
    out = {"standings": _d["standings"], "standings_round": _d["standings_round"], "result": _d["result"], "next": None}
    if near_next:
        name = _short(nxt["name"])
        out["next"] = {"series": "INDYCAR", "round": nxt["round"], "season": nxt["season"],
                       "name": name, "circuit": nxt["name"],
                       "flag": "ca" if "TORONTO" in name else "us",
                       "sessions": [{"code": "RAC", "name": "RACE", "utc": nxt["utc"], "len_s": 3 * 3600}]}
    return out
