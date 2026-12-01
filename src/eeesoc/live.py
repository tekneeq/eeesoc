"""Live match scoreboard via ESPN CDN (no API key)."""

from __future__ import annotations

import json
import math
import re
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import asdict, dataclass, replace
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

USER_AGENT = "eeesoc/0.1 (+https://github.com/tekneeq/eeesoc)"
CDN_SCOREBOARD = "https://cdn.espn.com/core/soccer/scoreboard?xhr=1&league={league}"
SITE_SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/soccer/{league}/scoreboard"

# ESPN often leaves Saturday 15:00 EPL kickoffs as `pre` for several minutes.
# Treat kickoff-passed (and imminent) fixtures as live so chiclets appear at KO.
_KO_AHEAD_S = 45
_KO_STALE_PRE_S = 3 * 3600
# Extra time + pens + a long delay still fit; older `in` rows are leftovers.
_KO_STALE_IN_S = (4 * 3600) + (15 * 60)
_DEAD_STATUS = ("postponed", "canceled", "cancelled", "suspended", "abandoned", "forfeit")
_FT_RE = re.compile(
    r"(?<![a-z])(ft(?:-pens)?|full[\s-]?time|final|aet|after\s+extra)(?![a-z])",
    re.I,
)

# Major leagues shown as chiclets (slug → short label).
LEAGUES: list[tuple[str, str]] = [
    ("eng.1", "EPL"),
    ("esp.1", "La Liga"),
    ("ita.1", "Serie A"),
    ("ger.1", "Bundesliga"),
    ("ger.dfb_pokal", "Pokal"),
    ("fra.1", "Ligue 1"),
    ("uefa.champions", "UCL"),
    ("uefa.europa", "UEL"),
    ("uefa.europa.conf", "UECL"),
    ("uefa.wchampions", "UWCL"),
    ("fifa.wworldq.uefa", "WWCQ"),
    ("fifa.wwcq.ply", "WWC PO"),
    ("afc.champions", "ACL"),
    ("uefa.nations", "Nations"),
    ("eng.2", "Championship"),
    ("eng.league_cup", "Carabao"),
    ("eng.fa", "FA Cup"),
    ("usa.1", "MLS"),
    ("mex.1", "Liga MX"),
    ("concacaf.nations.league", "CNL"),
    ("fifa.friendly", "Friendly"),
    ("ned.1", "Eredivisie"),
    ("por.1", "Primeira"),
    ("sco.1", "SPL"),
    ("tur.1", "Super Lig"),
    ("bra.1", "Brasileirão"),
    ("uru.1", "Liga URU"),
    ("col.1", "Liga COL"),
]

_CACHE_TTL_S = 6.0
_board_cache: dict[tuple[bool, int], tuple[float, dict[str, Any]]] = {}


@dataclass(frozen=True)
class LiveMatch:
    event_id: str
    league_slug: str
    league_name: str
    league_chiclet: str
    home: str
    away: str
    home_score: int
    away_score: int
    state: str  # pre | in | post
    clock: str
    detail: str
    start: str
    home_id: str = ""
    away_id: str = ""
    clock_seconds: int | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _fetch_json(url: str, timeout: float = 12.0) -> dict[str, Any]:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json,text/plain,*/*",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def _safe_int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def parse_start(iso: str) -> datetime | None:
    if not iso:
        return None
    try:
        return datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except ValueError:
        return None


def _scoreboard_body(payload: dict[str, Any]) -> dict[str, Any]:
    """Normalize CDN (`content.sbData`) and site.api (top-level events) payloads."""
    content = payload.get("content")
    if isinstance(content, dict) and isinstance(content.get("sbData"), dict):
        return content["sbData"]
    if payload.get("events") is not None or payload.get("leagues") is not None:
        return payload
    return {}


def _status_blob(match: LiveMatch) -> str:
    return f"{match.detail} {match.clock} {match.state}".lower()


def _looks_finished(match: LiveMatch) -> bool:
    blob = _status_blob(match)
    if any(word in blob for word in _DEAD_STATUS):
        return False
    return bool(_FT_RE.search(blob))


def match_is_live(match: LiveMatch, now: datetime | None = None) -> bool:
    """True when the game is actually in play — not FT, not a leftover `in` row."""
    if any(word in _status_blob(match) for word in _DEAD_STATUS):
        return False
    if match.state == "post" or _looks_finished(match):
        return False
    now = now or datetime.now(timezone.utc)
    start = parse_start(match.start)
    elapsed = (now - start).total_seconds() if start is not None else None

    if match.state == "in":
        if elapsed is None:
            return True
        return -_KO_AHEAD_S <= elapsed <= _KO_STALE_IN_S
    if match.state != "pre":
        return False
    if elapsed is None:
        return False
    return -_KO_AHEAD_S <= elapsed <= _KO_STALE_PRE_S


_CLOCK_RE = re.compile(r"^\d{1,3}(\+\d+)?'?$")


def _usable_clock(clock: str) -> bool:
    c = (clock or "").strip()
    if not c or c in {"0'", "0"}:
        return False
    return bool(_CLOCK_RE.match(c) or c.upper() in {"HT", "FT", "LIVE"})


def promote_started_match(match: LiveMatch, now: datetime | None = None) -> LiveMatch:
    """Flip a kickoff-passed `pre` row to `in` and synthesize a running clock."""
    now = now or datetime.now(timezone.utc)
    if match.state == "in" or not match_is_live(match, now):
        return match
    start = parse_start(match.start)
    elapsed = max(0, int((now - start).total_seconds())) if start else 0
    clock = match.clock if _usable_clock(match.clock) else f"{elapsed // 60}'"
    clock_seconds = match.clock_seconds if match.clock_seconds is not None else elapsed
    return replace(match, state="in", clock=clock, clock_seconds=clock_seconds, detail=clock)


def settle_finished_match(match: LiveMatch, now: datetime | None = None) -> LiveMatch:
    """Flip a leftover ESPN `in` row (FT clock, or kickoff hours ago) to `post`."""
    if match.state != "in" or match_is_live(match, now):
        return match
    clock = match.clock if _looks_finished(match) and _usable_clock(match.clock) else "FT"
    detail = match.detail if _looks_finished(match) else (match.detail or "FT")
    return replace(match, state="post", clock=clock, detail=detail)


def parse_scoreboard(payload: dict[str, Any], league_slug: str, chiclet: str) -> list[LiveMatch]:
    sb = _scoreboard_body(payload)
    leagues = sb.get("leagues") or []
    league_name = chiclet
    if leagues and isinstance(leagues[0], dict):
        league_name = str(leagues[0].get("name") or chiclet)

    out: list[LiveMatch] = []
    for event in sb.get("events") or []:
        comps = event.get("competitions") or []
        if not comps:
            continue
        comp = comps[0]
        status = (comp.get("status") or event.get("status") or {})
        stype = status.get("type") or {}
        state = str(stype.get("state") or "pre")
        clock = str(status.get("displayClock") or stype.get("shortDetail") or "")
        detail = str(stype.get("detail") or stype.get("shortDetail") or "")
        clock_seconds: int | None = None
        raw_clock = status.get("clock")
        if raw_clock is not None:
            try:
                clock_seconds = max(0, int(float(raw_clock)))
            except (TypeError, ValueError):
                clock_seconds = None

        home = away = "?"
        home_id = away_id = ""
        home_score = away_score = 0
        for team in comp.get("competitors") or []:
            tmeta = team.get("team") or {}
            name = tmeta.get("displayName") or tmeta.get("shortDisplayName") or "?"
            tid = str(tmeta.get("id") or team.get("id") or "")
            score = _safe_int(team.get("score"), 0)
            if team.get("homeAway") == "home":
                home, home_score, home_id = name, score, tid
            elif team.get("homeAway") == "away":
                away, away_score, away_id = name, score, tid

        out.append(
            LiveMatch(
                event_id=str(event.get("id") or comp.get("id") or f"{league_slug}:{home}:{away}"),
                league_slug=league_slug,
                league_name=league_name,
                league_chiclet=chiclet,
                home=home,
                away=away,
                home_score=home_score,
                away_score=away_score,
                state=state,
                clock=clock,
                detail=detail,
                start=str(event.get("date") or ""),
                home_id=home_id,
                away_id=away_id,
                clock_seconds=clock_seconds,
            )
        )
    return out


def _scoreboard_days(now: datetime | None = None, *, days_back: int = 0) -> list[str]:
    """
    The ESPN scoreboard days (``YYYYMMDD``) that cover right now: back a day for
    late finishes, ahead a day for tonight's remaining kickoffs.

    ESPN files a game under its US-Eastern date, so a 7:30 PM Pacific MLS kickoff
    (02:30 UTC) sits on the *previous* UTC day and is still in play after
    midnight Eastern; reaching back before 08:00 UTC keeps it on the board.
    Each day is its own request: the soccer scoreboard answers ``dates=A-B``
    ranges with no events at all.
    """
    now = now or datetime.now(timezone.utc)
    back = max(int(days_back), 1 if now.hour < 8 else 0)
    # After 20:00 UTC, or whenever we already widened the window for Finished,
    # include tomorrow so evening-local "today" games are not dropped.
    ahead = 1 if now.hour >= 20 or int(days_back) > 0 else 0
    start = (now - timedelta(days=back)).date()
    return [(start + timedelta(days=i)).strftime("%Y%m%d") for i in range(back + ahead + 1)]


def _scoreboard_urls(league_slug: str, *, days_back: int = 0) -> tuple[list[str], str]:
    """(one site-API URL per day, CDN fallback URL)."""
    quoted = urllib.parse.quote(league_slug, safe=".")
    site = SITE_SCOREBOARD.format(league=quoted)
    return (
        [f"{site}?dates={day}" for day in _scoreboard_days(days_back=days_back)],
        CDN_SCOREBOARD.format(league=quoted),
    )


_FETCH_ERRORS = (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, json.JSONDecodeError, OSError)


def fetch_league(
    league_slug: str,
    chiclet: str,
    *,
    days_back: int = 0,
    fetcher: Callable[[str], dict[str, Any]] | None = None,
) -> list[LiveMatch]:
    """Every game on the league's scoreboard days, merged by event; the CDN board only when ESPN's API is down."""
    fetch = fetcher or _fetch_json
    site_urls, cdn_url = _scoreboard_urls(league_slug, days_back=days_back)
    merged: dict[str, LiveMatch] = {}
    answered = False
    for url in site_urls:
        try:
            payload = fetch(url)
        except _FETCH_ERRORS:
            continue
        answered = True
        for match in parse_scoreboard(payload, league_slug, chiclet):
            merged.setdefault(match.event_id, match)
    if merged or (answered and fetcher is not None):
        return list(merged.values())
    try:
        payload = fetch(cdn_url)
    except _FETCH_ERRORS:
        return []
    return parse_scoreboard(payload, league_slug, chiclet)


def fetch_live_board(
    *,
    live_only: bool = True,
    days_back: int = 0,
    leagues: list[tuple[str, str]] | None = None,
    fetcher: Callable[[str], dict[str, Any]] | None = None,
    use_cache: bool = True,
) -> dict[str, Any]:
    """
    Fan out across leagues and return matches grouped for the Live tab.

    ``live_only=False`` keeps finished (``post``) and upcoming (``pre``) rows
    so the client can show full-time and not-yet-started chiclets; ``days_back``
    widens the scoreboard window to pick up yesterday's finished games and
    tonight's remaining kickoffs.

    Cached briefly so the dashboard can poll without hammering ESPN.
    """
    days_back = max(0, min(int(days_back), 3))
    cache_key = (bool(live_only), days_back)
    if use_cache and cache_key in _board_cache:
        ts, payload = _board_cache[cache_key]
        if time.time() - ts < _CACHE_TTL_S:
            return payload

    league_list = leagues or LEAGUES
    matches: list[LiveMatch] = []
    errors: list[str] = []

    with ThreadPoolExecutor(max_workers=min(8, len(league_list) or 1)) as pool:
        futures = {
            pool.submit(fetch_league, slug, label, days_back=days_back, fetcher=fetcher): (slug, label)
            for slug, label in league_list
        }
        for fut in as_completed(futures):
            slug, label = futures[fut]
            try:
                matches.extend(fut.result())
            except Exception as exc:  # noqa: BLE001 — surface per-league failure
                errors.append(f"{label}: {exc}")

    now = datetime.now(timezone.utc)
    matches = [promote_started_match(m, now) for m in matches]
    matches = [settle_finished_match(m, now) for m in matches]
    if live_only:
        matches = [m for m in matches if match_is_live(m, now)]

    # Stable order: league chiclet order, then kickoff, then home.
    order = {slug: i for i, (slug, _) in enumerate(league_list)}
    matches.sort(key=lambda m: (order.get(m.league_slug, 999), m.start, m.home))

    groups: dict[str, dict[str, Any]] = {}
    for m in matches:
        bucket = groups.setdefault(
            m.league_slug,
            {
                "slug": m.league_slug,
                "name": m.league_name,
                "chiclet": m.league_chiclet,
                "matches": [],
            },
        )
        bucket["matches"].append(m.to_dict())

    grouped = sorted(groups.values(), key=lambda g: order.get(g["slug"], 999))

    chiclet_meta = [
        {
            "slug": slug,
            "label": label,
            "live_count": sum(1 for m in matches if m.league_slug == slug and m.state == "in"),
            "post_count": sum(1 for m in matches if m.league_slug == slug and m.state == "post"),
            "pre_count": sum(
                1
                for m in matches
                if m.league_slug == slug and m.state == "pre" and not any(w in _status_blob(m) for w in _DEAD_STATUS)
            ),
            "count": sum(1 for m in matches if m.league_slug == slug),
        }
        for slug, label in league_list
    ]

    payload = {
        "live_only": live_only,
        "days_back": days_back,
        "fetched_at": time.time(),
        "total": len(matches),
        "live_total": sum(1 for m in matches if m.state == "in"),
        "post_total": sum(1 for m in matches if m.state == "post"),
        "pre_total": sum(
            1 for m in matches if m.state == "pre" and not any(w in _status_blob(m) for w in _DEAD_STATUS)
        ),
        "chiclets": chiclet_meta,
        "leagues": grouped,
        "errors": errors,
    }
    if use_cache:
        _board_cache[cache_key] = (time.time(), payload)
    return payload


def clear_live_cache() -> None:
    _board_cache.clear()


# —— Live pitch tracking (passes / shots / ball) ——

PLAYS_URL = (
    "https://sports.core.api.espn.com/v2/sports/soccer/leagues/{league}"
    "/events/{event_id}/competitions/{event_id}/plays?limit={limit}&page={page}"
)

SHOT_TYPES = {
    "shot",
    "shot-on-target",
    "shot-off-target",
    "shot-blocked",
    "goal",
    "penalty-goal",
    "miss",
    "woodwork",
}
PASS_TYPES = {"pass", "cross", "through-ball", "blocked-pass"}
POSSESSION_TYPES = PASS_TYPES | SHOT_TYPES | {
    "ball-touch",
    "throw-in",
    "free-kick",
    "corner-awarded",
    "goal-kick",
    "clear",
    "take-on",
    "own-goal",
    "save",
    "claim",
}
DUEL_TYPES = {
    "tackle",
    "aerial",
    "take-on",
    "interception",
    "dispossessed",
    "challenge",
}
BALL_TYPES = SHOT_TYPES | PASS_TYPES | {
    "ball-touch",
    "tackle",
    "clear",
    "take-on",
    "interception",
    "throw-in",
    "foul",
    "save",
    "claim",
    "aerial",
    "dispossessed",
    "free-kick",
    "corner-awarded",
    "goal-kick",
    "own-goal",
}

_track_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_TRACK_TTL_S = 5.0


def _play_type(play: dict[str, Any]) -> str:
    t = play.get("type") or {}
    return str(t.get("type") or t.get("text") or "").lower()


_OWN_GOAL_BY_RE = re.compile(r"own\s+goal\s+by\s+.+?,\s*([^.\[]+)", re.I)
_OWN_GOAL_PAREN_RE = re.compile(r"\(([^)]+)\)\s*own\s+goal", re.I)


def _is_own_goal(ptype: str, play: dict[str, Any] | None = None) -> bool:
    """ESPN own goals: type ``own-goal``, ``ownGoal: true``, or 'Own Goal' copy."""
    if play is not None and play.get("ownGoal") is True:
        return True
    blob = (ptype or "").lower().replace("_", "-").replace(" ", "-")
    if "own-goal" in blob:
        return True
    if play:
        text = " ".join(
            str(play.get(k) or "") for k in ("text", "shortText", "alternativeText")
        ).lower()
        if "own goal" in text or "own-goal" in text:
            return True
    return False


def _name_in_text(name: str, haystack: str) -> bool:
    if not name or not haystack:
        return False
    h = haystack.lower()
    n = name.lower()
    if n in h:
        return True
    token = name.split()[-1]
    return len(token) > 3 and token.lower() in h


def _side_for_own_goal(
    team_id: str | None,
    *,
    home_id: str,
    away_id: str,
    home: str,
    away: str,
    play: dict[str, Any],
) -> str | None:
    """
    Side that *benefits* from the own goal.

    ESPN's ``team`` $ref is the scoring (benefiting) side, not the player
    who put it in. Text fallbacks name the conceding club ("Own Goal by
    X, Newcastle United") so those must be flipped.
    """
    if team_id and home_id and team_id == home_id:
        return "home"
    if team_id and away_id and team_id == away_id:
        return "away"
    text = " ".join(str(play.get(k) or "") for k in ("text", "shortText", "alternativeText"))
    scorer = ""
    matched = _OWN_GOAL_BY_RE.search(text)
    if matched:
        scorer = matched.group(1).strip()
    else:
        matched = _OWN_GOAL_PAREN_RE.search(text)
        if matched:
            scorer = matched.group(1).strip()
    if scorer:
        if _name_in_text(home, scorer):
            return "away"
        if _name_in_text(away, scorer):
            return "home"
    return None


def _clock_label(play: dict[str, Any]) -> str:
    clock = play.get("clock") or {}
    if isinstance(clock, dict) and clock.get("displayValue"):
        return str(clock["displayValue"])
    return ""


_GENERIC_PLAYER = {
    "goal",
    "header",
    "header goal",
    "penalty",
    "penalty goal",
    "own goal",
    "substitution",
}
_GOAL_SHORT_RE = re.compile(
    r"^(?P<name>.+?)\s+(?:Own Goal|Goal(?:\s*-\s*\S+)?|Penalty\s*-\s*Scored)\s*$",
    re.I,
)
_GOAL_BANG_RE = re.compile(
    r"Goal!\s*.+?\.\s*(?P<name>.+?)\s*\([^)]+\)",
    re.I,
)
_GOAL_PAREN_RE = re.compile(
    r"^(?P<name>.+?)\s*\([^)]+\)\s*(?:Goal|Own Goal|Penalty)\b",
    re.I,
)
_OG_PLAYER_RE = re.compile(r"Own Goal by\s+(?P<name>.+?)\s*,", re.I)
_SUB_TEXT_RE = re.compile(
    r"Substitution,\s*(?P<team>.+?)\.\s*(?P<on>.+?)\s+replaces\s+(?P<off>.+?)(?:\s+because|\.|$)",
    re.I,
)
_SUB_SHORT_RE = re.compile(r"^(?P<on>.+?)\s+Substitut", re.I)
_RED_CARD_SHORT_RE = re.compile(
    r"^(?P<name>.+?)\s+(?:Red Card|Second Yellow(?: Card)?|Yellow(?:-|/|\s)?Red(?: Card)?)\s*$",
    re.I,
)
_RED_CARD_SHOWN_RE = re.compile(
    r"(?P<name>.+?)\s*\([^)]+\)\s+(?:is shown|sees|receives).{0,60}(?:red card|second yellow)",
    re.I,
)


def _clean_player(name: str | None) -> str | None:
    text = re.sub(r"\s+", " ", (name or "").strip().strip(".,;"))
    if not text or text.lower() in _GENERIC_PLAYER:
        return None
    return text


def _is_red_card(ptype: str, play: dict[str, Any] | None = None) -> bool:
    """Straight red or a second yellow that sends the player off."""
    blob = (ptype or "").lower().replace("_", "-").replace(" ", "-")
    if "red-card" in blob or blob in {"redcard", "red"}:
        return True
    if "yellow-red" in blob or "second-yellow" in blob:
        return True
    if play is None:
        return False
    if play.get("redCard") is True:
        return True
    text = " ".join(str(play.get(k) or "") for k in ("text", "shortText", "alternativeText")).lower()
    if "overturn" in text or "not a red" in text:
        return False
    return "red card" in text or "second yellow" in text


def _player_from_athletes(play: dict[str, Any]) -> str | None:
    for raw in play.get("athletesInvolved") or []:
        if not isinstance(raw, dict):
            continue
        named = _clean_player(str(raw.get("shortName") or raw.get("displayName") or raw.get("fullName") or ""))
        if named:
            return named
    for part in play.get("participants") or []:
        if not isinstance(part, dict):
            continue
        athlete = part.get("athlete") if isinstance(part.get("athlete"), dict) else part
        named = _clean_player(str(athlete.get("shortName") or athlete.get("displayName") or athlete.get("fullName") or ""))
        if named:
            return named
    athlete = play.get("athlete")
    if isinstance(athlete, dict):
        return _clean_player(str(athlete.get("shortName") or athlete.get("displayName") or ""))
    return None


def _player_name_from_card(play: dict[str, Any]) -> str | None:
    named = _player_from_athletes(play)
    if named:
        return named
    short = str(play.get("shortText") or "")
    text = str(play.get("text") or play.get("alternativeText") or "")
    for raw, rx in ((short, _RED_CARD_SHORT_RE), (text, _RED_CARD_SHOWN_RE)):
        m = rx.search(raw)
        named = _clean_player(m.group("name") if m else None)
        if named:
            return named
    return None


# A shot on target the keeper held. At or above this xG it is a good save;
# under it, a routine one. ESPN's pre-shot xG, not a post-shot model.
GOOD_SAVE_XG = 0.15

_SAVED_BY_RE = re.compile(
    r"saved(?:\s+in\s+the\s+(?P<where>.+?))?\s+by\s+(?P<name>[^(.]+?)\s*\(",
    re.I,
)


def save_grade(xg: float | None) -> str:
    """``good`` when the saved chance is worth ``GOOD_SAVE_XG`` or more, else ``routine``."""
    if xg is not None and float(xg) >= GOOD_SAVE_XG:
        return "good"
    return "routine"


def _save_detail(text: str) -> tuple[str | None, str | None]:
    """Keeper name and where the ball was kept (``centre of the goal``, ``bottom left corner``)."""
    matched = _SAVED_BY_RE.search(text or "")
    if not matched:
        return None, None
    where = re.sub(r"\s+", " ", (matched.group("where") or "").strip()) or None
    return _clean_player(matched.group("name")), where


def _is_second_yellow(ptype: str, play: dict[str, Any] | None = None) -> bool:
    blob = (ptype or "").lower().replace("_", "-").replace(" ", "-")
    if "second-yellow" in blob or "yellow-red" in blob:
        return True
    if play is None:
        return False
    text = " ".join(str(play.get(k) or "") for k in ("text", "shortText", "alternativeText")).lower()
    return "second yellow" in text or "second bookable" in text


def _is_substitution(ptype: str, play: dict[str, Any] | None = None) -> bool:
    if play is not None and play.get("substitution") is True:
        return True
    return "substitut" in (ptype or "").lower()


def _is_penalty_goal(ptype: str, play: dict[str, Any] | None = None) -> bool:
    blob = (ptype or "").lower()
    if "penalty" in blob and ("scor" in blob or blob in {"penalty-goal", "penalty"}):
        return True
    if play:
        short = str(play.get("shortText") or "").lower()
        if "penalty" in short and "scor" in short:
            return True
    return False


# A goal VAR chalked off. ESPN files it as "Deleted After Review" ("GOAL
# OVERTURNED BY VAR: X (Team) scores but the goal is ruled out after a VAR
# review."), usually followed a minute later by "VAR - Referee decision
# cancelled" ("VAR Decision: No Goal ..."). The goal play itself is removed
# from the feed, so the strip would otherwise never know a ball went in.
_DISALLOWED_TEXT_RE = re.compile(
    r"goal\s+overturned|goal\s+(?:is\s+)?(?:ruled\s+out|disallowed|cancelled|canceled)|no\s+goal\b|disallowed\s+goal",
    re.I,
)
_DISALLOWED_PLAYER_RE = re.compile(r":\s*(?P<name>[^(:]+?)\s*\([^)]*\)\s*scores", re.I)


def _is_disallowed_goal(ptype: str, play: dict[str, Any] | None = None) -> bool:
    if play is None:
        return False
    blob = (ptype or "").lower()
    if not ("review" in blob or "var" in blob or "disallow" in blob or "deleted" in blob):
        return False
    text = " ".join(str(play.get(k) or "") for k in ("text", "shortText", "alternativeText"))
    return bool(_DISALLOWED_TEXT_RE.search(text))


def _player_name_from_disallowed(play: dict[str, Any]) -> str | None:
    text = str(play.get("text") or play.get("alternativeText") or "")
    m = _DISALLOWED_PLAYER_RE.search(text)
    named = _clean_player(m.group("name") if m else None)
    if named:
        return named
    short = str(play.get("shortText") or "")
    m = re.match(r"^(?P<name>.+?)\s+(?:Deleted After|VAR\b)", short, re.I)
    return _clean_player(m.group("name") if m else None)


# Spot-kick incidents for the xG chart: a given/VAR-check mark, then the outcome.
_PENALTY_NO_RE = re.compile(r"var\s+decision:\s*no\s+penalty\b|\bno\s+penalty\b", re.I)
_PENALTY_VAR_RE = re.compile(r"var\s+decision:\s*penalty\b", re.I)
_PENALTY_CONCEDED_RE = re.compile(r"\bpenalty\s+conceded\b", re.I)
_PENALTY_SAVED_RE = re.compile(r"\bpenalty\s+saved\b", re.I)
_PENALTY_MISSED_RE = re.compile(r"\bpenalty\s+missed\b", re.I)
_PENALTY_TEAM_RE = re.compile(
    r"var\s+decision:\s*(?:no\s+)?penalty\s+(?P<name>.+?)(?:\.|$)",
    re.I,
)
_PENALTY_KICKER_TEAM_RE = re.compile(
    r"\((?P<name>[^)]+)\)\s*(?:converts|fails|misses|from)\s+(?:the\s+)?penalty",
    re.I,
)
_PENALTY_OUTCOMES = {"scored", "saved", "missed", "no_penalty"}
_PENALTY_OPEN_MAX_MIN = 12


def _norm_team_name(name: str) -> str:
    folded = unicodedata.normalize("NFKD", name or "")
    folded = "".join(ch for ch in folded if not unicodedata.combining(ch))
    return re.sub(r"[\s\-]+", " ", folded).casefold().strip()


def _penalty_team_from_label(label: str, *, home: str, away: str) -> str | None:
    blob = _norm_team_name(label)
    if not blob:
        return None
    for side, name in (("home", home), ("away", away)):
        norm = _norm_team_name(name)
        if not norm:
            continue
        if blob == norm or blob in norm or norm in blob:
            return side
        token = norm.split()[-1]
        if len(token) > 3 and token in blob:
            return side
    return None


def _penalty_kind(ptype: str, play: dict[str, Any]) -> str | None:
    """check | given | scored | saved | missed | no_penalty — None when this play is not a spot kick."""
    if play.get("shootout"):
        return None
    text = _play_blob(play)
    text_l = text.lower()
    if "penalty shootout" in text_l:
        return None
    blob = (ptype or "").lower().replace("_", "-")
    if _PENALTY_NO_RE.search(text) or "no-penalty" in blob:
        return "no_penalty"
    if _PENALTY_VAR_RE.search(text):
        return "check"
    if blob == "penalty---saved" or _PENALTY_SAVED_RE.search(text):
        return "saved"
    if blob == "penalty---missed" or _PENALTY_MISSED_RE.search(text):
        return "missed"
    if blob in {"penalty---scored", "penalty-goal"} or (
        play.get("scoringPlay") and _is_penalty_goal(ptype, play)
    ):
        return "scored"
    if "penalty-conceded" in blob or "penalty-awarded" in blob or _PENALTY_CONCEDED_RE.search(text):
        return "given"
    return None


def _penalty_side(
    play: dict[str, Any],
    ptype: str,
    kind: str,
    *,
    home_id: str,
    away_id: str,
    home: str,
    away: str,
) -> str | None:
    """Side taking the kick (or who would have), not the fouling defender."""
    text = _play_blob(play)
    named = _PENALTY_TEAM_RE.search(text)
    if named:
        side = _penalty_team_from_label(named.group("name"), home=home, away=away)
        if side:
            return side
    kicker = _PENALTY_KICKER_TEAM_RE.search(text)
    if kicker:
        side = _penalty_team_from_label(kicker.group("name"), home=home, away=away)
        if side:
            return side
    tid = _team_id_from_play(play)
    # Goal copy is "Goal! Home 1, Away 2. …" — a bare name match would always
    # pick home. Team id and (Club) kicker/VAR labels above are the reliable cues.
    if tid:
        side = _side_for_team(tid, home_id=home_id, away_id=away_id, home=home, away=away, play=play)
    else:
        side = None
    if kind == "given" and _PENALTY_CONCEDED_RE.search(text):
        if side is None:
            side = _side_for_team(None, home_id=home_id, away_id=away_id, home=home, away=away, play=play)
        if side == "home":
            return "away"
        if side == "away":
            return "home"
    return side


def penalties_from_plays(
    plays: list[dict[str, Any]],
    *,
    home_id: str = "",
    away_id: str = "",
    home: str = "",
    away: str = "",
) -> list[dict[str, Any]]:
    """Spot-kick incidents: VAR check or award, then scored / saved / missed / no penalty."""
    incidents: list[dict[str, Any]] = []
    open_inc: dict[str, Any] | None = None
    for play in plays:
        if not isinstance(play, dict):
            continue
        ptype = _normalize_play_type(_play_type(play))
        kind = _penalty_kind(ptype, play)
        if not kind:
            continue
        pmin = _play_minute(play)
        if pmin is None:
            continue
        if open_inc and open_inc.get("outcome") is None and pmin - int(open_inc["minute"] or 0) > _PENALTY_OPEN_MAX_MIN:
            open_inc = None
        side = _penalty_side(
            play, ptype, kind, home_id=home_id, away_id=away_id, home=home, away=away
        )
        clock = _clock_label(play) or f"{pmin}'"
        text = str(play.get("text") or play.get("shortText") or kind)
        if kind in {"check", "given"}:
            if open_inc and open_inc.get("outcome") is None:
                if kind == "check":
                    open_inc["phase"] = "check"
                    open_inc["minute"] = pmin
                    open_inc["clock"] = clock
                    open_inc["text"] = text
                    if side:
                        open_inc["team"] = side
                continue
            open_inc = {
                "phase": kind,
                "minute": pmin,
                "clock": clock,
                "team": side or "",
                "outcome": None,
                "outcome_minute": None,
                "outcome_clock": "",
                "outcome_text": "",
                "text": text,
            }
            incidents.append(open_inc)
            continue
        if open_inc and open_inc.get("outcome") is None:
            open_inc["outcome"] = kind
            open_inc["outcome_minute"] = pmin
            open_inc["outcome_clock"] = clock
            open_inc["outcome_text"] = text
            if side and not open_inc.get("team"):
                open_inc["team"] = side
            open_inc = None
            continue
        phase = "check" if kind == "no_penalty" else "given"
        incidents.append(
            {
                "phase": phase,
                "minute": pmin,
                "clock": clock,
                "team": side or "",
                "outcome": kind,
                "outcome_minute": pmin,
                "outcome_clock": clock,
                "outcome_text": text,
                "text": text,
            }
        )
        open_inc = None
    return incidents


def _player_name_from_goal(play: dict[str, Any], *, own: bool = False) -> str | None:
    short = str(play.get("shortText") or "")
    text = str(play.get("text") or play.get("alternativeText") or "")
    if own:
        m = _OG_PLAYER_RE.search(text)
        named = _clean_player(m.group("name") if m else None)
        if named:
            return named
        m = _GOAL_SHORT_RE.search(short)
        return _clean_player(m.group("name") if m else None)
    for raw, rx in (
        (text, _GOAL_BANG_RE),
        (text, _GOAL_PAREN_RE),
        (short, _GOAL_PAREN_RE),
        (short, _GOAL_SHORT_RE),
    ):
        m = rx.search(raw)
        named = _clean_player(m.group("name") if m else None)
        if named:
            return named
    return None


_STOPPAGE_RE = re.compile(r"(\d+)\s*'?\s*\+\s*(\d+)")


def _bulletin_sort_key(row: dict[str, Any]) -> tuple:
    """Order by clock, including 90'+n stoppage, then elapsed seconds."""
    clock = str(row.get("clock") or "")
    added = 0
    base = int(row.get("minute") or 0)
    hit = _STOPPAGE_RE.search(clock)
    if hit:
        base = int(hit.group(1))
        added = int(hit.group(2))
    elapsed = row.get("elapsed")
    return (base, added, elapsed if elapsed is not None else 10**6, str(row.get("kind") or ""))


def _sub_players(play: dict[str, Any]) -> tuple[str | None, str | None]:
    text = str(play.get("text") or play.get("alternativeText") or "")
    short = str(play.get("shortText") or "")
    m = _SUB_TEXT_RE.search(text)
    if m:
        return _clean_player(m.group("on")), _clean_player(m.group("off"))
    m = _SUB_SHORT_RE.search(short)
    return (_clean_player(m.group("on") if m else None), None)


def _coord(play: dict[str, Any], key: str) -> float | None:
    val = play.get(key)
    if val is None:
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


PRESSURE_WINDOW_MIN = 15


def _absolute_xy(x: float | None, y: float | None, side: str | None) -> tuple[float | None, float | None]:
    """Team-relative ESPN coords → one pitch with home attacking right."""
    if x is None or y is None or side != "away":
        return x, y
    return 100.0 - x, 100.0 - y


def _clock_now_minute(clock: str, play_minutes: list[int]) -> int:
    blob = str(clock or "").lower()
    if any(tok in blob for tok in ("ft", "end")):
        clock_min = 90
    elif clock:
        clock_min = parse_clock_minute(clock, default=0)
    else:
        clock_min = 0
    return max([clock_min, *play_minutes, 0])


def _window_lo(now_minute: int, window: int = PRESSURE_WINDOW_MIN) -> int:
    now_minute = max(0, int(now_minute))
    if now_minute <= 0:
        return 0
    return max(1, now_minute - window + 1)


def fetch_plays_pages(
    league_slug: str,
    event_id: str,
    *,
    pages: int = 3,
    page_size: int = 100,
    fetcher: Callable[[str], dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Fetch the newest N pages of ESPN plays (with pitch coordinates)."""
    fetch = fetcher or _fetch_json
    first_url = PLAYS_URL.format(
        league=urllib.parse.quote(league_slug, safe="."),
        event_id=urllib.parse.quote(str(event_id), safe=""),
        limit=page_size,
        page=1,
    )
    try:
        first = fetch(first_url)
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, json.JSONDecodeError, OSError):
        return []

    page_count = int(first.get("pageCount") or 1)
    start_page = max(1, page_count - pages + 1)
    plays: list[dict[str, Any]] = []
    for page in range(start_page, page_count + 1):
        if page == 1:
            payload = first
        else:
            url = PLAYS_URL.format(
                league=urllib.parse.quote(league_slug, safe="."),
                event_id=urllib.parse.quote(str(event_id), safe=""),
                limit=page_size,
                page=page,
            )
            try:
                payload = fetch(url)
            except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, json.JSONDecodeError, OSError):
                continue
        plays.extend(payload.get("items") or [])
    return plays


def build_pitch_track(
    league_slug: str,
    event_id: str,
    *,
    home: str = "",
    away: str = "",
    home_id: str = "",
    away_id: str = "",
    home_score: int = 0,
    away_score: int = 0,
    clock: str = "",
    league_chiclet: str = "",
    fetcher: Callable[[str], dict[str, Any]] | None = None,
    use_cache: bool = True,
) -> dict[str, Any]:
    """
    Build a pitch graphic payload: ball position, last-``PRESSURE_WINDOW_MIN``
    minutes of passes and shots, and a heat map of where the ball has been.

    Coordinates are ESPN fieldPosition* on a 0–100 pitch
    (X along length, Y across width), team-relative.  Away events are
    mirrored so home always attacks right.
    """
    cache_key = f"{league_slug}:{event_id}"
    if use_cache and cache_key in _track_cache:
        ts, payload = _track_cache[cache_key]
        if time.time() - ts < _TRACK_TTL_S:
            return payload

    plays = fetch_plays_pages(league_slug, event_id, pages=8, fetcher=fetcher)
    passes: list[dict[str, Any]] = []
    shots: list[dict[str, Any]] = []
    ball: dict[str, Any] | None = None
    heat_pts: list[tuple[Any, ...]] = []
    play_minutes: list[int] = []
    counts = {"passes": 0, "shots": 0, "shots_on": 0, "goals": 0, "fouls": 0}

    for play in plays:
        ptype = _play_type(play)
        own = _is_own_goal(ptype, play)
        if own:
            ptype = "own-goal"
        if ptype in PASS_TYPES:
            counts["passes"] += 1
        if ptype in SHOT_TYPES:
            counts["shots"] += 1
        if ptype in {"shot-on-target", "goal", "penalty-goal"}:
            counts["shots_on"] += 1
        if ptype in {"goal", "penalty-goal"} or own:
            counts["goals"] += 1
        if ptype == "foul":
            counts["fouls"] += 1

        tid = _team_id_from_play(play)
        side = (
            _side_for_own_goal(
                tid, home_id=home_id, away_id=away_id, home=home, away=away, play=play
            )
            if own
            else _side_for_team(
                tid, home_id=home_id, away_id=away_id, home=home, away=away, play=play
            )
        )
        pmin = _play_minute(play)
        if pmin is not None:
            play_minutes.append(pmin)

        raw_x = _coord(play, "fieldPositionX")
        raw_y = _coord(play, "fieldPositionY")
        raw_x2 = _coord(play, "fieldPosition2X")
        raw_y2 = _coord(play, "fieldPosition2Y")
        x, y = _absolute_xy(raw_x, raw_y, side)
        x2, y2 = _absolute_xy(raw_x2, raw_y2, side)
        label = str(play.get("shortText") or play.get("text") or ptype)
        entry = {
            "id": str(play.get("id") or ""),
            "type": ptype,
            "text": label,
            "clock": _clock_label(play),
            "minute": pmin,
            "side": side,
            "x": x,
            "y": y,
            "x2": x2,
            "y2": y2,
            "scoring": bool(play.get("scoringPlay")),
            "own_goal": own,
        }

        if ptype in PASS_TYPES and x is not None and y is not None:
            passes.append(entry)
        if (ptype in SHOT_TYPES or own) and x is not None and y is not None:
            shots.append(entry)
        if raw_x is not None and raw_y is not None and (raw_x or raw_y) and side in {"home", "away"}:
            heat_pts.append((raw_x, raw_y, side, pmin))

        # Ball = end of latest positioned action
        if ptype in BALL_TYPES:
            bx = x2 if x2 is not None else x
            by = y2 if y2 is not None else y
            if bx is not None and by is not None:
                ball = {
                    "x": bx,
                    "y": by,
                    "type": ptype,
                    "text": label,
                    "clock": _clock_label(play),
                    "minute": pmin,
                    "side": side,
                }

    now_minute = _clock_now_minute(clock, play_minutes)
    lo = _window_lo(now_minute)
    hi = now_minute or 90

    def _in_window(ev: dict[str, Any]) -> bool:
        minute = ev.get("minute")
        if minute is None:
            return True
        return lo <= int(minute) <= hi

    def _with_age(ev: dict[str, Any]) -> dict[str, Any]:
        minute = ev.get("minute")
        age = max(0, now_minute - int(minute)) if minute is not None and now_minute else 0
        return {**ev, "age": age, "window": PRESSURE_WINDOW_MIN}

    # Last-15' trails — fade is applied from ``age`` on the client.
    passes = [_with_age(p) for p in passes if _in_window(p)][-40:]
    shots = [_with_age(s) for s in shots if _in_window(s)][-25:]
    if ball and not _in_window(ball):
        ball = None
    recent = []
    for play in plays[-30:]:
        recent.append(
            {
                "type": _play_type(play),
                "text": str(play.get("shortText") or play.get("text") or ""),
                "clock": _clock_label(play),
            }
        )
    recent = list(reversed(recent))

    payload = {
        "event_id": str(event_id),
        "league_slug": league_slug,
        "league_chiclet": league_chiclet,
        "home": home,
        "away": away,
        "home_score": home_score,
        "away_score": away_score,
        "clock": clock,
        "window": PRESSURE_WINDOW_MIN,
        "from_minute": lo,
        "to_minute": now_minute or None,
        "ball": ball,
        "passes": passes,
        "shots": shots,
        "territory": _build_territory(heat_pts, now_minute=now_minute or None),
        "recent": recent,
        "counts": counts,
        "fetched_at": time.time(),
    }
    if use_cache:
        _track_cache[cache_key] = (time.time(), payload)
    return payload


def clear_track_cache() -> None:
    _track_cache.clear()


# —— Live situation for Similar (goals + per-team shots/SOT) ——

_TEAM_ID_RE = re.compile(r"/teams/(\d+)")
_CLOCK_MIN_RE = re.compile(r"(\d+)")
_sit_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_SIT_TTL_S = 12.0


def parse_clock_minute(clock: str | None, *, default: int = 1) -> int:
    """Parse ESPN display clocks like \"24'\" / \"45'+2\" / \"90'+4\" into a 1–90 minute."""
    if not clock:
        return default
    m = _CLOCK_MIN_RE.search(str(clock))
    if not m:
        return default
    return max(1, min(90, int(m.group(1))))


def _team_id_from_play(play: dict[str, Any]) -> str | None:
    team = play.get("team") or {}
    ref = str(team.get("$ref") or "")
    m = _TEAM_ID_RE.search(ref)
    if m:
        return m.group(1)
    for part in play.get("participants") or []:
        tref = str((part.get("team") or {}).get("$ref") or "")
        m = _TEAM_ID_RE.search(tref)
        if m:
            return m.group(1)
    return None


def _play_period(play: dict[str, Any]) -> int | None:
    """ESPN period number (1 = first half, 2 = second half); None when absent."""
    period = play.get("period")
    if isinstance(period, dict):
        period = period.get("number")
    try:
        n = int(period)
    except (TypeError, ValueError):
        return None
    return n if n > 0 else None


def _play_half(period: int | None, minute: int | None) -> str:
    """``1h`` / ``2h`` — ESPN period wins; minute is the fallback when period is missing."""
    if period == 1:
        return "1h"
    if period is not None:
        return "2h"
    if minute is not None and minute > 45:
        return "2h"
    return "1h"


def _empty_half_counts() -> dict[str, Any]:
    out: dict[str, Any] = {}
    for side in ("home", "away"):
        for kind in ("shot", "shot_on", "blocked", "goal", "corner", "foul"):
            out[f"{side}_{kind}"] = 0
        out[f"{side}_xg"] = 0.0
    return out


_HALF_EVENT_KINDS = {"shot", "shot_on", "blocked", "goal", "corner"}


def _play_minute(play: dict[str, Any]) -> int | None:
    clock = play.get("clock") or {}
    if isinstance(clock, dict):
        if clock.get("displayValue"):
            return parse_clock_minute(str(clock["displayValue"]), default=0) or None
        val = clock.get("value")
        if val is not None:
            try:
                # ESPN clock.value is seconds elapsed in the match
                return max(1, min(90, int(float(val) // 60) + 1))
            except (TypeError, ValueError):
                return None
    return None


def fetch_all_plays(
    league_slug: str,
    event_id: str,
    *,
    page_size: int = 100,
    fetcher: Callable[[str], dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Fetch every ESPN play page for an event (needed for accurate shot totals)."""
    fetch = fetcher or _fetch_json
    first_url = PLAYS_URL.format(
        league=urllib.parse.quote(league_slug, safe="."),
        event_id=urllib.parse.quote(str(event_id), safe=""),
        limit=page_size,
        page=1,
    )
    try:
        first = fetch(first_url)
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, json.JSONDecodeError, OSError):
        return []

    page_count = max(1, int(first.get("pageCount") or 1))
    plays: list[dict[str, Any]] = list(first.get("items") or [])
    for page in range(2, page_count + 1):
        url = PLAYS_URL.format(
            league=urllib.parse.quote(league_slug, safe="."),
            event_id=urllib.parse.quote(str(event_id), safe=""),
            limit=page_size,
            page=page,
        )
        try:
            payload = fetch(url)
        except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, json.JSONDecodeError, OSError):
            continue
        plays.extend(payload.get("items") or [])
    return plays


def _side_for_team(
    team_id: str | None,
    *,
    home_id: str,
    away_id: str,
    home: str,
    away: str,
    play: dict[str, Any],
) -> str | None:
    if team_id and home_id and team_id == home_id:
        return "home"
    if team_id and away_id and team_id == away_id:
        return "away"
    text = " ".join(
        str(play.get(k) or "") for k in ("text", "shortText", "alternativeText")
    )
    # "Dan Ndoye (Nottingham Forest) Goal at 24'"
    if home and f"({home})" in text:
        return "home"
    if away and f"({away})" in text:
        return "away"
    for side, name in (("home", home), ("away", away)):
        if name and name in text:
            return side
        token = name.split()[-1] if name else ""
        if token and len(token) > 3 and token in text:
            return side
    return None


def build_live_situation(
    league_slug: str,
    event_id: str,
    *,
    home: str = "",
    away: str = "",
    home_score: int = 0,
    away_score: int = 0,
    clock: str = "",
    league_chiclet: str = "",
    home_id: str = "",
    away_id: str = "",
    fetcher: Callable[[str], dict[str, Any]] | None = None,
    use_cache: bool = True,
) -> dict[str, Any]:
    """
    Freeze a live match into a Similar-ready snapshot plus goal-event context.

    Counts shots / SOT / goals from the full ESPN play feed, attributed home/away.
    For each goal, records each team's cumulative shots/SOT at that minute.
    """
    cache_key = f"sit:{league_slug}:{event_id}"
    if use_cache and cache_key in _sit_cache:
        ts, payload = _sit_cache[cache_key]
        if time.time() - ts < _SIT_TTL_S:
            return payload

    plays = fetch_all_plays(league_slug, event_id, fetcher=fetcher)
    minute = parse_clock_minute(clock, default=1)

    home_shots = away_shots = home_sot = away_sot = 0
    home_goals = away_goals = 0
    goals: list[dict[str, Any]] = []
    goal_minutes: list[int] = []

    # Running tallies so each goal can snapshot "what each team had when this happened"
    for play in plays:
        ptype = _play_type(play)
        own = _is_own_goal(ptype, play)
        tid = _team_id_from_play(play)
        side = (
            _side_for_own_goal(
                tid, home_id=home_id, away_id=away_id, home=home, away=away, play=play
            )
            if own
            else _side_for_team(
                tid, home_id=home_id, away_id=away_id, home=home, away=away, play=play
            )
        )
        pmin = _play_minute(play) or minute

        is_shot = (not own) and ptype in SHOT_TYPES
        is_sot = (not own) and ptype in {"shot-on-target", "goal", "penalty-goal"}
        is_goal = own or ptype in {"goal", "penalty-goal"} or bool(play.get("scoringPlay"))

        if is_shot and side == "home":
            home_shots += 1
            if is_sot:
                home_sot += 1
        elif is_shot and side == "away":
            away_shots += 1
            if is_sot:
                away_sot += 1

        if is_goal and side in {"home", "away"}:
            if side == "home":
                home_goals += 1
            else:
                away_goals += 1
            goal_minutes.append(pmin)
            scorer = str(play.get("shortText") or play.get("text") or "Goal")
            goals.append(
                {
                    "minute": pmin,
                    "team": side,
                    "team_name": home if side == "home" else away,
                    "opponent_name": away if side == "home" else home,
                    "own_goal": own,
                    "text": scorer,
                    "home_shots": home_shots,
                    "away_shots": away_shots,
                    "home_sot": home_sot,
                    "away_sot": away_sot,
                    "home_goals": home_goals,
                    "away_goals": away_goals,
                    # Focal "my team" when opponent scored = the conceding side
                    "conceded_by": "away" if side == "home" else "home",
                    "conceded_by_name": away if side == "home" else home,
                    "my_shots": away_shots if side == "home" else home_shots,
                    "my_sot": away_sot if side == "home" else home_sot,
                    "scorer_shots": home_shots if side == "home" else away_shots,
                    "scorer_sot": home_sot if side == "home" else away_sot,
                }
            )

    # Prefer live scoreboard totals when plays missed attribution
    if home_goals + away_goals < home_score + away_score:
        home_goals, away_goals = home_score, away_score

    snapshot = {
        "minute": minute,
        "home_goals": home_goals,
        "away_goals": away_goals,
        "home_shots": home_shots,
        "away_shots": away_shots,
        "home_sot": home_sot,
        "away_sot": away_sot,
        "goal_minutes": tuple(goal_minutes),
    }

    latest = goals[-1] if goals else None
    goals_label = "/".join(f"{m}'" for m in goal_minutes) or "—"
    payload = {
        "event_id": str(event_id),
        "league_slug": league_slug,
        "league_chiclet": league_chiclet,
        "home": home,
        "away": away,
        "home_id": home_id,
        "away_id": away_id,
        "home_score": home_score,
        "away_score": away_score,
        "clock": clock,
        "minute": minute,
        "snapshot": snapshot,
        "label": f"{goals_label} · {home_shots}/{home_sot} vs {away_shots}/{away_sot}",
        "goals": goals,
        "latest_goal": latest,
        "fetched_at": time.time(),
    }
    if use_cache:
        _sit_cache[cache_key] = (time.time(), payload)
    return payload


def clear_situation_cache() -> None:
    _sit_cache.clear()


# —— Match minute timeline (shots / SOT / goals / corners / blocked) ——

CORNER_TYPES = {"corner-awarded", "corner"}
GOAL_TYPES = {"goal", "penalty-goal", "penalty---scored"}
SHOT_ON_TYPES = {"shot-on-target", "goal", "penalty-goal", "penalty---scored"}
BLOCKED_TYPES = {"shot-blocked"}
SHOT_OFF_TYPES = {
    "shot",
    "shot-off-target",
    "shot-hit-woodwork",
    "miss",
    "woodwork",
}

_timeline_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_TIMELINE_TTL_S = 5.0
# Full-time play-by-play never changes; finished chiclets should not re-page ESPN every poll.
_TIMELINE_FINAL_TTL_S = 15 * 60.0
_FINAL_CLOCK_TOKENS = ("ft", "full", "final", "aet", "pen")


def _is_final_clock(clock: str) -> bool:
    c = (clock or "").lower()
    return any(tok in c for tok in _FINAL_CLOCK_TOKENS)


# A pass or cross that *arrives* inside the penalty area, in the passer's attacking
# frame (ESPN normalises fieldPositionX so 100 is always the goal being attacked).
# ESPN files the start of a pass as fieldPositionX/Y and where it ended as
# fieldPosition2X/Y; an entry is judged on where the ball got to.
BOX_X_MIN = 83.0
BOX_Y_MIN, BOX_Y_MAX = 21.0, 79.0
# Width of the goal area, roughly: an entry landing here is in front of goal, not a cut-back lane.
CENTRAL_Y_MIN, CENTRAL_Y_MAX = 37.0, 63.0
FINAL_THIRD_X = 200.0 / 3.0
# Bump when the definition of a box entry changes so archived records are re-counted
# (see ``halftime.records_missing_box_entries``) and never mixed with the old reading.
#   1 — passes *made from* inside the box (start point)
#   2 — passes and crosses *received* inside the box (end point)
BOX_VERSION = 2
BOX_ENTRY_TYPES = {"pass", "cross", "through-ball", "assists-shot"}


def _pass_end(play: dict[str, Any]) -> tuple[float, float] | None:
    ex = _coord(play, "fieldPosition2X")
    ey = _coord(play, "fieldPosition2Y")
    if ex is None or ey is None:
        return None
    return ex, ey


def _in_box(x: float, y: float) -> bool:
    return x >= BOX_X_MIN and BOX_Y_MIN <= y <= BOX_Y_MAX


def _is_box_entry(ptype: str, play: dict[str, Any]) -> bool:
    if ptype not in BOX_ENTRY_TYPES:
        return False
    end = _pass_end(play)
    return end is not None and _in_box(*end)


def _is_final_third_entry(ptype: str, play: dict[str, Any]) -> bool:
    """A pass that starts outside the final third and ends inside it."""
    if ptype not in BOX_ENTRY_TYPES:
        return False
    end = _pass_end(play)
    sx = _coord(play, "fieldPositionX")
    return end is not None and sx is not None and sx < FINAL_THIRD_X <= end[0]


# Defending-side reading of the play-by-play. ESPN credits a won challenge as
# ``tackle`` / ``interception`` / ``blocked-pass`` and a lost one as ``attempted-tackle``.
DUEL_WON_TYPES = {"tackle", "interception", "blocked-pass"}
DUEL_LOST_TYPES = {"attempted-tackle"}
CLEARANCE_TYPES = {"clear", "clearance"}
POSTURE_KEYS = (
    "duels_won",
    "duels_lost",
    "clearances",
    "box_actions",
    "entries_allowed",
    "central_allowed",
    "f3_allowed",
)


def _empty_posture() -> dict[str, Any]:
    out: dict[str, Any] = {k: 0 for k in POSTURE_KEYS}
    out["minutes"] = 0
    return out


def defence_from_plays(
    plays: list[dict[str, Any]],
    *,
    home_id: str = "",
    away_id: str = "",
    home: str = "",
    away: str = "",
) -> dict[str, dict[str, dict[str, Any]]]:
    """
    How each side defended, per half: ``{"1": {"home": {...}, "away": {...}}, "2": {...}}``.

    Every block is that side's *defending* view —
    ``duels_won`` / ``duels_lost``: challenges in its own half,
    ``clearances``: balls hoofed clear,
    ``box_actions``: its on-ball events inside its own penalty area,
    ``entries_allowed``: opponent passes received in its box (same reading as
    ``box_entries``), ``central_allowed`` those landing in front of goal,
    ``f3_allowed``: opponent passes that carried the ball into its final third,
    ``minutes``: how much of the half has been played (for per-45′ rates).
    There is no tracking data, so compactness is read from where the defending
    side's actions happen and what gets past them.
    """
    out = {
        "1": {"home": _empty_posture(), "away": _empty_posture()},
        "2": {"home": _empty_posture(), "away": _empty_posture()},
    }
    latest_s = {1: None, 2: None}
    for play in plays:
        pmin = _play_minute(play)
        if pmin is None:
            continue
        period = _play_period(play)
        if period is None:
            period = 1 if pmin <= 45 else 2
        if period not in (1, 2):
            continue
        secs = _play_elapsed_seconds(play)
        if secs is not None:
            latest_s[period] = secs if latest_s[period] is None else max(latest_s[period], secs)
        ptype = _play_type(play)
        side = _side_for_team(
            _team_id_from_play(play), home_id=home_id, away_id=away_id, home=home, away=away, play=play
        )
        if side not in {"home", "away"}:
            continue
        other = "away" if side == "home" else "home"
        mine = out[str(period)][side]
        theirs = out[str(period)][other]
        sx = _coord(play, "fieldPositionX")
        sy = _coord(play, "fieldPositionY")
        own_half = sx is not None and sx < 50.0
        if ptype in DUEL_WON_TYPES and own_half:
            mine["duels_won"] += 1
        elif ptype in DUEL_LOST_TYPES and own_half:
            mine["duels_lost"] += 1
        if ptype in CLEARANCE_TYPES:
            mine["clearances"] += 1
        if sx is not None and sy is not None and (sx or sy) and _in_box(100.0 - sx, sy):
            mine["box_actions"] += 1
        if _is_box_entry(ptype, play):
            theirs["entries_allowed"] += 1
            end = _pass_end(play)
            if end is not None and CENTRAL_Y_MIN <= end[1] <= CENTRAL_Y_MAX:
                theirs["central_allowed"] += 1
        if _is_final_third_entry(ptype, play):
            theirs["f3_allowed"] += 1
    for period, secs in latest_s.items():
        if secs is None:
            continue
        # ESPN's clock runs through the match, so the second half starts at 45:00.
        played = secs / 60.0 - (45.0 if period == 2 else 0.0)
        minutes = int(max(1, min(60, round(played))))
        for side in ("home", "away"):
            out[str(period)][side]["minutes"] = minutes
    return out


def box_entries_from_plays(
    plays: list[dict[str, Any]],
    *,
    home_id: str = "",
    away_id: str = "",
    home: str = "",
    away: str = "",
) -> dict[str, dict[str, list[int]]]:
    """
    Minutes of every penalty-box entry per half and side:
    ``{"1": {"home": [...], "away": [...]}, "2": {...}}``.

    Box entries — not shots — are what separates goalless halves from the rest
    in the archive (see ``eeesoc.nogoal``), so they are kept at minute level.
    """
    out: dict[str, dict[str, list[int]]] = {"1": {"home": [], "away": []}, "2": {"home": [], "away": []}}
    for play in plays:
        ptype = _play_type(play)
        if not _is_box_entry(ptype, play):
            continue
        pmin = _play_minute(play)
        period = _play_period(play)
        if pmin is None:
            continue
        if period is None:
            period = 1 if pmin <= 45 else 2
        if period not in (1, 2):
            continue
        side = _side_for_team(
            _team_id_from_play(play), home_id=home_id, away_id=away_id, home=home, away=away, play=play
        )
        if side not in {"home", "away"}:
            continue
        out[str(period)][side].append(int(pmin))
    for half in out.values():
        for side in half.values():
            side.sort()
    return out


# —— Goal categories ——
#
# ESPN labels set pieces, counters, penalties and own goals on the goal play
# itself (``shotInfo``) and gives the distance (``statYardage``). The two reads
# it does not make — a defensive mistake and a piece of individual brilliance —
# come from the plays in the seconds before the shot.
GOAL_CATEGORIES = ("team", "mistake", "solo", "screamer", "set_piece", "free_kick", "counter", "penalty", "own_goal", "scramble")
GOAL_TAG_VERSION = 1
GOAL_SEQUENCE_S = 25.0  # how far back the attacking sequence is read
SCREAMER_YARDS = 25
SCREAMER_XG = 0.04
SOLO_CARRY = 25.0  # pitch units (x runs 0–100 over ~105 m) the scorer carried the ball
GIFT_X_MAX = 35.0  # the defender's own third, in his attacking frame
GIFT_GAP_S = 12.0
CLEAR_GAP_S = 5.0
SPILL_GAP_S = 6.0
_GIFT_TYPES = {"dispossessed", "ball-touch", "attempted-tackle", "pass", "blocked-pass", "take-on"}
_SPILL_TYPES = {"save", "punch", "claim"}
_GIFT_VERBS = {
    "ball-touch": "miscontrol",
    "dispossessed": "dispossessed",
    "attempted-tackle": "missed tackle",
    "pass": "pass cut out",
    "blocked-pass": "pass blocked",
    "take-on": "lost the ball",
    "clear": "clearance straight back",
    "save": "keeper spill",
    "punch": "keeper punch",
    "claim": "keeper drop",
}
_ATHLETE_ID_RE = re.compile(r"/athletes/(\d+)")
_PLAY_ACTOR_RE = re.compile(r"^(.+?)\s*\(")
_SET_PIECE_INFO = {"from corner": "corner", "set piece": "set piece", "throw-in set piece": "throw-in"}


def _play_athlete(play: dict[str, Any]) -> str | None:
    for part in play.get("participants") or []:
        m = _ATHLETE_ID_RE.search(str((part.get("athlete") or {}).get("$ref") or ""))
        if m:
            return m.group(1)
    return None


def _play_seconds(play: dict[str, Any]) -> float | None:
    clock = play.get("clock") or {}
    if not isinstance(clock, dict) or clock.get("value") is None:
        return None
    try:
        return float(clock["value"])
    except (TypeError, ValueError):
        return None


def _play_actor(play: dict[str, Any]) -> str:
    """'Jon Ander Olasagasti (Levante) Ball touch at 36'' → 'Jon Ander Olasagasti'."""
    m = _PLAY_ACTOR_RE.match(str(play.get("text") or play.get("alternativeText") or ""))
    return m.group(1).strip() if m else ""


def _carry_distance(play: dict[str, Any], goal: dict[str, Any]) -> float | None:
    x, y = _coord(play, "fieldPositionX"), _coord(play, "fieldPositionY")
    gx, gy = _coord(goal, "fieldPositionX"), _coord(goal, "fieldPositionY")
    if None in (x, y, gx, gy):
        return None
    # y runs 0–100 over ~68 m against x's ~105 m: scale so the carry is in x-units.
    return ((gx - x) ** 2 + ((gy - y) * 0.68) ** 2) ** 0.5


def classify_goal(plays: list[dict[str, Any]], index: int) -> dict[str, Any]:
    """
    Category and a one-line reason for the goal at ``plays[index]``.

    ``team`` a passing move (3+ passes after winning the ball, or an assist with no
    gift), ``mistake`` the defending side lost it in its own third and the attackers
    needed at most one pass, ``solo`` the scorer beat a man or carried the ball
    ``SOLO_CARRY`` to the shot, ``screamer`` ``SCREAMER_YARDS``+ out or a tiny-xG
    shot from outside the box, ``set_piece`` / ``free_kick`` / ``counter`` /
    ``penalty`` / ``own_goal`` straight from ESPN's ``shotInfo``, and ``scramble``
    for a loose ball in the box with no read either way.
    """
    goal = plays[index]
    team = _team_id_from_play(goal)
    scorer = _play_athlete(goal)
    text = str(goal.get("text") or "").lower()
    info = str((goal.get("shotInfo") or {}).get("text") or "").lower()
    yards = _safe_int(goal.get("statYardage"), 0)
    xg = _safe_float(goal.get("expectedGoals"))
    t0 = _play_seconds(goal)
    out: dict[str, Any] = {"category": "team", "reason": "", "yards": yards or None, "shot_info": info or None}

    def done(category: str, reason: str) -> dict[str, Any]:
        out.update(category=category, reason=reason)
        return out

    if info == "own goal" or goal.get("ownGoal") or _is_own_goal(_play_type(goal), goal):
        return done("own_goal", "own goal")
    if info == "penalty" or goal.get("penaltyKick") or _is_penalty_goal(_play_type(goal), goal):
        return done("penalty", "penalty")
    if info == "free kick":
        return done("free_kick", f"direct free kick{f', {yards} yards' if yards else ''}")
    if info in _SET_PIECE_INFO:
        return done("set_piece", f"from a {_SET_PIECE_INFO[info]}" + (" · header" if "header" in text else ""))

    window = [
        p
        for p in plays[:index]
        if t0 is None or ((s := _play_seconds(p)) is not None and 0 <= t0 - s <= GOAL_SEQUENCE_S)
    ]
    # The attacking sequence starts after the defending side's last touch.
    cut = max((j for j, p in enumerate(window) if (tid := _team_id_from_play(p)) and tid != team), default=-1)
    last_theirs = window[cut] if cut >= 0 else None
    seq = window[cut + 1 :]
    passes = [p for p in seq if _play_type(p) in {"pass", "cross", "through-ball"}]
    take_ons = [p for p in seq if _play_type(p) == "take-on" and scorer and _play_athlete(p) == scorer]
    carry = None
    for p in reversed(seq):
        if scorer and _play_athlete(p) == scorer and _play_type(p) in {"pass", "ball-touch", "take-on", "interception", "tackle"}:
            carry = _carry_distance(p, goal)
            break

    if yards >= SCREAMER_YARDS or (xg is not None and xg < SCREAMER_XG and "outside the box" in text):
        bits = [f"{yards} yards out" if yards else "from outside the box"]
        if xg is not None:
            bits.append(f"xG {xg:.2f}")
        return done("screamer", ", ".join(bits))
    if take_ons or (carry is not None and carry >= SOLO_CARRY):
        if take_ons:
            n = len(take_ons)
            return done("solo", f"beat {n} defender{'s' if n > 1 else ''} on the way to the shot")
        return done("solo", f"carried the ball {carry * 1.05:.0f}m to the shot")

    if last_theirs is not None:
        lt = _play_type(last_theirs)
        lx = _coord(last_theirs, "fieldPositionX")
        ts = _play_seconds(last_theirs)
        gap = (t0 - ts) if (t0 is not None and ts is not None) else None
        who = _play_actor(last_theirs)
        crossed = "with a cross" in text
        gift = lt in _GIFT_TYPES and lx is not None and lx < GIFT_X_MAX and (gap is None or gap <= GIFT_GAP_S) and len(passes) <= 1 and not crossed
        clear_back = lt == "clear" and lx is not None and lx < GIFT_X_MAX and gap is not None and gap <= CLEAR_GAP_S and not passes
        spill = lt in _SPILL_TYPES and gap is not None and gap <= SPILL_GAP_S
        if gift or clear_back or spill:
            verb = _GIFT_VERBS.get(lt, "lost the ball")
            where = "" if spill else (" in his own box" if lx is not None and lx < 100 - BOX_X_MIN else " in his own third")
            follow = "straight to the shot" if not passes else "one pass later"
            return done("mistake", f"{who + ' ' if who else ''}{verb}{where}, {follow}")

    if info == "fast break":
        return done("counter", f"fast break, {len(passes)} pass{'es' if len(passes) != 1 else ''}")
    if len(passes) >= 3:
        return done("team", f"{len(passes)}-pass move" + (" · header" if "header" in text else ""))
    if "assisted by" in text:
        return done("team", "assisted" + (" from a cross" if "with a cross" in text else "") + (" · header" if "header" in text else ""))
    return done("scramble", "loose ball in the box")


def goal_tags_from_plays(plays: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Every scoring play, in order, with its category — the shape the archive backfill stamps onto records."""
    tags = []
    for i, play in enumerate(plays):
        ptype = _normalize_play_type(_play_type(play))
        if play.get("shootout"):
            continue
        if not (play.get("scoringPlay") or ptype in GOAL_TYPES or _is_own_goal(ptype, play)):
            continue
        tag = classify_goal(plays, i)
        tags.append(
            {
                "minute": _play_minute(play),
                "period": _play_period(play),
                "text": str(play.get("shortText") or play.get("text") or ""),
                "category": tag["category"],
                "reason": tag["reason"],
            }
        )
    return tags


def _normalize_play_type(ptype: str) -> str:
    if _is_own_goal(ptype):
        return "own-goal"
    if ptype.startswith("penalty") and "scor" in ptype:
        return "penalty---scored"
    # ESPN variants: goal---header, goal---volley — but not goal-kick
    if ptype == "goal" or ptype.startswith("goal---"):
        return "goal"
    return ptype


def _is_possession_play(ptype: str) -> bool:
    """On-ball events that count toward rolling possession share."""
    if ptype in POSSESSION_TYPES:
        return True
    if ptype.startswith(("pass", "cross", "through", "shot", "goal---")):
        return True
    return ptype.startswith("penalty") and "scor" in ptype


def _is_duel_play(ptype: str) -> bool:
    """1v1 / contest events that count toward the duel clock."""
    if ptype in DUEL_TYPES:
        return True
    return ptype.startswith(("tackle", "aerial", "challenge", "intercept"))


def _event_kind(ptype: str, *, scoring: bool) -> str | None:
    """Most specific marker: own_goal > goal > shot_on > blocked > shot > corner."""
    if ptype == "own-goal" or _is_own_goal(ptype):
        return "own_goal"
    if ptype in GOAL_TYPES or (scoring and ptype in SHOT_ON_TYPES):
        return "goal"
    if ptype in SHOT_ON_TYPES:
        return "shot_on"
    if ptype in BLOCKED_TYPES:
        return "blocked"
    if ptype in SHOT_OFF_TYPES or ptype in SHOT_TYPES:
        return "shot"
    if ptype in CORNER_TYPES:
        return "corner"
    return None


def _safe_float(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _play_elapsed_seconds(play: dict[str, Any]) -> int | None:
    clock = play.get("clock") or {}
    if isinstance(clock, dict) and clock.get("value") is not None:
        try:
            return max(0, int(float(clock["value"])))
        except (TypeError, ValueError):
            return None
    minute = _play_minute(play)
    if minute is None:
        return None
    return max(0, (minute - 1) * 60)


_FROZEN_CLOCK_TOKENS = ("ht", "half", "ft", "end", "sched", "postpon", "delay", "abandon")

_TERRITORY_COLS = 6
_TERRITORY_ROWS = 4


def _build_territory(
    points: list[tuple[Any, ...]],
    *,
    now_minute: int | None = None,
    window: int = PRESSURE_WINDOW_MIN,
) -> dict[str, Any]:
    """
    Aggregate positioned plays into a pitch-occupancy map.

    ESPN play coordinates are team-relative (each side attacks x→100), so away
    events are mirrored onto one absolute pitch with HOME attacking right.
    ``points`` is ``(x, y, side)`` or ``(x, y, side, minute)`` with side in
    ``{"home", "away"}``.  When ``now_minute`` is set, only the last ``window``
    minutes are counted — the same slice as the pressure bar — so a first-half
    siege that flipped after the break does not wash out.
    """
    lo = _window_lo(now_minute, window) if now_minute else 0
    hi = now_minute or 0
    cells = [[0] * _TERRITORY_COLS for _ in range(_TERRITORY_ROWS)]
    thirds = [0, 0, 0]  # home-defensive | middle | home-attacking
    side_counts = {"home": 0, "away": 0}
    total = 0

    for pt in points:
        x, y, side = pt[0], pt[1], pt[2]
        minute = pt[3] if len(pt) > 3 else None
        if now_minute and minute is not None and (minute < lo or minute > hi):
            continue
        if side == "away":
            x, y = 100.0 - x, 100.0 - y
        x = min(99.99, max(0.0, x))
        y = min(99.99, max(0.0, y))
        col = int(x / 100.0 * _TERRITORY_COLS)
        row = int(y / 100.0 * _TERRITORY_ROWS)
        cells[row][col] += 1
        thirds[0 if x < 100 / 3 else (1 if x < 200 / 3 else 2)] += 1
        side_counts[side] += 1
        total += 1
    max_cell = max((max(r) for r in cells), default=0)
    pct = [round(t / total, 3) if total else None for t in thirds]

    # Most of any match is played in the middle third, so test for an
    # attacking tilt first — otherwise "midfield" swallows every game.
    label = "balanced"
    if total < 15:
        label = "warming_up"
    elif pct[2] >= 0.30 and pct[2] - pct[0] >= 0.10:
        label = "home_attacking"
    elif pct[0] >= 0.30 and pct[0] - pct[2] >= 0.10:
        label = "away_attacking"
    elif pct[1] >= 0.42:
        label = "midfield"

    ball_total = side_counts["home"] + side_counts["away"]
    return {
        "cols": _TERRITORY_COLS,
        "rows": _TERRITORY_ROWS,
        "cells": cells,
        "max": max_cell,
        "total": total,
        "thirds": {"home_def": pct[0], "mid": pct[1], "home_att": pct[2]},
        "ball_share": {
            "home": round(side_counts["home"] / ball_total, 3) if ball_total else None,
            "away": round(side_counts["away"] / ball_total, 3) if ball_total else None,
        },
        "label": label,
        "window": window if now_minute else None,
        "from_minute": lo if now_minute else None,
        "to_minute": now_minute,
    }


_ATT_THIRD_X = 200.0 / 3.0
# ESPN team-relative box: roughly the last 17m of the pitch, central 58% of width.
_BOX_X = 83.0
_BOX_Y_LO, _BOX_Y_HI = 21.0, 79.0
_PRESSURE_MIN_ACTIONS = 20
_PRESSURE_MIN_FINAL_THIRD = 6
_PRESSURE_TILT = 0.62

_PRESSURE_SHOT_KINDS = {"shot", "shot_on", "blocked", "goal"}

_POSSESSION_MIN_ACTIONS = 12
_POSSESSION_TILT = 0.58
_DUEL_MIN_ACTIONS = 6
_DUEL_TILT = 0.58


def _pressure_verdict(
    *,
    actions: int,
    final_third: int,
    share_home: float | None,
) -> tuple[str, str | None]:
    """Who is pinning whom, or quiet / even when the window is too thin."""
    if actions < _PRESSURE_MIN_ACTIONS or final_third < _PRESSURE_MIN_FINAL_THIRD:
        return "quiet", None
    if share_home is not None and share_home >= _PRESSURE_TILT:
        return "home", "home"
    if share_home is not None and (1.0 - share_home) >= _PRESSURE_TILT:
        return "away", "away"
    return "even", None


def _build_pressure(
    points: list[tuple[int, float, float, str, str | None]],
    *,
    now_minute: int,
    window: int = PRESSURE_WINDOW_MIN,
) -> dict[str, Any]:
    """
    Rolling-window pressure: who keeps getting into the other side's final third.

    ``points`` is (minute, x, y, side, kind) with team-relative coordinates
    (each side attacks x→100). Territory alone hides this — a first-half
    Udinese siege and a second-half Lazio siege sum to "even". ``series`` is
    the same window evaluated at every minute so the chiclet can show how
    the squeeze has shifted (what it looked like 10′ ago, not just now).
    """
    lo = max(1, now_minute - window + 1)
    stats: dict[str, dict[str, int]] = {
        side: {"actions": 0, "final_third": 0, "box": 0, "shots": 0, "corners": 0}
        for side in ("home", "away")
    }
    for minute, x, y, side, kind in points:
        if side not in stats or minute < lo or minute > now_minute:
            continue
        s = stats[side]
        s["actions"] += 1
        if x >= _ATT_THIRD_X:
            s["final_third"] += 1
        if x >= _BOX_X and _BOX_Y_LO <= y <= _BOX_Y_HI:
            s["box"] += 1
        if kind in _PRESSURE_SHOT_KINDS:
            s["shots"] += 1
        elif kind == "corner":
            s["corners"] += 1

    actions = stats["home"]["actions"] + stats["away"]["actions"]
    final_third = stats["home"]["final_third"] + stats["away"]["final_third"]
    share_home = stats["home"]["final_third"] / final_third if final_third else None
    share_away = 1.0 - share_home if share_home is not None else None
    label, leader = _pressure_verdict(
        actions=actions, final_third=final_third, share_home=share_home
    )

    return {
        "window": window,
        "from_minute": lo,
        "to_minute": now_minute,
        "home": stats["home"],
        "away": stats["away"],
        "share": {
            "home": round(share_home, 3) if share_home is not None else None,
            "away": round(share_away, 3) if share_away is not None else None,
        },
        "label": label,
        "leader": leader,
        "series": _build_pressure_series(points, now_minute=now_minute, window=window),
    }


def _build_pressure_series(
    points: list[tuple[int, float, float, str, str | None]],
    *,
    now_minute: int,
    window: int = PRESSURE_WINDOW_MIN,
) -> list[dict[str, Any]]:
    """
    One rolling-window snapshot per minute from 1′ to ``now_minute``.

    Quiet minutes (too few actions) keep ``home``/``away`` null so the
    graph draws a gap instead of inventing a 50-50.
    """
    now_minute = max(1, min(90, int(now_minute)))
    n = now_minute + 1
    home_ft = [0] * n
    away_ft = [0] * n
    home_act = [0] * n
    away_act = [0] * n
    for minute, x, _y, side, _kind in points:
        if minute < 1 or minute > now_minute:
            continue
        if side == "home":
            home_act[minute] += 1
            if x >= _ATT_THIRD_X:
                home_ft[minute] += 1
        elif side == "away":
            away_act[minute] += 1
            if x >= _ATT_THIRD_X:
                away_ft[minute] += 1

    def _prefix(arr: list[int]) -> list[int]:
        out = [0] * n
        running = 0
        for i in range(1, n):
            running += arr[i]
            out[i] = running
        return out

    h_ft = _prefix(home_ft)
    a_ft = _prefix(away_ft)
    h_act = _prefix(home_act)
    a_act = _prefix(away_act)

    series: list[dict[str, Any]] = []
    for t in range(1, now_minute + 1):
        lo = max(1, t - window + 1)
        prev = lo - 1
        home_final = h_ft[t] - h_ft[prev]
        away_final = a_ft[t] - a_ft[prev]
        actions = (h_act[t] - h_act[prev]) + (a_act[t] - a_act[prev])
        final_third = home_final + away_final
        share_home = home_final / final_third if final_third else None
        label, leader = _pressure_verdict(
            actions=actions, final_third=final_third, share_home=share_home
        )
        readable = label != "quiet" and share_home is not None
        series.append(
            {
                "minute": t,
                "home": round(share_home, 3) if readable else None,
                "away": round(1.0 - share_home, 3) if readable else None,
                "label": label,
                "leader": leader,
                "final_third": {"home": home_final, "away": away_final},
            }
        )
    return series


def _share_verdict(
    *,
    actions: int,
    min_actions: int,
    share_home: float | None,
    tilt: float,
) -> tuple[str, str | None]:
    """Who is ahead on a rolling share, or quiet / even when the window is thin."""
    if actions < min_actions or share_home is None:
        return "quiet", None
    if share_home >= tilt:
        return "home", "home"
    if (1.0 - share_home) >= tilt:
        return "away", "away"
    return "even", None


def _build_share_clock(
    points: list[tuple[int, str]],
    *,
    now_minute: int,
    window: int = PRESSURE_WINDOW_MIN,
    min_actions: int,
    tilt: float,
) -> dict[str, Any]:
    """
    Rolling-window share of tagged plays (possession or duels).

    ``points`` is ``(minute, side)``. ``series`` is the same window at every
    minute so the chiclet can draw three lines — home, away, and 50% — and
    keep a first-half siege visible after the game flips.
    """
    lo = max(1, now_minute - window + 1)
    counts = {"home": 0, "away": 0}
    for minute, side in points:
        if side not in counts or minute < lo or minute > now_minute:
            continue
        counts[side] += 1
    actions = counts["home"] + counts["away"]
    share_home = counts["home"] / actions if actions else None
    share_away = 1.0 - share_home if share_home is not None else None
    label, leader = _share_verdict(
        actions=actions, min_actions=min_actions, share_home=share_home, tilt=tilt
    )
    return {
        "window": window,
        "from_minute": lo,
        "to_minute": now_minute,
        "home": counts["home"],
        "away": counts["away"],
        "share": {
            "home": round(share_home, 3) if share_home is not None else None,
            "away": round(share_away, 3) if share_away is not None else None,
        },
        "label": label,
        "leader": leader,
        "series": _build_share_series(
            points,
            now_minute=now_minute,
            window=window,
            min_actions=min_actions,
            tilt=tilt,
        ),
    }


def _build_share_series(
    points: list[tuple[int, str]],
    *,
    now_minute: int,
    window: int,
    min_actions: int,
    tilt: float,
) -> list[dict[str, Any]]:
    """One rolling-window share per minute; quiet minutes stay null (no fake 50-50)."""
    now_minute = max(1, min(90, int(now_minute)))
    n = now_minute + 1
    home_n = [0] * n
    away_n = [0] * n
    for minute, side in points:
        if minute < 1 or minute > now_minute:
            continue
        if side == "home":
            home_n[minute] += 1
        elif side == "away":
            away_n[minute] += 1

    def _prefix(arr: list[int]) -> list[int]:
        out = [0] * n
        running = 0
        for i in range(1, n):
            running += arr[i]
            out[i] = running
        return out

    h = _prefix(home_n)
    a = _prefix(away_n)
    series: list[dict[str, Any]] = []
    for t in range(1, now_minute + 1):
        lo = max(1, t - window + 1)
        prev = lo - 1
        home_c = h[t] - h[prev]
        away_c = a[t] - a[prev]
        actions = home_c + away_c
        share_home = home_c / actions if actions else None
        label, leader = _share_verdict(
            actions=actions, min_actions=min_actions, share_home=share_home, tilt=tilt
        )
        readable = label != "quiet" and share_home is not None
        series.append(
            {
                "minute": t,
                "home": round(share_home, 3) if readable else None,
                "away": round(1.0 - share_home, 3) if readable else None,
                "label": label,
                "leader": leader,
                "counts": {"home": home_c, "away": away_c},
            }
        )
    return series


_HALF_SPAN = {"1h": (0.0, 45.0), "2h": (45.0, 90.0)}


def _play_minute_exact(play: dict[str, Any], minute: int) -> float:
    """Minute with seconds when ESPN files ``clock.value``; else the whole minute."""
    clock = play.get("clock") or {}
    if isinstance(clock, dict) and clock.get("value") is not None:
        try:
            return max(0.0, float(clock["value"]) / 60.0)
        except (TypeError, ValueError):
            pass
    return float(minute)


def _touch_counts(points: list[tuple[int, str]]) -> dict[str, list[int]]:
    """On-ball plays per side for each match minute (index = minute, 0–90)."""
    out = {"home": [0] * 91, "away": [0] * 91}
    for minute, side in points:
        if side in out:
            out[side][max(0, min(90, int(minute)))] += 1
    return out


def touch_counts_from_plays(
    plays: list[dict[str, Any]],
    *,
    home_id: str = "",
    away_id: str = "",
    home: str = "",
    away: str = "",
) -> dict[str, list[int]]:
    """
    Per-minute on-ball play counts, the same plays the possession ribbons read.

    Kept at minute level so a side's possession share *up to any minute* of a
    past game can be compared with a live game at the same minute.
    """
    points: list[tuple[int, str]] = []
    for play in plays:
        ptype = _normalize_play_type(_play_type(play))
        if _is_own_goal(ptype, play) or not _is_possession_play(ptype):
            continue
        pmin = _play_minute(play)
        if pmin is None:
            continue
        side = _side_for_team(
            _team_id_from_play(play), home_id=home_id, away_id=away_id, home=home, away=away, play=play
        )
        if side in {"home", "away"}:
            points.append((pmin, side))
    return _touch_counts(points)


def _build_possession_spells(
    touches: list[tuple[float, str, str]],
    *,
    now_minute: int,
    final: bool = False,
) -> dict[str, Any]:
    """
    Who had the ball, minute by minute, as coloured spells per half.

    ``touches`` is ``(minute_float, side, half)`` for every on-ball play. A
    spell starts at a team's first touch and runs until the other side's next
    touch; the open spell runs to the current minute (or the end of the half).
    Sub-minute flips inside one minute collapse to whoever ended it.
    """
    out: dict[str, Any] = {}
    now = float(max(0, min(90, int(now_minute))))
    for half, (lo, hi) in _HALF_SPAN.items():
        pts = sorted(((t, s) for t, s, h in touches if h == half and s in {"home", "away"}), key=lambda p: p[0])
        if half == "1h":
            end = hi if (now >= hi or final) else max(lo, now)
        else:
            end = hi if final else max(lo, min(hi, now))
        spells: list[dict[str, Any]] = []
        for t, side in pts:
            t = max(lo, min(hi, float(t)))
            if spells and spells[-1]["side"] == side:
                continue
            if spells:
                spells[-1]["to"] = t
            spells.append({"from": t, "to": t, "side": side})
        if spells:
            spells[-1]["to"] = max(spells[-1]["from"], end)
        # A one-second wobble draws as a stripe; keep flips that lasted a bit and
        # hand the wobble's start to whoever ended up with the ball.
        kept: list[dict[str, Any]] = []
        pending: float | None = None
        for sp in spells:
            if sp["to"] - sp["from"] < 0.05 and kept:
                if pending is None:
                    pending = sp["from"]
                continue
            start = pending if pending is not None else sp["from"]
            pending = None
            if kept and kept[-1]["side"] == sp["side"]:
                kept[-1]["to"] = sp["to"]
                continue
            if kept:
                kept[-1]["to"] = start
            kept.append({"from": start, "to": sp["to"], "side": sp["side"]})
        if kept and spells:
            kept[-1]["to"] = max(kept[-1]["to"], spells[-1]["to"])
        held = {"home": 0.0, "away": 0.0}
        for sp in kept:
            held[sp["side"]] += max(0.0, sp["to"] - sp["from"])
        total = held["home"] + held["away"]
        out[half] = {
            "from": lo,
            "to": hi,
            "now": end,
            "spells": [
                {"from": round(sp["from"], 2), "to": round(sp["to"], 2), "side": sp["side"]} for sp in kept
            ],
            "minutes": {"home": round(held["home"], 1), "away": round(held["away"], 1)},
            "share": {
                "home": round(held["home"] / total, 3) if total else None,
                "away": round(held["away"] / total, 3) if total else None,
            },
            "flips": max(0, len(kept) - 1),
        }
    return out


INTENSITY_WINDOW_MIN = 5
INTENSITY_SWING_SEC = 22.0
INTENSITY_PRIOR_MEAN = 0.33
_PITCH_X_M = 105.0
_PITCH_Y_M = 68.0
_END_LO = 100.0 / 3.0
_END_HI = 200.0 / 3.0


def _intensity_end(x: float) -> str | None:
    """Which end of the absolute pitch the ball is in, or None in midfield."""
    if x <= _END_LO:
        return "L"
    if x >= _END_HI:
        return "R"
    return None


def _pitch_metres(x0: float, y0: float, x1: float, y1: float) -> float:
    dx = (x1 - x0) / 100.0 * _PITCH_X_M
    dy = (y1 - y0) / 100.0 * _PITCH_Y_M
    return math.hypot(dx, dy)


def intensity_score(swings: float, ball_km: float, plays: float) -> float:
    """0–1 frantic-ness: end-to-end swings first, then how far the ball travelled."""
    raw = (
        0.55 * math.tanh(swings / 2.4)
        + 0.35 * math.tanh(ball_km / 0.85)
        + 0.10 * math.tanh(plays / 18.0)
    )
    return round(min(1.0, max(0.0, raw)), 3)


def _intensity_swings(
    points: list[tuple[float, float, float]],
    *,
    swing_sec: float = INTENSITY_SWING_SEC,
) -> list[float]:
    """Minutes where the ball reached the opposite end within ``swing_sec``."""
    last_end: str | None = None
    last_t: float | None = None
    swings: list[float] = []
    for t, x, _y in points:
        end = _intensity_end(x)
        if end is None:
            continue
        if last_end and last_end != end and last_t is not None:
            if (t - last_t) * 60.0 <= swing_sec:
                swings.append(t)
        last_end, last_t = end, t
    return swings


def _intensity_travel(
    points: list[tuple[float, float, float]],
) -> list[tuple[float, float]]:
    """(arrival_minute, metres) for each hop that looks like real ball movement."""
    hops: list[tuple[float, float]] = []
    prev: tuple[float, float, float] | None = None
    for t, x, y in points:
        if prev is not None:
            dt = t - prev[0]
            if 0.0 < dt <= 2.0:
                hops.append((t, _pitch_metres(prev[1], prev[2], x, y)))
        prev = (t, x, y)
    return hops


def _build_intensity(
    points: list[tuple[float, float, float]],
    *,
    now_minute: int,
    window: int = INTENSITY_WINDOW_MIN,
    league: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """
    How frantic the game is — not who is pinning whom.

    Pressure can be 50-50 in a ping-pong and still look "even". Intensity
    rises when the ball goes from one end to the other in a short time
    (everyone tracking back or breaking) and when it covers a lot of grass.
    ESPN publishes no player GPS, so metres are the ball's path, not miles run.
    """
    now_minute = max(1, min(90, int(now_minute)))
    pts = sorted(
        ((float(t), float(x), float(y)) for t, x, y in points if t is not None),
        key=lambda p: p[0],
    )
    pts = [p for p in pts if 0.0 <= p[0] <= now_minute + 0.99]
    swings = _intensity_swings(pts)
    hops = _intensity_travel(pts)

    def _in_window(t: float, lo: float, hi: float) -> bool:
        return lo < t <= hi

    series: list[dict[str, Any]] = []
    for t in range(1, now_minute + 1):
        lo = max(0.0, float(t - window))
        hi = float(t)
        n_swing = sum(1 for s in swings if _in_window(s, lo, hi))
        metres = sum(m for ht, m in hops if _in_window(ht, lo, hi))
        n_play = sum(1 for p in pts if lo < p[0] <= hi)
        km = metres / 1000.0
        series.append(
            {
                "minute": t,
                "score": intensity_score(n_swing, km, n_play),
                "swings": n_swing,
                "ball_km": round(km, 3),
                "plays": n_play,
            }
        )

    lo_now = max(0.0, float(now_minute - window))
    hi_now = float(now_minute)
    now_swings = sum(1 for s in swings if _in_window(s, lo_now, hi_now))
    now_m = sum(m for ht, m in hops if _in_window(ht, lo_now, hi_now))
    now_plays = sum(1 for p in pts if lo_now < p[0] <= hi_now)
    now_km = now_m / 1000.0
    total_km = sum(m for _t, m in hops) / 1000.0
    scores = [p["score"] for p in series]
    mean = round(sum(scores) / len(scores), 3) if scores else 0.0
    label = (
        "end to end"
        if series and series[-1]["score"] >= 0.62
        else "busy"
        if series and series[-1]["score"] >= 0.42
        else "steady"
        if series and series[-1]["score"] >= 0.22
        else "quiet"
    )
    return {
        "window": window,
        "to_minute": now_minute,
        "score": intensity_score(now_swings, now_km, now_plays),
        "label": label,
        "mean": mean,
        "swings": now_swings,
        "swings_total": len(swings),
        "ball_km": round(now_km, 3),
        "ball_km_total": round(total_km, 3),
        "ball_mi_total": round(total_km * 0.621371, 3),
        "plays": now_plays,
        "series": series,
        "league": league
        or {
            "mean": INTENSITY_PRIOR_MEAN,
            "series": None,
            "games": 0,
            "source": "prior",
        },
    }


def compact_intensity(block: dict[str, Any] | None) -> dict[str, Any] | None:
    """Archive-sized intensity: mean, totals, and the per-minute score strip."""
    if not isinstance(block, dict) or not block.get("series"):
        return None
    strip = []
    for pt in block["series"]:
        if isinstance(pt, dict):
            strip.append(round(float(pt.get("score") or 0.0), 3))
        else:
            strip.append(round(float(pt or 0.0), 3))
    return {
        "mean": block.get("mean"),
        "swings": block.get("swings_total", block.get("swings")),
        "ball_km": block.get("ball_km_total", block.get("ball_km")),
        "series": strip,
    }


def _abs_box_end(x: float, y: float) -> str | None:
    """Which penalty box on the absolute pitch (home attacks right), or None."""
    if y < BOX_Y_MIN or y > BOX_Y_MAX:
        return None
    if x >= BOX_X_MIN:
        return "R"
    if x <= (100.0 - BOX_X_MIN):
        return "L"
    return None


def _clock_from_minute(t: float) -> str:
    total = max(0, int(round(float(t) * 60.0)))
    mins, secs = divmod(total, 60)
    return f"{mins}'{secs:02d}" if secs else f"{mins}'"


def _cumulative_box_series(arrivals: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Step series of box touches, starting at 0' — same shape as the xG chart."""
    series: list[dict[str, Any]] = [{"minute": 0, "cumulative": 0}]
    for i, a in enumerate(arrivals, 1):
        series.append(
            {
                "minute": a["minute"],
                "cumulative": i,
                "box": a.get("box"),
                "clock": a.get("clock"),
                "half": a.get("half"),
            }
        )
    return series


def _build_end_to_end(
    points: list[tuple[Any, ...]],
    *,
    now_minute: int,
) -> dict[str, Any]:
    """
    When a team touches the ball in the opponent's penalty box.

    ``points`` is ``(minute_float, abs_x, abs_y, side)`` or the same plus a
    ``"1h"`` / ``"2h"`` half tag. Home attacks right, so the left box is
    home's and the right box is away's. A touch in a team's own box is
    ignored. A touch in the other box counts once; more touches in that same
    box do not count until the ball has been on the other half of the pitch.
    The latches reset at half-time.

    The chart puts the home box on the top rail and the away box on the bottom
    rail, with time across, so a flat run is the same end and a slope is the
    trip to the other box.
    """
    now_minute = max(1, min(90, int(now_minute)))
    pts = sorted(
        (
            (
                float(p[0]),
                float(p[1]),
                float(p[2]),
                p[3],
                p[4] if len(p) > 4 else ("2h" if float(p[0]) > 45.0 else "1h"),
            )
            for p in points
            if p and p[0] is not None and p[3] in {"home", "away"}
        ),
        key=lambda p: (p[4], p[0]),
    )
    open_box = {"L": True, "R": True}
    arrivals: dict[str, list[dict[str, Any]]] = {"home": [], "away": []}
    last_half: str | None = None

    for t, x, y, side, half in pts:
        if last_half and half != last_half:
            open_box["L"] = open_box["R"] = True
        last_half = half
        # The other half rearms the box we have left. Inside a box we are
        # still on that box's own half, so only the far box opens.
        if x > 50.0:
            open_box["L"] = True
        elif x < 50.0:
            open_box["R"] = True
        box = _abs_box_end(x, y)
        opp = "R" if side == "home" else "L"
        if box == opp and open_box[box]:
            arrivals[side].append(
                {
                    "minute": round(float(t), 2),
                    "box": box,
                    "clock": _clock_from_minute(t),
                    "half": half,
                }
            )
            open_box[box] = False

    home = arrivals["home"]
    away = arrivals["away"]
    return {
        "to_minute": now_minute,
        "home": _cumulative_box_series(home),
        "away": _cumulative_box_series(away),
        "home_total": len(home),
        "away_total": len(away),
    }


def _cumulative_xg_series(
    points: list[tuple[int, float]],
) -> list[dict[str, Any]]:
    """Build step series from (minute, xg) shot points, starting at 0'."""
    series: list[dict[str, Any]] = [{"minute": 0, "xg": 0.0, "cumulative": 0.0}]
    total = 0.0
    for minute, xg in sorted(points, key=lambda t: t[0]):
        total = round(total + xg, 4)
        series.append({"minute": minute, "xg": round(xg, 4), "cumulative": total})
    return series


# Seconds a referee is likely to add. One play takes a single main bucket
# (a yellow is not also a foul; a penalty goal is not also a plain goal).
# Treatment and a VAR mention are extra on top of that play. Whole minutes
# are the sum, rounded half-up. This is an anticipation, not the board.
_STOPPAGE_SECONDS = {
    "goals": 50,
    "penalties": 110,
    "penalty_miss": 70,
    "fouls": 10,
    "subs": 30,
    "injuries": 60,
    "injury_stretcher": 120,
    "yellows": 30,
    "reds": 90,
    "var": 120,
}
_ADDED_LABELS = (
    ("goals", "goal", "goals"),
    ("penalties", "penalty", "penalties"),
    ("fouls", "foul", "fouls"),
    ("subs", "substitution", "substitutions"),
    ("injuries", "injury", "injuries"),
    ("yellows", "yellow", "yellows"),
    ("reds", "red", "reds"),
    ("var", "VAR", "VAR"),
)
_VAR_RE = re.compile(r"\bvar\b|video assistant|video review", re.I)
_INJURY_RE = re.compile(r"injur|stretcher|treatment|physio|\bmedical\b", re.I)
_STRETCHER_RE = re.compile(r"stretcher", re.I)
_PENALTY_EVENT_RE = re.compile(r"\bpenalty\b(?!\s+(?:area|box|spot|arc))", re.I)


def _play_blob(play: dict[str, Any]) -> str:
    return " ".join(str(play.get(k) or "") for k in ("text", "shortText", "alternativeText"))


def _is_yellow_card(ptype: str, play: dict[str, Any] | None = None) -> bool:
    """A booking that does not send the player off."""
    if _is_red_card(ptype, play):
        return False
    blob = (ptype or "").lower().replace("_", "-").replace(" ", "-")
    if "yellow-card" in blob or blob in {"yellow", "yellowcard"}:
        return True
    if "card" in blob and "yellow" in blob and "red" not in blob:
        return True
    if play is None:
        return False
    text = _play_blob(play).lower()
    return "yellow card" in text and "red card" not in text and "second yellow" not in text


def _is_goal_stoppage(ptype: str, play: dict[str, Any]) -> bool:
    if _is_own_goal(ptype, play):
        return True
    if ptype in GOAL_TYPES:
        return True
    return bool(play.get("scoringPlay"))


def _is_penalty_stoppage(ptype: str, play: dict[str, Any]) -> bool:
    blob = (ptype or "").lower()
    if "penalty" in blob and "goal-kick" not in blob:
        return True
    return bool(_PENALTY_EVENT_RE.search(_play_blob(play)))


def _stoppage_bits(ptype: str, play: dict[str, Any]) -> list[tuple[str, int]]:
    """(count key, seconds) for one logged play. Empty when nothing stops the clock."""
    text = _play_blob(play)
    red = _is_red_card(ptype, play)
    yellow = _is_yellow_card(ptype, play)
    penalty = _is_penalty_stoppage(ptype, play)
    goal = _is_goal_stoppage(ptype, play)
    sub = _is_substitution(ptype, play)
    foul = "foul" in (ptype or "") and not red and not yellow
    injury = bool(_INJURY_RE.search(text)) or "injur" in (ptype or "").lower()
    var_type = (ptype or "").lower().replace("_", "-") in {"var", "var-review", "video-review"} or (
        ptype or ""
    ).lower().startswith("var")
    bits: list[tuple[str, int]] = []
    if red:
        bits.append(("reds", _STOPPAGE_SECONDS["reds"]))
    elif yellow:
        bits.append(("yellows", _STOPPAGE_SECONDS["yellows"]))
    elif penalty and goal:
        bits.append(("penalties", _STOPPAGE_SECONDS["penalties"]))
    elif penalty:
        bits.append(("penalties", _STOPPAGE_SECONDS["penalty_miss"]))
    elif goal:
        bits.append(("goals", _STOPPAGE_SECONDS["goals"]))
    elif sub:
        bits.append(("subs", _STOPPAGE_SECONDS["subs"]))
    elif foul:
        bits.append(("fouls", _STOPPAGE_SECONDS["fouls"]))
    if injury and not red and not yellow:
        seconds = _STOPPAGE_SECONDS["injury_stretcher"] if _STRETCHER_RE.search(text) else _STOPPAGE_SECONDS["injuries"]
        bits.append(("injuries", seconds))
    if var_type or _VAR_RE.search(text):
        bits.append(("var", _STOPPAGE_SECONDS["var"]))
    return bits


def _added_minutes(seconds: int) -> int:
    """Whole minutes. Under 30s stays 0; 30s rounds up to 1. Capped at 15."""
    if seconds <= 0:
        return 0
    return min(15, (int(seconds) + 30) // 60)


def _added_detail(bucket: dict[str, Any]) -> str:
    parts: list[str] = []
    for key, one, many in _ADDED_LABELS:
        n = int(bucket.get(key) or 0)
        if n:
            parts.append(f"{n} {one if n == 1 else many}")
    return ", ".join(parts)


def _empty_added() -> dict[str, Any]:
    bucket: dict[str, Any] = {"seconds": 0, "minutes": 0, "detail": ""}
    for key, _one, _many in _ADDED_LABELS:
        bucket[key] = 0
    return bucket


def added_time_from_plays(plays: list[dict[str, Any]]) -> dict[str, Any]:
    """
    Anticipated added time for each half.

    Goals, penalty kicks, fouls, substitutions, injuries, cards and VAR
    reviews each add a few seconds. ``minutes`` is what to show beside the
    clock; ``detail`` is the reason list. First-half stoppage (45'+n, period 1)
    stays on ``1h``.
    """
    halves = {"1h": _empty_added(), "2h": _empty_added()}
    for play in plays:
        if not isinstance(play, dict):
            continue
        ptype = _normalize_play_type(_play_type(play))
        bits = _stoppage_bits(ptype, play)
        if not bits:
            continue
        minute = _play_minute(play)
        period = _play_period(play)
        if minute is None and period is None:
            continue
        bucket = halves[_play_half(period, minute)]
        for key, seconds in bits:
            bucket["seconds"] = int(bucket["seconds"]) + int(seconds)
            bucket[key] = int(bucket.get(key) or 0) + 1
    for bucket in halves.values():
        bucket["minutes"] = _added_minutes(int(bucket["seconds"]))
        bucket["detail"] = _added_detail(bucket)
    return halves


def build_event_timeline(
    league_slug: str,
    event_id: str,
    *,
    home: str = "",
    away: str = "",
    home_id: str = "",
    away_id: str = "",
    clock: str = "",
    clock_seconds: int | None = None,
    home_score: int = 0,
    away_score: int = 0,
    fetcher: Callable[[str], dict[str, Any]] | None = None,
    use_cache: bool = True,
) -> dict[str, Any]:
    """
    Build a 0–90' event strip + cumulative xG series.

    Markers: shots, blocked, shots on target, goals, corners (home above / away below).
    A shot on target carries ``save`` (``good`` at or above ``GOOD_SAVE_XG``, else
    ``routine``), plus the keeper and where it was kept when the text says so.
    ``red_cards`` is each sending-off for the xG chart. ``xg`` holds per-side
    cumulative expected-goals vs minute for the chart.
    ``possession`` / ``duels`` are rolling last-15′ shares (home, away, 50%)
    of on-ball events and 1v1 contests, same window as pressure.
    ``intensity`` is end-to-end swings + ball travel over a rolling 5′ — how
    frantic the game is, not who is pinning whom.
    ``end_to_end`` is a separate chart: home box on top, away box on the bottom,
    time across. The same box does not count again until the ball has been on
    the other half.
    ``elapsed_seconds`` is the best live clock for a client-side 1s cursor tick;
    ``frozen`` flags HT/FT-style clocks where the tick should pause.
    ``added_time`` is the anticipated stoppage for each half (goals, fouls,
    injuries, substitutions, cards, VAR) — not the fourth official's board.
    """
    cache_key = f"tl:{league_slug}:{event_id}"
    if use_cache and cache_key in _timeline_cache:
        ts, payload = _timeline_cache[cache_key]
        ttl = _TIMELINE_FINAL_TTL_S if payload.get("final") else _TIMELINE_TTL_S
        if time.time() - ts < ttl:
            return payload

    plays = fetch_all_plays(league_slug, event_id, fetcher=fetcher)
    board_minute = parse_clock_minute(clock, default=1)
    # Play clocks often lead the scoreboard displayClock by a minute or more —
    # never draw the "now" cursor behind events we are already plotting.
    play_seconds = [s for p in plays if (s := _play_elapsed_seconds(p)) is not None]
    latest_play_seconds = max(play_seconds) if play_seconds else None
    latest_play = (
        (latest_play_seconds // 60) + 1 if latest_play_seconds is not None else board_minute
    )
    minute = max(1, min(90, max(board_minute, latest_play)))

    board_seconds = clock_seconds
    if board_seconds is None:
        board_seconds = max(0, (board_minute - 1) * 60)
    elapsed_seconds = min(max(board_seconds, latest_play_seconds or 0), 99 * 60)

    clock_l = clock.lower()
    frozen = any(tok in clock_l for tok in _FROZEN_CLOCK_TOKENS)
    final = _is_final_clock(clock)
    events: list[dict[str, Any]] = []
    counts = {
        "shot": 0,
        "shot_on": 0,
        "blocked": 0,
        "goal": 0,
        "own_goal": 0,
        "corner": 0,
        "home_shot": 0,
        "away_shot": 0,
        "home_shot_on": 0,
        "away_shot_on": 0,
        "home_blocked": 0,
        "away_blocked": 0,
        "home_goal": 0,
        "away_goal": 0,
        "home_own_goal": 0,
        "away_own_goal": 0,
        "home_corner": 0,
        "away_corner": 0,
        "foul": 0,
        "home_foul": 0,
        "away_foul": 0,
    }
    halves = {"1h": _empty_half_counts(), "2h": _empty_half_counts()}
    home_xg_pts: list[tuple[int, float]] = []
    away_xg_pts: list[tuple[int, float]] = []
    territory_pts: list[tuple[Any, ...]] = []
    pressure_pts: list[tuple[int, float, float, str, str | None]] = []
    poss_pts: list[tuple[int, str]] = []
    touches: list[tuple[float, str, str]] = []
    intensity_pts: list[tuple[float, float, float]] = []
    end_to_end_pts: list[tuple[float, float, float, str, str]] = []
    duel_pts: list[tuple[int, str]] = []
    bulletin: list[dict[str, Any]] = []
    red_cards: list[dict[str, Any]] = []

    for play_index, play in enumerate(plays):
        ptype = _normalize_play_type(_play_type(play))
        own = _is_own_goal(ptype, play)
        if own:
            ptype = "own-goal"
        pmin = _play_minute(play)
        tid = _team_id_from_play(play)
        side = (
            _side_for_own_goal(
                tid, home_id=home_id, away_id=away_id, home=home, away=away, play=play
            )
            if own
            else _side_for_team(
                tid, home_id=home_id, away_id=away_id, home=home, away=away, play=play
            )
        )
        xg = _safe_float(play.get("expectedGoals"))
        period = _play_period(play)
        half = _play_half(period, pmin)
        if (
            xg is not None
            and pmin is not None
            and side in {"home", "away"}
            and xg > 0
            and not own
        ):
            (home_xg_pts if side == "home" else away_xg_pts).append((pmin, xg))
            halves[half][f"{side}_xg"] = float(halves[half][f"{side}_xg"]) + xg

        kind = _event_kind(ptype, scoring=bool(play.get("scoringPlay")))
        if own:
            kind = "own_goal"
        disallowed = kind is None and _is_disallowed_goal(ptype, play)
        if disallowed:
            kind = "disallowed"
            # The "VAR Decision: No Goal" play echoes the overturned goal a minute later.
            if any(
                ev["kind"] == "disallowed" and ev["team"] == side and abs(int(ev["minute"]) - int(pmin or 0)) <= 2
                for ev in events
            ):
                continue

        if side in {"home", "away"}:
            if pmin is not None:
                if _is_possession_play(ptype):
                    poss_pts.append((pmin, side))
                    touches.append((_play_minute_exact(play, pmin), side, half))
                if _is_duel_play(ptype):
                    duel_pts.append((pmin, side))
            px = _coord(play, "fieldPositionX")
            py = _coord(play, "fieldPositionY")
            if px is not None and py is not None and (px or py):
                territory_pts.append((px, py, side, pmin))
                if pmin is not None:
                    pressure_pts.append((pmin, px, py, side, kind))
                    ax, ay = _absolute_xy(px, py, side)
                    if ax is not None and ay is not None:
                        t_exact = _play_minute_exact(play, pmin)
                        intensity_pts.append((t_exact, ax, ay))
                        end_to_end_pts.append((t_exact, ax, ay, side, half))

        if "foul" in ptype and side in {"home", "away"}:
            counts["foul"] += 1
            counts[f"{side}_foul"] += 1
            halves[half][f"{side}_foul"] = int(halves[half][f"{side}_foul"]) + 1

        clock = _clock_label(play)
        elapsed = _play_elapsed_seconds(play)
        if _is_substitution(ptype, play) and pmin is not None and side in {"home", "away"}:
            player_on, player_off = _sub_players(play)
            bulletin.append(
                {
                    "minute": pmin,
                    "elapsed": elapsed,
                    "clock": clock or f"{pmin}'",
                    "kind": "sub",
                    "team": side,
                    "player": player_on,
                    "player_on": player_on,
                    "player_off": player_off,
                    "penalty": False,
                    "text": str(play.get("shortText") or play.get("text") or "Substitution"),
                }
            )
        if _is_red_card(ptype, play) and pmin is not None and side in {"home", "away"}:
            player = _player_name_from_card(play)
            second_yellow = _is_second_yellow(ptype, play)
            card_text = str(play.get("shortText") or play.get("text") or "Red card")
            card = {
                "minute": pmin,
                "clock": clock or f"{pmin}'",
                "team": side,
                "player": player,
                "second_yellow": second_yellow,
                "text": card_text,
            }
            red_cards.append(card)
            bulletin.append(
                {
                    "minute": pmin,
                    "elapsed": elapsed,
                    "clock": card["clock"],
                    "kind": "red",
                    "team": side,
                    "player": player,
                    "player_on": None,
                    "player_off": None,
                    "penalty": False,
                    "second_yellow": second_yellow,
                    "text": card_text,
                }
            )

        if not kind or pmin is None:
            continue
        text = str(play.get("shortText") or play.get("text") or kind)
        if disallowed:
            # ESPN's shortText is cut mid-word ("… Deleted After Re"); the long text says what VAR did.
            text = str(play.get("text") or play.get("alternativeText") or text)
        is_goal = kind in {"goal", "own_goal"}
        player = _player_name_from_goal(play, own=own) if is_goal else (_player_name_from_disallowed(play) if disallowed else None)
        tag = classify_goal(plays, play_index) if is_goal else None
        save: dict[str, Any] = {}
        if kind == "shot_on":
            # shortText is just "Name Shot On Target"; the long text names the keeper and the corner.
            long_text = str(play.get("text") or play.get("alternativeText") or text)
            keeper, where = _save_detail(long_text)
            save = {"save": save_grade(xg), "keeper": keeper, "where": where}
        events.append(
            {
                "minute": pmin,
                "kind": kind,
                "type": ptype,
                "team": side,
                "text": text,
                "clock": clock,
                "xg": xg,
                "player": player,
                "period": period,
                **save,
                **({"category": tag["category"], "reason": tag["reason"]} if tag else {}),
            }
        )
        if (is_goal or disallowed) and side in {"home", "away"}:
            bulletin.append(
                {
                    "minute": pmin,
                    "elapsed": elapsed,
                    "clock": clock or f"{pmin}'",
                    "kind": kind,
                    "team": side,
                    "player": player,
                    "player_on": None,
                    "player_off": None,
                    "penalty": _is_penalty_goal(ptype, play) if is_goal else False,
                    "category": tag["category"] if tag else None,
                    "reason": tag["reason"] if tag else "",
                    "text": text,
                }
            )
        counts[kind] = counts.get(kind, 0) + 1
        if side in {"home", "away"}:
            counts[f"{side}_{kind}"] = counts.get(f"{side}_{kind}", 0) + 1
            if kind in _HALF_EVENT_KINDS:
                halves[half][f"{side}_{kind}"] = int(halves[half][f"{side}_{kind}"]) + 1

    events.sort(key=lambda e: (e["minute"], e["kind"]))
    bulletin.sort(key=_bulletin_sort_key)
    play_home = int(counts.get("home_goal") or 0) + int(counts.get("home_own_goal") or 0)
    play_away = int(counts.get("away_goal") or 0) + int(counts.get("away_own_goal") or 0)
    # Plays often land a goal before the scoreboard tick — never show a
    # chiclet score behind bars already drawn on the strip.
    resolved_home = max(int(home_score or 0), play_home)
    resolved_away = max(int(away_score or 0), play_away)
    home_series = _cumulative_xg_series(home_xg_pts)
    away_series = _cumulative_xg_series(away_xg_pts)
    payload = {
        "event_id": str(event_id),
        "league_slug": league_slug,
        "home": home,
        "away": away,
        "clock": clock,
        "minute": minute,
        "board_minute": board_minute,
        "play_minute": latest_play,
        "elapsed_seconds": elapsed_seconds,
        "frozen": frozen,
        "final": final,
        "max_minute": 90,
        "board_home_score": int(home_score or 0),
        "board_away_score": int(away_score or 0),
        "play_home_score": play_home,
        "play_away_score": play_away,
        "home_score": resolved_home,
        "away_score": resolved_away,
        "events": events,
        "bulletin": bulletin,
        "added_time": added_time_from_plays(plays),
        "counts": counts,
        "counts_by_half": {
            key: {
                **bucket,
                "home_xg": round(float(bucket["home_xg"]), 4),
                "away_xg": round(float(bucket["away_xg"]), 4),
            }
            for key, bucket in halves.items()
        },
        "territory": _build_territory(territory_pts, now_minute=minute),
        "pressure": _build_pressure(pressure_pts, now_minute=minute),
        "possession": _build_share_clock(
            poss_pts,
            now_minute=minute,
            min_actions=_POSSESSION_MIN_ACTIONS,
            tilt=_POSSESSION_TILT,
        ),
        "possession_spells": _build_possession_spells(touches, now_minute=minute, final=final),
        "touch_counts": _touch_counts(poss_pts),
        "intensity": _build_intensity(intensity_pts, now_minute=minute),
        "end_to_end": _build_end_to_end(end_to_end_pts, now_minute=minute),
        "duels": _build_share_clock(
            duel_pts,
            now_minute=minute,
            min_actions=_DUEL_MIN_ACTIONS,
            tilt=_DUEL_TILT,
        ),
        "box_entries": box_entries_from_plays(plays, home_id=home_id, away_id=away_id, home=home, away=away),
        "box_version": BOX_VERSION,
        "goal_tags": GOAL_TAG_VERSION,
        "posture": defence_from_plays(plays, home_id=home_id, away_id=away_id, home=home, away=away),
        "penalties": penalties_from_plays(
            plays, home_id=home_id, away_id=away_id, home=home, away=away
        ),
        "red_cards": red_cards,
        "xg": {
            "home": home_series,
            "away": away_series,
            "home_total": home_series[-1]["cumulative"] if home_series else 0.0,
            "away_total": away_series[-1]["cumulative"] if away_series else 0.0,
        },
        "fetched_at": time.time(),
    }
    if use_cache:
        _timeline_cache[cache_key] = (time.time(), payload)
    return payload


def clear_timeline_cache() -> None:
    _timeline_cache.clear()


# —— Lineups: formation, XI, subs and a match power number ——

SUMMARY_URL = "https://site.api.espn.com/apis/site/v2/sports/soccer/{league}/summary?event={event_id}"

_lineup_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_LINEUP_TTL_S = 60.0
_LINEUP_FINAL_TTL_S = 15 * 60.0

# Stats ESPN files per player in the match summary (name → payload key).
_LINEUP_STATS = {
    "totalGoals": "goals",
    "goalAssists": "assists",
    "totalShots": "shots",
    "shotsOnTarget": "sot",
    "saves": "saves",
    "goalsConceded": "goals_conceded",
    "foulsCommitted": "fouls",
    "foulsSuffered": "fouls_suffered",
    "yellowCards": "yellow",
    "redCards": "red",
    "offsides": "offsides",
}


def _lineup_stat_values(entry: dict[str, Any]) -> dict[str, int]:
    out = {v: 0 for v in _LINEUP_STATS.values()}
    for stat in entry.get("stats") or []:
        key = _LINEUP_STATS.get(str(stat.get("name") or ""))
        if key is None:
            continue
        try:
            out[key] = int(float(stat.get("value") or 0))
        except (TypeError, ValueError):
            continue
    return out


def player_power(stats: dict[str, int], *, is_keeper: bool) -> int:
    """
    FIFA-flavoured match power on a 40–99 scale, from ESPN's per-player match
    stats (no tracking data exists in the feed): 65 = quiet-but-fine game.
    """
    score = 65.0
    score += 12.0 * stats.get("goals", 0)
    score += 8.0 * stats.get("assists", 0)
    sot = stats.get("sot", 0)
    score += 4.0 * sot
    score += 1.5 * max(0, stats.get("shots", 0) - sot)
    score += 1.0 * stats.get("fouls_suffered", 0)
    score -= 1.5 * stats.get("fouls", 0)
    score -= 1.0 * stats.get("offsides", 0)
    score -= 4.0 * stats.get("yellow", 0)
    score -= 12.0 * stats.get("red", 0)
    if is_keeper:
        score += 3.0 * stats.get("saves", 0)
        score -= 3.0 * stats.get("goals_conceded", 0)
    return int(round(max(40.0, min(99.0, score))))


def _sub_minute(entry: dict[str, Any]) -> int | None:
    for play in entry.get("plays") or []:
        if play.get("substitution"):
            clock = play.get("clock") or {}
            label = str(clock.get("displayValue") or "") if isinstance(clock, dict) else str(clock)
            if label:
                return parse_clock_minute(label, default=0) or None
    return None


def _short_athlete(entry: dict[str, Any]) -> str:
    athlete = entry.get("athlete") or {}
    return str(athlete.get("shortName") or athlete.get("displayName") or "")


def _parse_side_roster(side: dict[str, Any]) -> dict[str, Any]:
    entries = side.get("roster") or []
    formation = str(side.get("formation") or "")
    # Starter places 1–11; substitutes inherit the place of whoever they replaced
    # (chains resolve because each hop lands on a starter or an earlier sub).
    place_by_jersey: dict[str, int] = {}
    for e in entries:
        try:
            place = int(e.get("formationPlace") or 0)
        except (TypeError, ValueError):
            place = 0
        if place > 0:
            place_by_jersey[str(e.get("jersey") or "")] = place

    def resolve_place(entry: dict[str, Any], hops: int = 0) -> int:
        try:
            place = int(entry.get("formationPlace") or 0)
        except (TypeError, ValueError):
            place = 0
        if place > 0 or hops > 4:
            return place
        replaced = entry.get("subbedInFor") or {}
        jersey = str(replaced.get("jersey") or "")
        if jersey in place_by_jersey:
            return place_by_jersey[jersey]
        for other in entries:
            if str(other.get("jersey") or "") == jersey:
                return resolve_place(other, hops + 1)
        return 0

    players: list[dict[str, Any]] = []
    bench: list[dict[str, str]] = []
    for e in entries:
        starter = bool(e.get("starter"))
        sub_in = bool(e.get("subbedIn"))
        sub_out = bool(e.get("subbedOut"))
        if not starter and not sub_in:
            bench.append(_compact_player(e))  # unused so far; still "available today"
            continue
        pos = e.get("position") or {}
        pos_abbr = str(pos.get("abbreviation") or "")
        is_keeper = pos_abbr.upper().startswith("G") or str(pos.get("name") or "").lower() == "goalkeeper"
        stats = _lineup_stat_values(e)
        minute = _sub_minute(e)
        place = resolve_place(e)
        if sub_in and place > 0:
            place_by_jersey.setdefault(str(e.get("jersey") or ""), place)
        players.append(
            {
                "id": str((e.get("athlete") or {}).get("id") or ""),
                "name": str((e.get("athlete") or {}).get("displayName") or ""),
                "short": _short_athlete(e),
                "jersey": str(e.get("jersey") or ""),
                "pos": pos_abbr,
                "place": place,
                "starter": starter,
                "on_pitch": not sub_out,
                "in_minute": minute if sub_in else 0,
                "out_minute": minute if sub_out else None,
                "sub_for": _short_athlete(e.get("subbedInFor") or {}) if sub_in else "",
                "sub_by": _short_athlete(e.get("subbedOutFor") or {}) if sub_out else "",
                "keeper": is_keeper,
                "stats": stats,
                "power": player_power(stats, is_keeper=is_keeper),
            }
        )
    return {
        "team": str((side.get("team") or {}).get("displayName") or ""),
        "formation": formation,
        "players": players,
        "bench": bench,
    }


def build_lineups(
    league_slug: str,
    event_id: str,
    *,
    fetcher: Callable[[str], dict[str, Any]] | None = None,
    use_cache: bool = True,
) -> dict[str, Any]:
    """
    Formation + XI per side from the ESPN match summary: who is on the pitch,
    where they line up, sub in/out minutes and replacements, per-player match
    stats and the derived power number. ``available`` is False before ESPN
    publishes lineups (roughly an hour before kickoff).
    """
    cache_key = f"lu:{league_slug}:{event_id}"
    if use_cache and cache_key in _lineup_cache:
        ts, payload = _lineup_cache[cache_key]
        ttl = _LINEUP_FINAL_TTL_S if payload.get("final") else _LINEUP_TTL_S
        if time.time() - ts < ttl:
            return payload

    fetch = fetcher or _fetch_json
    url = SUMMARY_URL.format(
        league=urllib.parse.quote(league_slug, safe="."),
        event_id=urllib.parse.quote(str(event_id), safe=""),
    )
    try:
        data = fetch(url)
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError):
        data = {}

    sides = {str(r.get("homeAway") or ""): r for r in data.get("rosters") or []}
    home = _parse_side_roster(sides.get("home") or {})
    away = _parse_side_roster(sides.get("away") or {})
    status = {}
    try:
        status = ((data.get("header") or {}).get("competitions") or [{}])[0].get("status") or {}
    except (AttributeError, IndexError, TypeError):
        status = {}
    final = str((status.get("type") or {}).get("state") or "") == "post"
    payload = {
        "event_id": str(event_id),
        "league_slug": league_slug,
        "available": bool(home["players"] or away["players"]),
        "final": final,
        "home": home,
        "away": away,
        "fetched_at": time.time(),
    }
    if use_cache and payload["available"]:
        _lineup_cache[cache_key] = (time.time(), payload)
    return payload


def clear_lineup_cache() -> None:
    _lineup_cache.clear()


def _compact_player(entry: dict[str, Any]) -> dict[str, str]:
    athlete = entry.get("athlete") or {}
    pos = entry.get("position") or {}
    return {
        "id": str(athlete.get("id") or ""),
        "short": _short_athlete(entry),
        "pos": str(pos.get("abbreviation") or ""),
    }


def compact_lineups(summary: dict[str, Any]) -> dict[str, Any] | None:
    """
    The archive's view of a match-day squad: per side, the XI that started and
    the bench (whether or not they came on), each as ``{id, short, pos}``. None
    when ESPN filed no starters, so the archive can tell "no lineup" from
    "not fetched yet".
    """
    sides = {str(r.get("homeAway") or ""): r for r in (summary or {}).get("rosters") or []}
    out: dict[str, Any] = {}
    for side in ("home", "away"):
        entries = (sides.get(side) or {}).get("roster") or []
        starters = [_compact_player(e) for e in entries if e.get("starter")]
        bench = [_compact_player(e) for e in entries if not e.get("starter")]
        out[side] = {"starters": starters, "bench": bench}
    if not out["home"]["starters"] and not out["away"]["starters"]:
        return None
    return out


def fetch_lineup_block(
    league_slug: str,
    event_id: str,
    *,
    fetcher: Callable[[str], dict[str, Any]] | None = None,
) -> dict[str, Any] | None:
    """``compact_lineups`` of the match summary; None on a network error or when nothing is filed."""
    fetch = fetcher or _fetch_json
    url = SUMMARY_URL.format(
        league=urllib.parse.quote(league_slug, safe="."),
        event_id=urllib.parse.quote(str(event_id), safe=""),
    )
    try:
        data = fetch(url)
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError):
        return None
    return compact_lineups(data if isinstance(data, dict) else {})


# —— Per-player event stream: live analysis + highlight cut lists ——

_PLAYER_EVENTS_TTL_S = 30.0
_PLAYER_EVENTS_FINAL_TTL_S = 15 * 60.0
_player_events_cache: dict[str, tuple[float, dict[str, Any]]] = {}

# A highlight clip runs from a few seconds before the logged play to a few after.
HIGHLIGHT_BEFORE_S = 6
HIGHLIGHT_AFTER_S = 7

_PLAYER_OFF_BALL = {"yellow", "red", "foul"}


def _player_event_tag(ptype: str, play: dict[str, Any]) -> str | None:
    """One word for what the player did on this play; None = not player-worthy."""
    if _is_red_card(ptype, play):
        return "red"
    if "card" in ptype and "yellow" in ptype:
        return "yellow"
    if _is_own_goal(ptype, play):
        return "own_goal"
    kind = _event_kind(ptype, scoring=bool(play.get("scoringPlay")))
    if kind == "own_goal":
        return "own_goal"
    if kind in {"goal", "shot_on", "blocked", "shot", "corner"}:
        return kind
    if ptype.startswith(("pass", "cross", "through")):
        return "pass"
    if ptype.startswith("free-kick"):
        return "free_kick"
    if ptype.startswith(("save", "claim", "punch", "smother")):
        return "save"
    if _is_duel_play(ptype):
        return "duel"
    if "foul" in ptype:
        return "foul"
    if ptype in POSSESSION_TYPES or ptype in BALL_TYPES:
        return "touch"
    return None


_PLAYER_SHOT_TAGS = {"goal", "shot_on", "blocked", "shot"}


def _player_counts(events: list[dict[str, Any]]) -> dict[str, int]:
    tags = [e["tag"] for e in events]
    return {
        "touches": sum(1 for t in tags if t not in _PLAYER_OFF_BALL),
        "passes": tags.count("pass"),
        "shots": sum(1 for t in tags if t in _PLAYER_SHOT_TAGS),
        "sot": sum(1 for t in tags if t in {"goal", "shot_on"}),
        "goals": tags.count("goal"),
        "duels": tags.count("duel"),
        "set_pieces": sum(1 for t in tags if t in {"corner", "free_kick"}),
        "saves": tags.count("save"),
        "fouls": tags.count("foul"),
        "cards": sum(1 for t in tags if t in {"yellow", "red"}),
    }


def build_player_events(
    league_slug: str,
    event_id: str,
    *,
    home: str = "",
    away: str = "",
    home_id: str = "",
    away_id: str = "",
    clock: str = "",
    fetcher: Callable[[str], dict[str, Any]] | None = None,
    use_cache: bool = True,
) -> dict[str, Any]:
    """
    Every logged play, grouped by the player who made it.

    This is what the highlight cut list is built from: each event carries the
    match-clock second (``seconds``), the half, a one-word ``tag`` (pass, shot,
    goal, duel, …) and team-relative pitch coordinates (his side attacks x→100).
    ESPN logs on-ball involvements per play, so "touches" means logged plays,
    not broadcast-grade touch data.
    """
    cache_key = f"pe:{league_slug}:{event_id}"
    if use_cache and cache_key in _player_events_cache:
        ts, payload = _player_events_cache[cache_key]
        ttl = _PLAYER_EVENTS_FINAL_TTL_S if payload.get("final") else _PLAYER_EVENTS_TTL_S
        if time.time() - ts < ttl:
            return payload

    plays = fetch_all_plays(league_slug, event_id, fetcher=fetcher)
    by_player: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for play in plays:
        ptype = _normalize_play_type(_play_type(play))
        tag = _player_event_tag(ptype, play)
        if tag is None:
            continue
        player = _player_from_athletes(play)
        if not player:
            continue
        pmin = _play_minute(play)
        if pmin is None:
            continue
        tid = _team_id_from_play(play)
        side = _side_for_team(
            tid, home_id=home_id, away_id=away_id, home=home, away=away, play=play
        )
        if side not in {"home", "away"}:
            continue
        seconds = _play_elapsed_seconds(play)
        by_player.setdefault((side, player), []).append(
            {
                "minute": pmin,
                "seconds": seconds,
                "clock": _clock_label(play) or f"{pmin}'",
                "half": _play_half(_play_period(play), pmin),
                "tag": tag,
                "type": ptype,
                "x": _coord(play, "fieldPositionX"),
                "y": _coord(play, "fieldPositionY"),
            }
        )

    players: dict[str, list[dict[str, Any]]] = {"home": [], "away": []}
    for (side, player), events in by_player.items():
        events.sort(key=lambda e: (e["seconds"] if e["seconds"] is not None else e["minute"] * 60))
        players[side].append(
            {
                "name": player,
                "team": home if side == "home" else away,
                "side": side,
                "events": events,
                "counts": _player_counts(events),
            }
        )
    for side in players:
        players[side].sort(key=lambda p: -p["counts"]["touches"])

    final = _is_final_clock(clock)
    payload = {
        "event_id": str(event_id),
        "league_slug": league_slug,
        "home": home,
        "away": away,
        "final": final,
        "clip": {"before_s": HIGHLIGHT_BEFORE_S, "after_s": HIGHLIGHT_AFTER_S},
        "players": players,
        "fetched_at": time.time(),
    }
    if use_cache and (players["home"] or players["away"]):
        _player_events_cache[cache_key] = (time.time(), payload)
    return payload


def clear_player_events_cache() -> None:
    _player_events_cache.clear()
