import asyncio
import hashlib
import logging
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles

from . import board, circuits, config, history, indycar, lore, motogp, schedule
from .alerts import Alerts
from .livetiming import Feed

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("raceboard")

FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"
feed = Feed()
alerts = Alerts()


def _tz():
    if config.TZ:
        try:
            from zoneinfo import ZoneInfo
            return ZoneInfo(config.TZ)
        except Exception:   # noqa: BLE001 - unknown zone or no tz database
            log.warning("unknown RACEBOARD_TZ %r, using server local time", config.TZ)
    return None


TZ = _tz()


def _local(iso):
    dt = datetime.fromisoformat(iso)
    dt = dt.astimezone(TZ) if TZ else dt.astimezone()
    return dt.strftime("%a %d %b %H:%M").upper()


def _brightness(mode, now):
    """Percent. Night hours dim the pages between sessions, never a session."""
    if config.NIGHT and mode != "timing":
        start, end = config.NIGHT
        m = now.hour * 60 + now.minute
        if (start <= m < end) if start < end else (m >= start or m < end):
            return config.NIGHT_BRIGHTNESS
    return config.BRIGHTNESS


def _build_id():
    """Fingerprint of the frontend, so a cast TV reloads itself after a deploy.

    A Chromecast loads the page once and keeps it for months; without this a
    change would never reach the screen.
    """
    h = hashlib.sha1()
    for p in sorted(FRONTEND_DIR.glob("*")):
        if p.is_file():
            h.update(p.name.encode())
            h.update(p.read_bytes())
    return h.hexdigest()[:12]


BUILD = _build_id()


@asynccontextmanager
async def lifespan(app):
    tasks = [asyncio.create_task(feed.run()), asyncio.create_task(schedule.run()),
             asyncio.create_task(motogp.run()), asyncio.create_task(indycar.run())]
    yield
    for t in tasks:
        t.cancel()


app = FastAPI(lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=1024)


@app.middleware("http")
async def revalidate(request, call_next):
    """Make the browser check the page and its scripts with us on every load.

    With no Cache-Control a browser may reuse its old copy of panel.js, so a
    cast TV that reloads itself for a new build can come back with the old
    code. no-cache still lets it reuse that copy when the ETag matches.
    """
    response = await call_next(request)
    response.headers.setdefault("Cache-Control", "no-cache")
    return response


@app.get("/api/board")
def api_board():
    mode = board.mode_for(feed)
    sched = schedule.snapshot()
    nxt = sched.get("next")
    if nxt:
        nxt = dict(nxt, sessions=[dict(s, local=_local(s["utc"])) for s in nxt["sessions"]])
    age = feed.age_s()
    timing = board.build(feed) if mode == "timing" else None
    if timing:
        timing["map"] = circuits.outline_for_key(timing.get("circuit_key"))
    # MotoGP, then IndyCar, when no F1 session is on, and when one is running
    # while F1 is only counting down to its session or holding a finished
    # one's result. A running F1 session always wins; between the other two,
    # a running session beats a finished one, then MotoGP beats IndyCar.
    others = [x for x in (motogp.timing(), indycar.timing()) if x]
    other = next((x for x in others if x["status"] == "Started"), others[0] if others else None)
    f1_running = timing and timing["status"] in board.RUNNING
    if other and not f1_running and (not timing or other["status"] == "Started"):
        timing, mode, age = other, "timing", None
    moto, indy = motogp.idle(), indycar.idle()
    for x in (moto, indy):
        if x and x.get("next"):
            x["next"] = dict(x["next"], sessions=[dict(s, local=_local(s["utc"])) for s in x["next"]["sessions"]])
    alerts.update(timing)
    now = datetime.now(TZ)
    today = now.date()
    outline = circuits.outline(nxt["lat"], nxt["long"], nxt.get("circuitId")) if nxt and "lat" in nxt else None
    return {
        "build": BUILD,
        "mode": mode,
        "options": {
            "logos": config.LOGOS,
            "favourites": config.FAVOURITES,
            "big_text": config.BIG_TEXT,
            "pages": config.PAGES,
            "page_s": config.PAGE_S,
            "brightness": _brightness(mode, now),
        },
        "feed": {
            "connected": feed.connected,
            "replay": feed.replay,
            "age_s": None if age is None else round(age, 1),
            "error": feed.last_error,
            "delay_s": config.DELAY_S,
        },
        "timing": timing,
        "alerts": alerts.recent(),
        "idle": {
            "next": nxt,
            "drivers": sched.get("drivers") or [],
            "teams": sched.get("teams") or [],
            "standings_round": sched.get("standings_round"),
            "last": sched.get("last"),
            "quali": sched.get("quali"),
            "sprint": sched.get("sprint"),
            "forecast": sched.get("forecast"),
            "map": outline,
            "track": history.at_circuit(nxt["circuitId"]) if nxt and nxt.get("circuitId") else None,
            "facts": history.facts(nxt["circuitId"], outline and outline["length_m"])
                     if nxt and nxt.get("circuitId") else None,
            "today": lore.on_this_day(today),
            "motogp": moto,
            "indycar": indy,
            "error": sched.get("error"),
        },
    }


app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")
