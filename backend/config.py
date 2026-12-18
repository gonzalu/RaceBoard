"""Settings, all from the environment (see raceboard.env.example)."""

import os


def _float(name, default):
    try:
        return float(os.environ.get(name, default))
    except ValueError:
        return float(default)


# Seconds to hold every live update before it reaches the board. The timing
# feed runs ahead of the TV picture, so with no delay the board calls overtakes
# before you see them. Tune it against your own stream.
DELAY_S = _float("RACEBOARD_DELAY_S", 0)

# How long after a session ends the board keeps its final classification up
# before going back to the between-sessions pages: races (and sprints), then
# practice and qualifying, whose results matter less once they're over.
RESULT_HOLD_MIN = _float("RACEBOARD_RESULT_HOLD_MIN", 90)
PRACTICE_HOLD_MIN = _float("RACEBOARD_PRACTICE_HOLD_MIN", 30)

# How early before a session's scheduled start the board switches to timing.
PRE_SESSION_MIN = _float("RACEBOARD_PRE_SESSION_MIN", 15)

# Play a recording instead of the live feed: a .jsonl written by the recorder,
# or a plain snapshot .json. For building and testing between race weekends.
REPLAY = os.environ.get("RACEBOARD_REPLAY", "").strip()
REPLAY_SPEED = _float("RACEBOARD_REPLAY_SPEED", 1)

# Write the raw feed of every live session to data/recordings/, so it can be
# replayed later. F1 no longer serves its session archive without a login.
RECORD = os.environ.get("RACEBOARD_RECORD", "1").strip() not in ("0", "false", "no", "")

# IANA zone for session times on the board, e.g. America/New_York. Empty means
# the server's own local time.
TZ = os.environ.get("RACEBOARD_TZ", "").strip()

def _on(name, default="1"):
    return os.environ.get(name, default).strip().lower() not in ("0", "false", "no", "off", "")


# MotoGP: its timing tower when no F1 session is on, and its pages between
# sessions around a MotoGP round. 0 turns it all off.
MOTOGP = _on("RACEBOARD_MOTOGP")

# Team logos in front of each car on the timing tower; 0 shows the team's
# colour bar instead.
LOGOS = _on("RACEBOARD_LOGOS")

# Play a MotoGP recording (data/recordings/*_MotoGP_*.jsonl) instead of its
# live feed, at RACEBOARD_REPLAY_SPEED.
MOTOGP_REPLAY = os.environ.get("RACEBOARD_MOTOGP_REPLAY", "").strip()

# IndyCar: its timing tower during its sessions (after F1 and MotoGP), and its
# pages in the week either side of a race. 0 turns it all off.
INDYCAR = _on("RACEBOARD_INDYCAR")

# Play an IndyCar recording (data/recordings/*_IndyCar_*.jsonl) instead of its
# live feed, at RACEBOARD_REPLAY_SPEED.
INDYCAR_REPLAY = os.environ.get("RACEBOARD_INDYCAR_REPLAY", "").strip()

LIVE_BASE ="https://livetiming.formula1.com"
JOLPICA = "https://api.jolpi.ca/ergast/f1"

# Full-screen alerts during a session, any of: overtake, battle, flag,
# chequered. "none" turns them all off.
_ALERT_KINDS = ("overtake", "battle", "flag", "chequered")
_alerts = os.environ.get("RACEBOARD_ALERTS", "all").strip().lower()
ALERTS = (set(_ALERT_KINDS) if _alerts in ("", "all") else
          set() if _alerts in ("none", "0", "off") else
          {a.strip() for a in _alerts.split(",") if a.strip() in _ALERT_KINDS})

# A driver (three-letter code) or several to pick out wherever they appear.
FAVOURITES = [x.strip().upper() for x in os.environ.get("RACEBOARD_FAVOURITE", "").split(",") if x.strip()]

# The timing tower in double-size text, with only the leaders on it.
BIG_TEXT = _on("RACEBOARD_BIG_TEXT", "0")

# Between sessions: which pages to show (all of them when empty), and for how long.
PAGES = [x.strip().lower() for x in os.environ.get("RACEBOARD_PAGES", "").split(",")
         if x.strip() and x.strip().lower() != "all"]
PAGE_S = max(2, _float("RACEBOARD_PAGE_S", 12))

# How bright the LEDs are, in percent, and between the NIGHT hours. A night
# brightness of 0 blanks the board.
BRIGHTNESS = min(100, max(0, _float("RACEBOARD_BRIGHTNESS", 100)))
NIGHT_BRIGHTNESS = min(100, max(0, _float("RACEBOARD_NIGHT_BRIGHTNESS", 20)))


def _hours(text):
    """'23:00-07:00' as minutes past midnight, or None."""
    try:
        a, b = ((int(h) * 60 + int(m)) for h, m in (t.strip().split(":") for t in text.split("-")))
        return (a, b) if 0 <= a < 1440 and 0 <= b <= 1440 and a != b else None
    except ValueError:
        return None


NIGHT = _hours(os.environ.get("RACEBOARD_NIGHT", ""))
