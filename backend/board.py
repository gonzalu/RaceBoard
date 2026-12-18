"""Turn the raw feed state into what the panel draws.

The feed's shapes differ by session type (a race has gaps and intervals,
practice has a fastest-lap table, qualifying has one of those per part), so
they are all folded into one row shape here and the panel never has to care.
"""

import re
from datetime import datetime, timedelta, timezone

from . import config
from .livetiming import parse_utc

TRACK = {
    "1": ("GREEN", "green"), "2": ("YELLOW FLAG", "yellow"), "3": ("", "green"),
    "4": ("SAFETY CAR", "yellow"), "5": ("RED FLAG", "red"),
    "6": ("VIRTUAL SAFETY CAR", "yellow"), "7": ("VSC ENDING", "yellow"),
}
FINISHED = {"Finished", "Finalised", "Ends"}
RUNNING = {"Started", "Aborted"}

# A red flag runs from SessionStatus "Aborted" until the session is "Started"
# again, often through a minute of "Inactive" before the restart. TrackStatus
# goes back to all clear well before then, so it can't be trusted alone.
_last_active = {"status": None}


def _suspended(status):
    if status != "Inactive":
        _last_active["status"] = status
        return status == "Aborted"
    return _last_active["status"] == "Aborted"


def _remaining(clock, now):
    """The session clock now. F1 sends it only when it starts, stops or jumps
    (a session extended after a red flag, say) and says whether it's running;
    in between it is run on from the moment it was sent, whatever the status."""
    remaining = _hms(clock.get("Remaining"))
    at = parse_utc(clock.get("Utc"))
    if remaining is None or not clock.get("Extrapolating") or not at:
        return remaining
    return max(0, remaining - int((now - at).total_seconds()))


def _lap_pos(line):
    """How far round the lap a car is, 0 to 1, from the mini-sectors it has
    passed: the feed marks each one as the car crosses it and clears them all
    at the line. A mini-sector is about 200 m. None before it has set any."""
    sectors = _list(line.get("Sectors"))
    last = None
    for i, sec in enumerate(sectors):
        segs = _list((sec or {}).get("Segments"))
        for j, seg in enumerate(segs):
            if (seg or {}).get("Status"):
                last = (i, j + 1, len(segs))
    if not last or not sectors:
        return None
    i, done, n = last
    return round((i + done / n) / len(sectors), 4)


_seen = {}   # car number -> (lap_pos, when it got there)


def _lap_s(v):
    """'1:28.021' -> 88.021"""
    try:
        m, s = v.split(":")
        return int(m) * 60 + float(s)
    except (AttributeError, ValueError):
        return None


def _lap_pos_now(num, line, lap_s, now):
    """_lap_pos run on through the mini-sector the car is in, at the pace of
    its last lap (lap_s), so the cars sharing one (four or five of them, in a
    close race) spread out instead of sitting on one LED. Never past the next
    one."""
    pos = _lap_pos(line)
    if pos is None:
        _seen.pop(num, None)
        return None
    prev = _seen.get(num)
    if not prev or prev[0] != pos:
        _seen[num] = prev = (pos, now)
    if not lap_s:
        return pos
    sectors = _list(line.get("Sectors"))
    n = max(1, sum(len(_list((s or {}).get("Segments"))) for s in sectors))
    step = 1 / n
    ran = (now - prev[1]).total_seconds() / lap_s
    return round(min(pos + min(ran, step * 0.95), 0.9999), 4)


_CAR = re.compile(r"\bCARS? ((?:\d{1,2} \([A-Z]{3}\)(?:,? AND |, )?)+)")
_NUM = re.compile(r"(\d{1,2}) \([A-Z]{3}\)")


def _steward_marks(msgs):
    """Each car's open stewards' business from race control's messages, in
    order: 'pen' for a penalty not yet served, 'inv' for an incident under
    investigation. Noted incidents, reviewed ones and served penalties drop
    off, as on the broadcast tower."""
    marks = {}
    for m in msgs:
        text = (m.get("Message") or "").upper()
        if "STEWARDS" not in text and "PENALTY" not in text:
            continue
        nums = [n for g in _CAR.findall(text) for n in _NUM.findall(g)]
        if not nums:
            continue
        if "PENALTY SERVED" in text:
            new = None
        elif "NO FURTHER" in text or "REVIEWED" in text:
            for n in nums:   # clears the investigation, not a penalty from another incident
                if marks.get(n) == "inv":
                    marks.pop(n)
            continue
        elif "PENALTY" in text and "WARNING" not in text:
            new = "pen"
        elif "UNDER INVESTIGATION" in text or "WILL BE INVESTIGATED" in text:
            new = "inv"
        else:
            continue
        for n in nums:
            if new:
                # a penalty stays until served, whatever comes after it
                if marks.get(n) != "pen" or new == "pen":
                    marks[n] = new
            else:
                marks.pop(n, None)
    return marks


def _list(v):
    """Feed lists sometimes arrive as index-keyed dicts; read both the same way."""
    if isinstance(v, list):
        return [x for x in v if x is not None]
    if isinstance(v, dict):
        return [v[k] for k in sorted(v, key=lambda k: int(k) if k.isdigit() else 0)]
    return []


def _session_window(info):
    """Scheduled start and end in UTC. The feed gives local time plus an offset."""
    try:
        off = info.get("GmtOffset") or "00:00:00"
        neg = off.startswith("-")
        h, m, s = (int(x) for x in off.lstrip("+-").split(":"))
        delta = timedelta(hours=h, minutes=m, seconds=s) * (-1 if neg else 1)
        start = datetime.fromisoformat(info["StartDate"]).replace(tzinfo=timezone.utc) - delta
        end = datetime.fromisoformat(info["EndDate"]).replace(tzinfo=timezone.utc) - delta
        return start, end
    except (KeyError, ValueError, TypeError):
        return None, None


_DELAYED = re.compile(r"\b(START|SESSION|RACE)\b.*\bDELAYED\b")


def _hms(s):
    try:
        h, m, sec = (int(float(x)) for x in s.split(":"))
        return h * 3600 + m * 60 + sec
    except (AttributeError, ValueError):
        return None


def _meeting_short(name):
    name = (name or "").upper()
    return name.replace(" GRAND PRIX", " GP")


def _session_label(info, part):
    name = (info.get("Name") or "").upper()
    if name.startswith("PRACTICE"):
        return "FP" + name.split()[-1]
    if name == "QUALIFYING":
        return f"Q{part}" if part else "QUALI"
    if name in ("SPRINT QUALIFYING", "SPRINT SHOOTOUT"):
        return f"SQ{part}" if part else "SPRINT QUALI"
    return name


def mode_for(feed):
    """'timing' while a session is on (or just finished), otherwise 'idle'."""
    st = feed.state
    info = st.get("SessionInfo") or {}
    lines = (st.get("TimingData") or {}).get("Lines")
    if not info or not lines:
        return "idle"
    if feed.replay:
        return "timing"
    status = (st.get("SessionStatus") or {}).get("Status") or info.get("SessionStatus")
    start, end = _session_window(info)
    now = feed.now()
    if status in RUNNING:
        return "timing"
    if not start:
        return "idle"
    if status not in FINISHED and start - timedelta(minutes=config.PRE_SESSION_MIN) <= now <= end:
        return "timing"
    hold = config.RESULT_HOLD_MIN if info.get("Type") == "Race" else config.PRACTICE_HOLD_MIN
    if status in FINISHED and now <= end + timedelta(minutes=hold):
        return "timing"
    return "idle"


def build(feed):
    st = feed.state
    info = st.get("SessionInfo") or {}
    td = st.get("TimingData") or {}
    status = (st.get("SessionStatus") or {}).get("Status") or info.get("SessionStatus")
    typ = info.get("Type") or ""
    is_race = typ == "Race"
    is_quali = typ == "Qualifying"
    part = td.get("SessionPart") if is_quali else None
    try:
        part = int(part) if part else None
    except (TypeError, ValueError):
        part = None

    drivers = st.get("DriverList") or {}
    app = (st.get("TimingAppData") or {}).get("Lines") or {}
    stats = (st.get("TimingStats") or {}).get("Lines") or {}

    # a lap time for cars with none of their own yet (out laps, lap 1): the
    # field's median, or about a lap of most circuits before anyone has one
    lines = [l for l in (td.get("Lines") or {}).values() if isinstance(l, dict)]
    times = sorted(t for t in (_lap_s((l.get("LastLapTime") or {}).get("Value")) for l in lines) if t)
    typical = times[len(times) // 2] if times else 90

    marks = _steward_marks(_list((st.get("RaceControlMessages") or {}).get("Messages")))

    rows = []
    for num, line in (td.get("Lines") or {}).items():
        if not isinstance(line, dict):
            continue
        d = drivers.get(num) or {}
        stints = _list((app.get(num) or {}).get("Stints"))
        stint = stints[-1] if stints else {}
        pos = line.get("Position")
        row = {
            "num": num,
            "pos": int(pos) if str(pos or "").isdigit() else None,
            "tla": d.get("Tla") or num,
            "colour": d.get("TeamColour") or "FFFFFF",
            "team": d.get("TeamName") or "",
            "tyre": (stint.get("Compound") or "")[:1].upper() if stint.get("Compound") not in (None, "UNKNOWN") else "",
            "tyre_laps": stint.get("TotalLaps"),
            "pits": line.get("NumberOfPitStops"),
            "in_pit": bool(line.get("InPit")),
            "pit_out": bool(line.get("PitOut")),
            "retired": bool(line.get("Retired")),
            "stopped": bool(line.get("Stopped")),
            # the race feed still carries qualifying's flag, so only believe it there
            "out": is_quali and bool(line.get("KnockedOut")),
            "last": (line.get("LastLapTime") or {}).get("Value") or "",
            "fastest": ((stats.get(num) or {}).get("PersonalBestLapTime") or {}).get("Position") == 1,
            "laps_done": line.get("NumberOfLaps"),
            "mark": marks.get(str(num)),
            "lap_pos": _lap_pos_now(num, line, _lap_s((line.get("LastLapTime") or {}).get("Value")) or typical,
                                    feed.now()),
        }
        if is_race:
            # places made or lost since the start; 0 on the grid means a pit lane start
            grid = str((app.get(num) or {}).get("GridPos") or "")
            row["grid"] = int(grid) if grid.isdigit() and grid != "0" else None
            row["gained"] = row["grid"] - row["pos"] if row["grid"] and row["pos"] else None
        if is_race:
            row["gap"] = line.get("GapToLeader") or ""
            row["interval"] = (line.get("IntervalToPositionAhead") or {}).get("Value") or ""
            row["best"] = (line.get("BestLapTime") or {}).get("Value") or ""
        elif is_quali:
            bests = _list(line.get("BestLapTimes"))
            lap_stats = _list(line.get("Stats"))
            i = (part or 1) - 1
            row["best"] = (bests[i].get("Value") if i < len(bests) and bests[i] else "") or ""
            s = lap_stats[i] if i < len(lap_stats) and lap_stats[i] else {}
            row["gap"] = s.get("TimeDiffToFastest") or ""
            row["interval"] = s.get("TimeDiffToPositionAhead") or ""
        else:
            row["best"] = (line.get("BestLapTime") or {}).get("Value") or ""
            row["gap"] = line.get("TimeDiffToFastest") or ""
            row["interval"] = line.get("TimeDiffToPositionAhead") or ""
        rows.append(row)
    rows.sort(key=lambda r: (r["pos"] is None, r["pos"] or 99))

    ts = st.get("TrackStatus") or {}
    code = str(ts.get("Status") or "")
    track_text, track_colour = TRACK.get(code, ("", "green"))
    suspended = _suspended(status)
    if status in FINISHED:
        track_text, track_colour = "CHEQUERED FLAG", "white"
    elif suspended:
        track_text, track_colour = TRACK["5"]
        code = "5"
    elif status == "Inactive":
        track_text, track_colour = "NOT STARTED", "white"

    remaining = _remaining(st.get("ExtrapolatedClock") or {}, feed.now())
    # before the session: seconds to its scheduled start, as the delayed board sees it
    start, _ = _session_window(info)
    starts_in = None
    if start and status not in RUNNING and status not in FINISHED:
        s = int((start - feed.now()).total_seconds())
        starts_in = s if s > 0 else None
    # A race's scheduled start is the formation lap; the feed only says
    # Started at lights out, so the lap between is the scheduled time passed
    # with the session still Inactive.
    formation = bool(is_race and start and status == "Inactive"
                     and timedelta(0) <= feed.now() - start <= timedelta(minutes=20))
    msgs = _list((st.get("RaceControlMessages") or {}).get("Messages"))
    delayed = status == "Inactive" and not starts_in and any(
        _DELAYED.search((m.get("Message") or "").upper()) for m in msgs)
    if delayed:
        track_text, formation = "START DELAYED", False
    elif formation:
        track_text = "FORMATION LAP"
    # race control switches overtake mode off at the start and around safety cars
    overtake = next((m["Message"].upper() for m in reversed(msgs)
                     if (m.get("Message") or "").upper() in ("OVERTAKE ENABLED", "OVERTAKE DISABLED")), "")
    rc = [{"text": m.get("Message", ""), "flag": m.get("Flag"), "cat": m.get("Category"),
           "utc": m.get("Utc")} for m in msgs[-5:]]

    lap = st.get("LapCount") or {}
    w = st.get("WeatherData") or {}
    return {
        "meeting": _meeting_short((info.get("Meeting") or {}).get("Name")),
        "circuit_key": ((info.get("Meeting") or {}).get("Circuit") or {}).get("Key"),
        "session": _session_label(info, part),
        "type": typ,
        "part": part,
        "status": status,
        "track": {"text": track_text, "colour": track_colour, "code": code},
        "lap": lap.get("CurrentLap"), "laps": lap.get("TotalLaps"),
        "remaining_s": remaining,
        "starts_in_s": starts_in,
        "formation": formation,
        "no_overtake": status == "Started" and overtake == "OVERTAKE DISABLED",
        "rows": rows,
        "race_control": rc,
        "weather": {"air": w.get("AirTemp"), "track": w.get("TrackTemp"),
                    "rain": str(w.get("Rainfall")) == "1"},
    }
