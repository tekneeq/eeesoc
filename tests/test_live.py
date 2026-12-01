"""Tests for the Live scoreboard parser / board assembly."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

from eeesoc.live import (
    LEAGUES,
    LiveMatch,
    build_pitch_track,
    clear_live_cache,
    clear_track_cache,
    fetch_live_board,
    match_is_live,
    parse_scoreboard,
    promote_started_match,
    settle_finished_match,
)


SAMPLE_SB = {
    "content": {
        "sbData": {
            "leagues": [{"name": "Spanish LALIGA", "slug": "esp.1"}],
            "events": [
                {
                    "id": "1",
                    "date": "2026-08-26T19:00Z",
                    "competitions": [
                        {
                            "status": {
                                "displayClock": "72'",
                                "clock": 4335.0,
                                "type": {
                                    "state": "in",
                                    "detail": "72'",
                                    "shortDetail": "72'",
                                },
                            },
                            "competitors": [
                                {
                                    "homeAway": "home",
                                    "score": "3",
                                    "team": {"id": "86", "displayName": "Real Madrid"},
                                },
                                {
                                    "homeAway": "away",
                                    "score": "1",
                                    "team": {"id": "89", "displayName": "Real Sociedad"},
                                },
                            ],
                        }
                    ],
                },
                {
                    "id": "2",
                    "date": "2026-08-26T21:00Z",
                    "competitions": [
                        {
                            "status": {
                                "displayClock": "0'",
                                "type": {
                                    "state": "pre",
                                    "detail": "Scheduled",
                                    "shortDetail": "Scheduled",
                                },
                            },
                            "competitors": [
                                {
                                    "homeAway": "home",
                                    "score": "0",
                                    "team": {"displayName": "A"},
                                },
                                {
                                    "homeAway": "away",
                                    "score": "0",
                                    "team": {"displayName": "B"},
                                },
                            ],
                        }
                    ],
                },
            ],
        }
    }
}


def test_parse_scoreboard_extracts_live_and_pre():
    matches = parse_scoreboard(SAMPLE_SB, "esp.1", "La Liga")
    assert len(matches) == 2
    live = matches[0]
    assert live.state == "in"
    assert live.home == "Real Madrid"
    assert live.away == "Real Sociedad"
    assert live.home_score == 3
    assert live.away_score == 1
    assert live.clock == "72'"
    assert live.league_chiclet == "La Liga"
    assert live.home_id == "86"
    assert live.away_id == "89"
    assert live.clock_seconds == 4335
    assert matches[1].clock_seconds is None


def test_leagues_include_english_carabao_and_fa_cup():
    assert ("eng.league_cup", "Carabao") in LEAGUES
    assert ("eng.fa", "FA Cup") in LEAGUES
    # After Championship so English domestic cups sit with EPL / Championship.
    slugs = [slug for slug, _ in LEAGUES]
    assert slugs.index("eng.2") < slugs.index("eng.league_cup") < slugs.index("eng.fa")


def test_leagues_include_uefa_nations_league():
    assert ("uefa.nations", "Nations") in LEAGUES
    slugs = [slug for slug, _ in LEAGUES]
    assert slugs.index("uefa.europa") < slugs.index("uefa.nations") < slugs.index("eng.2")


def test_leagues_include_womens_champions_league():
    assert ("uefa.wchampions", "UWCL") in LEAGUES
    slugs = [slug for slug, _ in LEAGUES]
    assert slugs.index("uefa.europa") < slugs.index("uefa.wchampions") < slugs.index("uefa.nations")


def test_leagues_include_womens_world_cup_qualifying():
    from eeesoc.digest import DIGEST_LEAGUES

    assert ("fifa.wworldq.uefa", "WWCQ") in LEAGUES
    assert ("fifa.wwcq.ply", "WWC PO") in LEAGUES
    slugs = [slug for slug, _ in LEAGUES]
    assert slugs.index("uefa.wchampions") < slugs.index("fifa.wworldq.uefa") < slugs.index("fifa.wwcq.ply") < slugs.index("afc.champions")
    digest = {slug for slug, _ in DIGEST_LEAGUES}
    assert "fifa.wworldq.uefa" not in digest
    assert "fifa.wwcq.ply" not in digest


def _wwcq_scoreboard(start: str) -> dict:
    return {
        "leagues": [{"name": "FIFA Women's World Cup Qualifying - UEFA", "slug": "fifa.wworldq.uefa"}],
        "events": [
            {
                "id": "401916370",
                "date": start,
                "competitions": [
                    {
                        "status": {
                            "displayClock": "68'",
                            "type": {
                                "state": "in",
                                "detail": "2nd Half",
                                "shortDetail": "68'",
                            },
                        },
                        "competitors": [
                            {
                                "homeAway": "home",
                                "score": "1",
                                "team": {"id": "20921", "displayName": "Slovenia"},
                            },
                            {
                                "homeAway": "away",
                                "score": "3",
                                "team": {"id": "7151", "displayName": "Netherlands"},
                            },
                        ],
                    }
                ],
            }
        ],
    }


def test_parse_womens_world_cup_qualifying_scoreboard():
    start = (datetime.now(timezone.utc) - timedelta(minutes=68)).strftime("%Y-%m-%dT%H:%M:%SZ")
    matches = parse_scoreboard(_wwcq_scoreboard(start), "fifa.wworldq.uefa", "WWCQ")
    assert len(matches) == 1
    match = matches[0]
    assert match.league_slug == "fifa.wworldq.uefa"
    assert match.league_chiclet == "WWCQ"
    assert match.league_name == "FIFA Women's World Cup Qualifying - UEFA"
    assert match.home == "Slovenia"
    assert match.home_id == "20921"
    assert match.away == "Netherlands"
    assert match.away_id == "7151"
    assert match.home_score == 1
    assert match.away_score == 3
    assert match.state == "in"
    assert match.clock == "68'"


def test_fetch_live_board_includes_womens_world_cup_qualifying():
    clear_live_cache()
    start = (datetime.now(timezone.utc) - timedelta(minutes=68)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def fake_fetch(url: str):
        if "fifa.wworldq.uefa" in url:
            return _wwcq_scoreboard(start)
        return {"events": []}

    board = fetch_live_board(
        live_only=False,
        leagues=[("fifa.wworldq.uefa", "WWCQ")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["chiclets"][0]["slug"] == "fifa.wworldq.uefa"
    assert board["chiclets"][0]["label"] == "WWCQ"
    assert board["chiclets"][0]["live_count"] == 1
    assert board["leagues"][0]["chiclet"] == "WWCQ"
    assert board["leagues"][0]["name"] == "FIFA Women's World Cup Qualifying - UEFA"
    assert board["leagues"][0]["matches"][0]["home"] == "Slovenia"
    assert board["leagues"][0]["matches"][0]["away"] == "Netherlands"


def _wwc_playoff_scoreboard(start: str) -> dict:
    return {
        "leagues": [{"name": "FIFA Women's World Cup Qualifying - Playoff Tournament", "slug": "fifa.wwcq.ply"}],
        "events": [
            {
                "id": "401932298",
                "date": start,
                "competitions": [
                    {
                        "status": {
                            "displayClock": "HT",
                            "type": {
                                "state": "in",
                                "detail": "Halftime",
                                "shortDetail": "HT",
                            },
                        },
                        "competitors": [
                            {
                                "homeAway": "home",
                                "score": "0",
                                "team": {"id": "20908", "displayName": "Uzbekistan"},
                            },
                            {
                                "homeAway": "away",
                                "score": "3",
                                "team": {"id": "2757", "displayName": "Ghana"},
                            },
                        ],
                    }
                ],
            }
        ],
    }


def test_parse_womens_world_cup_playoff_scoreboard():
    start = (datetime.now(timezone.utc) - timedelta(minutes=50)).strftime("%Y-%m-%dT%H:%M:%SZ")
    matches = parse_scoreboard(_wwc_playoff_scoreboard(start), "fifa.wwcq.ply", "WWC PO")
    assert len(matches) == 1
    match = matches[0]
    assert match.league_slug == "fifa.wwcq.ply"
    assert match.league_chiclet == "WWC PO"
    assert match.league_name == "FIFA Women's World Cup Qualifying - Playoff Tournament"
    assert match.home == "Uzbekistan"
    assert match.away == "Ghana"
    assert match.away_score == 3
    assert match.state == "in"


def test_leagues_include_conference_league():
    assert ("uefa.europa.conf", "UECL") in LEAGUES
    slugs = [slug for slug, _ in LEAGUES]
    assert slugs.index("uefa.europa") < slugs.index("uefa.europa.conf") < slugs.index("uefa.wchampions")


def _conference_scoreboard(start: str) -> dict:
    return {
        "leagues": [{"name": "UEFA Conference League", "slug": "uefa.europa.conf"}],
        "events": [
            {
                "id": "401915816",
                "date": start,
                "competitions": [
                    {
                        "status": {
                            "displayClock": "47'",
                            "type": {
                                "state": "in",
                                "detail": "2nd Half",
                                "shortDetail": "47'",
                            },
                        },
                        "competitors": [
                            {
                                "homeAway": "home",
                                "score": "1",
                                "team": {"id": "2528", "displayName": "Kairat Almaty"},
                            },
                            {
                                "homeAway": "away",
                                "score": "0",
                                "team": {"id": "20301", "displayName": "Mjällby AIF"},
                            },
                        ],
                    }
                ],
            }
        ],
    }


def test_parse_conference_league_scoreboard():
    start = (datetime.now(timezone.utc) - timedelta(minutes=47)).strftime("%Y-%m-%dT%H:%M:%SZ")
    matches = parse_scoreboard(_conference_scoreboard(start), "uefa.europa.conf", "UECL")
    assert len(matches) == 1
    match = matches[0]
    assert match.league_slug == "uefa.europa.conf"
    assert match.league_chiclet == "UECL"
    assert match.league_name == "UEFA Conference League"
    assert match.home == "Kairat Almaty"
    assert match.home_id == "2528"
    assert match.away == "Mjällby AIF"
    assert match.away_id == "20301"
    assert match.home_score == 1
    assert match.state == "in"
    assert match.clock == "47'"


def test_fetch_live_board_includes_conference_league():
    clear_live_cache()
    start = (datetime.now(timezone.utc) - timedelta(minutes=47)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def fake_fetch(url: str):
        if "/uefa.europa.conf/" in url or "league=uefa.europa.conf" in url:
            return _conference_scoreboard(start)
        return {"events": []}

    board = fetch_live_board(
        live_only=False,
        leagues=[("uefa.europa.conf", "UECL")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["chiclets"][0]["slug"] == "uefa.europa.conf"
    assert board["chiclets"][0]["label"] == "UECL"
    assert board["chiclets"][0]["live_count"] == 1
    assert board["leagues"][0]["chiclet"] == "UECL"
    assert board["leagues"][0]["name"] == "UEFA Conference League"
    assert board["leagues"][0]["matches"][0]["home"] == "Kairat Almaty"
    assert board["leagues"][0]["matches"][0]["away"] == "Mjällby AIF"


def test_leagues_include_afc_champions_league():
    assert ("afc.champions", "ACL") in LEAGUES
    slugs = [slug for slug, _ in LEAGUES]
    assert slugs.index("uefa.wchampions") < slugs.index("afc.champions") < slugs.index("uefa.nations")


def test_leagues_omit_afc_champions_league_two():
    assert "afc.cup" not in {slug for slug, _ in LEAGUES}


def _acl2_scoreboard(start: str) -> dict:
    return {
        "leagues": [{"name": "AFC Champions League Two", "slug": "afc.cup"}],
        "events": [
            {
                "id": "401912753",
                "date": start,
                "competitions": [
                    {
                        "status": {
                            "displayClock": "13'",
                            "type": {
                                "state": "in",
                                "detail": "1st Half",
                                "shortDetail": "13'",
                            },
                        },
                        "competitors": [
                            {
                                "homeAway": "home",
                                "score": "1",
                                "team": {"id": "8293", "displayName": "Persib Bandung"},
                            },
                            {
                                "homeAway": "away",
                                "score": "0",
                                "team": {"id": "6972", "displayName": "FC Seoul"},
                            },
                        ],
                    }
                ],
            }
        ],
    }


def test_parse_afc_champions_league_two_scoreboard():
    start = (datetime.now(timezone.utc) - timedelta(minutes=13)).strftime("%Y-%m-%dT%H:%M:%SZ")
    matches = parse_scoreboard(_acl2_scoreboard(start), "afc.cup", "ACL2")
    assert len(matches) == 1
    match = matches[0]
    assert match.league_slug == "afc.cup"
    assert match.league_chiclet == "ACL2"
    assert match.league_name == "AFC Champions League Two"
    assert match.home == "Persib Bandung"
    assert match.home_id == "8293"
    assert match.away == "FC Seoul"
    assert match.away_id == "6972"
    assert match.home_score == 1
    assert match.state == "in"
    assert match.clock == "13'"


def test_fetch_live_board_includes_afc_champions_league_two():
    clear_live_cache()
    start = (datetime.now(timezone.utc) - timedelta(minutes=13)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def fake_fetch(url: str):
        if "/afc.cup/" in url or "league=afc.cup" in url:
            return _acl2_scoreboard(start)
        return {"events": []}

    board = fetch_live_board(
        live_only=False,
        leagues=[("afc.cup", "ACL2")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["chiclets"][0]["slug"] == "afc.cup"
    assert board["chiclets"][0]["label"] == "ACL2"
    assert board["chiclets"][0]["live_count"] == 1
    assert board["leagues"][0]["chiclet"] == "ACL2"
    assert board["leagues"][0]["name"] == "AFC Champions League Two"
    assert board["leagues"][0]["matches"][0]["home"] == "Persib Bandung"
    assert board["leagues"][0]["matches"][0]["away"] == "FC Seoul"


def _acl_scoreboard(start: str) -> dict:
    return {
        "leagues": [{"name": "AFC Champions League Elite", "slug": "afc.champions"}],
        "events": [
            {
                "id": "401912584",
                "date": start,
                "competitions": [
                    {
                        "status": {
                            "type": {
                                "state": "pre",
                                "detail": "Scheduled",
                                "shortDetail": "Scheduled",
                            }
                        },
                        "competitors": [
                            {
                                "homeAway": "home",
                                "score": "0",
                                "team": {"id": "817", "displayName": "Al Nassr"},
                            },
                            {
                                "homeAway": "away",
                                "score": "0",
                                "team": {"id": "7135", "displayName": "Al Sadd"},
                            },
                        ],
                    }
                ],
            }
        ],
    }


def test_parse_afc_champions_league_scoreboard():
    start = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    matches = parse_scoreboard(_acl_scoreboard(start), "afc.champions", "ACL")
    assert len(matches) == 1
    match = matches[0]
    assert match.league_slug == "afc.champions"
    assert match.league_chiclet == "ACL"
    assert match.league_name == "AFC Champions League Elite"
    assert match.home == "Al Nassr"
    assert match.home_id == "817"
    assert match.away == "Al Sadd"
    assert match.away_id == "7135"
    assert match.state == "pre"
    assert match.start == start


def test_fetch_live_board_includes_afc_champions_league():
    clear_live_cache()
    start = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def fake_fetch(url: str):
        if "afc.champions" in url:
            return _acl_scoreboard(start)
        return {"events": []}

    board = fetch_live_board(
        live_only=False,
        leagues=[("afc.champions", "ACL")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["chiclets"][0]["slug"] == "afc.champions"
    assert board["chiclets"][0]["label"] == "ACL"
    assert board["chiclets"][0]["pre_count"] == 1
    assert board["leagues"][0]["chiclet"] == "ACL"
    assert board["leagues"][0]["name"] == "AFC Champions League Elite"
    assert board["leagues"][0]["matches"][0]["home"] == "Al Nassr"
    assert board["leagues"][0]["matches"][0]["away"] == "Al Sadd"


UWCL_SB = {
    "leagues": [{"name": "UEFA Women's Champions League", "slug": "uefa.wchampions"}],
    "events": [
        {
            "id": "401916978",
            "date": "2026-11-19T17:45Z",
            "competitions": [
                {
                    "status": {
                        "displayClock": "HT",
                        "type": {
                            "state": "in",
                            "detail": "HT",
                            "shortDetail": "HT",
                        },
                    },
                    "competitors": [
                        {
                            "homeAway": "home",
                            "score": "0",
                            "team": {"id": "17450", "displayName": "Austria Vienna"},
                        },
                        {
                            "homeAway": "away",
                            "score": "2",
                            "team": {"id": "17448", "displayName": "Bayern Munich"},
                        },
                    ],
                }
            ],
        }
    ],
}


def test_parse_womens_champions_league_scoreboard():
    matches = parse_scoreboard(UWCL_SB, "uefa.wchampions", "UWCL")
    assert len(matches) == 1
    match = matches[0]
    assert match.league_slug == "uefa.wchampions"
    assert match.league_chiclet == "UWCL"
    assert match.league_name == "UEFA Women's Champions League"
    assert match.home == "Austria Vienna"
    assert match.away == "Bayern Munich"
    assert match.away_score == 2
    assert match.state == "in"


def test_fetch_live_board_includes_womens_champions_league():
    clear_live_cache()

    def fake_fetch(url: str):
        if "uefa.wchampions" in url:
            return UWCL_SB
        return {"events": []}

    board = fetch_live_board(
        live_only=False,
        leagues=[("uefa.wchampions", "UWCL")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["chiclets"][0]["slug"] == "uefa.wchampions"
    assert board["chiclets"][0]["label"] == "UWCL"
    assert board["chiclets"][0]["live_count"] == 1
    assert board["leagues"][0]["chiclet"] == "UWCL"
    assert board["leagues"][0]["matches"][0]["home"] == "Austria Vienna"
    assert board["leagues"][0]["matches"][0]["away"] == "Bayern Munich"


def test_leagues_include_concacaf_nations_league():
    assert ("concacaf.nations.league", "CNL") in LEAGUES
    slugs = [slug for slug, _ in LEAGUES]
    assert slugs.index("mex.1") < slugs.index("concacaf.nations.league")


def test_leagues_include_international_friendlies():
    assert ("fifa.friendly", "Friendly") in LEAGUES
    slugs = [slug for slug, _ in LEAGUES]
    assert slugs.index("concacaf.nations.league") < slugs.index("fifa.friendly")


INTL_FRIENDLY_SB = {
    "leagues": [{"name": "International Friendly", "slug": "fifa.friendly"}],
    "events": [
        {
            "id": "401930895",
            "date": "2026-11-17T23:00Z",
            "competitions": [
                {
                    "status": {
                        "type": {
                            "state": "pre",
                            "detail": "Scheduled",
                            "shortDetail": "Scheduled",
                        }
                    },
                    "competitors": [
                        {
                            "homeAway": "home",
                            "score": "0",
                            "team": {"id": "202", "displayName": "Argentina"},
                        },
                        {
                            "homeAway": "away",
                            "score": "0",
                            "team": {"id": "214", "displayName": "Costa Rica"},
                        },
                    ],
                }
            ],
        }
    ],
}


def test_parse_international_friendly_scoreboard():
    matches = parse_scoreboard(INTL_FRIENDLY_SB, "fifa.friendly", "Friendly")
    assert len(matches) == 1
    match = matches[0]
    assert match.league_slug == "fifa.friendly"
    assert match.league_chiclet == "Friendly"
    assert match.league_name == "International Friendly"
    assert match.home == "Argentina"
    assert match.away == "Costa Rica"
    assert match.state == "pre"


def test_fetch_live_board_includes_international_friendlies():
    clear_live_cache()

    def fake_fetch(url: str):
        if "fifa.friendly" in url:
            return INTL_FRIENDLY_SB
        return {"events": []}

    board = fetch_live_board(
        live_only=False,
        leagues=[("fifa.friendly", "Friendly")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["chiclets"][0]["slug"] == "fifa.friendly"
    assert board["chiclets"][0]["label"] == "Friendly"
    assert board["chiclets"][0]["pre_count"] == 1
    assert board["leagues"][0]["chiclet"] == "Friendly"
    assert board["leagues"][0]["matches"][0]["home"] == "Argentina"
    assert board["leagues"][0]["matches"][0]["away"] == "Costa Rica"


def test_leagues_omit_liga_argentina():
    assert "arg.1" not in {slug for slug, _ in LEAGUES}


def test_leagues_include_uruguay_primera():
    assert ("uru.1", "Liga URU") in LEAGUES
    slugs = [slug for slug, _ in LEAGUES]
    assert slugs.index("bra.1") < slugs.index("uru.1")


def test_leagues_include_colombian_primera():
    assert ("col.1", "Liga COL") in LEAGUES
    slugs = [slug for slug, _ in LEAGUES]
    assert slugs.index("uru.1") < slugs.index("col.1")


def test_leagues_omit_saudi_pro_league():
    assert "ksa.1" not in {slug for slug, _ in LEAGUES}


def test_leagues_omit_japanese_j1():
    assert "jpn.1" not in {slug for slug, _ in LEAGUES}


def _j1_scoreboard(start: str) -> dict:
    return {
        "leagues": [{"name": "Japanese J.League", "abbreviation": "Japanese J1 League", "slug": "jpn.1"}],
        "events": [
            {
                "id": "401877547",
                "date": start,
                "competitions": [
                    {
                        "status": {
                            "displayClock": "32'",
                            "type": {
                                "state": "in",
                                "detail": "1st Half",
                                "shortDetail": "32'",
                            },
                        },
                        "competitors": [
                            {
                                "homeAway": "home",
                                "score": "2",
                                "team": {"id": "3385", "displayName": "Urawa Red Diamonds"},
                            },
                            {
                                "homeAway": "away",
                                "score": "0",
                                "team": {"id": "7109", "displayName": "Cerezo Osaka"},
                            },
                        ],
                    }
                ],
            }
        ],
    }


def test_parse_japanese_j1_scoreboard():
    start = (datetime.now(timezone.utc) - timedelta(minutes=32)).strftime("%Y-%m-%dT%H:%M:%SZ")
    matches = parse_scoreboard(_j1_scoreboard(start), "jpn.1", "J1")
    assert len(matches) == 1
    match = matches[0]
    assert match.league_slug == "jpn.1"
    assert match.league_chiclet == "J1"
    assert match.league_name == "Japanese J.League"
    assert match.home == "Urawa Red Diamonds"
    assert match.home_id == "3385"
    assert match.away == "Cerezo Osaka"
    assert match.away_id == "7109"
    assert match.home_score == 2
    assert match.state == "in"
    assert match.clock == "32'"


def test_fetch_live_board_includes_japanese_j1():
    clear_live_cache()
    start = (datetime.now(timezone.utc) - timedelta(minutes=32)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def fake_fetch(url: str):
        if "/jpn.1/" in url or "league=jpn.1" in url:
            return _j1_scoreboard(start)
        return {"events": []}

    board = fetch_live_board(
        live_only=False,
        leagues=[("jpn.1", "J1")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["chiclets"][0]["slug"] == "jpn.1"
    assert board["chiclets"][0]["label"] == "J1"
    assert board["chiclets"][0]["live_count"] == 1
    assert board["leagues"][0]["chiclet"] == "J1"
    assert board["leagues"][0]["name"] == "Japanese J.League"
    assert board["leagues"][0]["matches"][0]["home"] == "Urawa Red Diamonds"
    assert board["leagues"][0]["matches"][0]["away"] == "Cerezo Osaka"


def _colombian_scoreboard(start: str) -> dict:
    return {
        "leagues": [{"name": "Colombian Primera A", "slug": "col.1"}],
        "events": [
            {
                "id": "401934706",
                "date": start,
                "competitions": [
                    {
                        "status": {
                            "displayClock": "27'",
                            "type": {
                                "state": "in",
                                "detail": "1st Half",
                                "shortDetail": "27'",
                            },
                        },
                        "competitors": [
                            {
                                "homeAway": "home",
                                "score": "0",
                                "team": {"id": "8109", "displayName": "América de Cali"},
                            },
                            {
                                "homeAway": "away",
                                "score": "0",
                                "team": {"id": "2672", "displayName": "Deportivo Cali"},
                            },
                        ],
                    }
                ],
            }
        ],
    }


def test_parse_colombian_primera_scoreboard():
    start = (datetime.now(timezone.utc) - timedelta(minutes=27)).strftime("%Y-%m-%dT%H:%M:%SZ")
    matches = parse_scoreboard(_colombian_scoreboard(start), "col.1", "Liga COL")
    assert len(matches) == 1
    match = matches[0]
    assert match.league_slug == "col.1"
    assert match.league_chiclet == "Liga COL"
    assert match.league_name == "Colombian Primera A"
    assert match.home == "América de Cali"
    assert match.home_id == "8109"
    assert match.away == "Deportivo Cali"
    assert match.away_id == "2672"
    assert match.state == "in"
    assert match.clock == "27'"


def test_fetch_live_board_includes_colombian_primera():
    clear_live_cache()
    start = (datetime.now(timezone.utc) - timedelta(minutes=27)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def fake_fetch(url: str):
        if "/col.1/" in url or "league=col.1" in url:
            return _colombian_scoreboard(start)
        return {"events": []}

    board = fetch_live_board(
        live_only=False,
        leagues=[("col.1", "Liga COL")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["chiclets"][0]["slug"] == "col.1"
    assert board["chiclets"][0]["label"] == "Liga COL"
    assert board["chiclets"][0]["live_count"] == 1
    assert board["leagues"][0]["chiclet"] == "Liga COL"
    assert board["leagues"][0]["name"] == "Colombian Primera A"
    assert board["leagues"][0]["matches"][0]["home"] == "América de Cali"
    assert board["leagues"][0]["matches"][0]["away"] == "Deportivo Cali"


def _saudi_scoreboard(start: str) -> dict:
    return {
        "leagues": [{"name": "Saudi Pro League", "slug": "ksa.1"}],
        "events": [
            {
                "id": "401900874",
                "date": start,
                "competitions": [
                    {
                        "status": {
                            "displayClock": "12'",
                            "type": {
                                "state": "in",
                                "detail": "1st Half",
                                "shortDetail": "12'",
                            },
                        },
                        "competitors": [
                            {
                                "homeAway": "home",
                                "score": "0",
                                "team": {"id": "13033", "displayName": "Al Fateh"},
                            },
                            {
                                "homeAway": "away",
                                "score": "0",
                                "team": {"id": "21965", "displayName": "Al Riyadh"},
                            },
                        ],
                    }
                ],
            }
        ],
    }


def test_parse_saudi_pro_league_scoreboard():
    start = (datetime.now(timezone.utc) - timedelta(minutes=12)).strftime("%Y-%m-%dT%H:%M:%SZ")
    matches = parse_scoreboard(_saudi_scoreboard(start), "ksa.1", "Saudi")
    assert len(matches) == 1
    match = matches[0]
    assert match.league_slug == "ksa.1"
    assert match.league_chiclet == "Saudi"
    assert match.league_name == "Saudi Pro League"
    assert match.home == "Al Fateh"
    assert match.home_id == "13033"
    assert match.away == "Al Riyadh"
    assert match.away_id == "21965"
    assert match.state == "in"
    assert match.clock == "12'"


def test_fetch_live_board_includes_saudi_pro_league():
    clear_live_cache()
    start = (datetime.now(timezone.utc) - timedelta(minutes=12)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def fake_fetch(url: str):
        if "/ksa.1/" in url or "league=ksa.1" in url:
            return _saudi_scoreboard(start)
        return {"events": []}

    board = fetch_live_board(
        live_only=False,
        leagues=[("ksa.1", "Saudi")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["chiclets"][0]["slug"] == "ksa.1"
    assert board["chiclets"][0]["label"] == "Saudi"
    assert board["chiclets"][0]["live_count"] == 1
    assert board["leagues"][0]["chiclet"] == "Saudi"
    assert board["leagues"][0]["name"] == "Saudi Pro League"
    assert board["leagues"][0]["matches"][0]["home"] == "Al Fateh"
    assert board["leagues"][0]["matches"][0]["away"] == "Al Riyadh"


def test_leagues_include_dfb_pokal():
    from eeesoc.digest import DIGEST_LEAGUES

    assert ("ger.dfb_pokal", "Pokal") in LEAGUES
    slugs = [slug for slug, _ in LEAGUES]
    assert slugs.index("ger.1") < slugs.index("ger.dfb_pokal") < slugs.index("fra.1")
    assert "ger.dfb_pokal" not in {slug for slug, _ in DIGEST_LEAGUES}


def _pokal_scoreboard(start: str) -> dict:
    return {
        "leagues": [{"name": "German Cup", "slug": "ger.dfb_pokal"}],
        "events": [
            {
                "id": "401932919",
                "date": start,
                "competitions": [
                    {
                        "status": {
                            "displayClock": "3'",
                            "type": {
                                "state": "in",
                                "detail": "1st Half",
                                "shortDetail": "3'",
                            },
                        },
                        "competitors": [
                            {
                                "homeAway": "home",
                                "score": "0",
                                "team": {"id": "7884", "displayName": "Holstein Kiel"},
                            },
                            {
                                "homeAway": "away",
                                "score": "0",
                                "team": {"id": "122", "displayName": "FC Cologne"},
                            },
                        ],
                    }
                ],
            }
        ],
    }


def test_parse_dfb_pokal_scoreboard():
    start = (datetime.now(timezone.utc) - timedelta(minutes=3)).strftime("%Y-%m-%dT%H:%M:%SZ")
    matches = parse_scoreboard(_pokal_scoreboard(start), "ger.dfb_pokal", "Pokal")
    assert len(matches) == 1
    match = matches[0]
    assert match.league_slug == "ger.dfb_pokal"
    assert match.league_chiclet == "Pokal"
    assert match.league_name == "German Cup"
    assert match.home == "Holstein Kiel"
    assert match.home_id == "7884"
    assert match.away == "FC Cologne"
    assert match.away_id == "122"
    assert match.state == "in"
    assert match.clock == "3'"


def test_fetch_live_board_includes_dfb_pokal():
    clear_live_cache()
    start = (datetime.now(timezone.utc) - timedelta(minutes=3)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def fake_fetch(url: str):
        if "ger.dfb_pokal" in url:
            return _pokal_scoreboard(start)
        return {"events": []}

    board = fetch_live_board(
        live_only=False,
        leagues=[("ger.dfb_pokal", "Pokal")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["chiclets"][0]["slug"] == "ger.dfb_pokal"
    assert board["chiclets"][0]["label"] == "Pokal"
    assert board["chiclets"][0]["live_count"] == 1
    assert board["leagues"][0]["chiclet"] == "Pokal"
    assert board["leagues"][0]["name"] == "German Cup"
    assert board["leagues"][0]["matches"][0]["home"] == "Holstein Kiel"
    assert board["leagues"][0]["matches"][0]["away"] == "FC Cologne"


def test_leagues_include_turkish_super_lig():
    assert ("tur.1", "Super Lig") in LEAGUES
    slugs = [slug for slug, _ in LEAGUES]
    assert slugs.index("sco.1") < slugs.index("tur.1") < slugs.index("bra.1")


def _super_lig_scoreboard(start: str) -> dict:
    return {
        "leagues": [{"name": "Turkish Super Lig", "slug": "tur.1"}],
        "events": [
            {
                "id": "401888370",
                "date": start,
                "competitions": [
                    {
                        "status": {
                            "displayClock": "57'",
                            "type": {
                                "state": "in",
                                "detail": "2nd Half",
                                "shortDetail": "57'",
                            },
                        },
                        "competitors": [
                            {
                                "homeAway": "home",
                                "score": "0",
                                "team": {"id": "7914", "displayName": "Istanbul Basaksehir"},
                            },
                            {
                                "homeAway": "away",
                                "score": "1",
                                "team": {"id": "132334", "displayName": "Çorum FK"},
                            },
                        ],
                    }
                ],
            }
        ],
    }


def test_parse_turkish_super_lig_scoreboard():
    start = (datetime.now(timezone.utc) - timedelta(minutes=57)).strftime("%Y-%m-%dT%H:%M:%SZ")
    matches = parse_scoreboard(_super_lig_scoreboard(start), "tur.1", "Super Lig")
    assert len(matches) == 1
    match = matches[0]
    assert match.league_slug == "tur.1"
    assert match.league_chiclet == "Super Lig"
    assert match.league_name == "Turkish Super Lig"
    assert match.home == "Istanbul Basaksehir"
    assert match.home_id == "7914"
    assert match.away == "Çorum FK"
    assert match.away_id == "132334"
    assert match.away_score == 1
    assert match.state == "in"


def test_fetch_live_board_includes_turkish_super_lig():
    clear_live_cache()
    start = (datetime.now(timezone.utc) - timedelta(minutes=57)).strftime("%Y-%m-%dT%H:%M:%SZ")

    def fake_fetch(url: str):
        if "tur.1" in url:
            return _super_lig_scoreboard(start)
        return {"events": []}

    board = fetch_live_board(
        live_only=False,
        leagues=[("tur.1", "Super Lig")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["chiclets"][0]["slug"] == "tur.1"
    assert board["chiclets"][0]["label"] == "Super Lig"
    assert board["chiclets"][0]["live_count"] == 1
    assert board["leagues"][0]["chiclet"] == "Super Lig"
    assert board["leagues"][0]["name"] == "Turkish Super Lig"
    assert board["leagues"][0]["matches"][0]["home"] == "Istanbul Basaksehir"
    assert board["leagues"][0]["matches"][0]["away"] == "Çorum FK"


URU_PRIMERA_SB = {
    "leagues": [{"name": "Liga AUF Uruguaya", "slug": "uru.1"}],
    "events": [
        {
            "id": "401934686",
            "date": "2026-11-19T19:30Z",
            "competitions": [
                {
                    "status": {
                        "displayClock": "51'",
                        "type": {
                            "state": "in",
                            "detail": "2nd Half",
                            "shortDetail": "51'",
                        },
                    },
                    "competitors": [
                        {
                            "homeAway": "home",
                            "score": "2",
                            "team": {"id": "2679", "displayName": "Peñarol"},
                        },
                        {
                            "homeAway": "away",
                            "score": "0",
                            "team": {"id": "7357", "displayName": "Cerro Largo"},
                        },
                    ],
                }
            ],
        }
    ],
}


def test_parse_uruguay_primera_scoreboard():
    matches = parse_scoreboard(URU_PRIMERA_SB, "uru.1", "Liga URU")
    assert len(matches) == 1
    match = matches[0]
    assert match.league_slug == "uru.1"
    assert match.league_chiclet == "Liga URU"
    assert match.league_name == "Liga AUF Uruguaya"
    assert match.home == "Peñarol"
    assert match.away == "Cerro Largo"
    assert match.home_score == 2
    assert match.state == "in"


def test_fetch_live_board_includes_uruguay_primera():
    clear_live_cache()

    def fake_fetch(url: str):
        if "uru.1" in url:
            return URU_PRIMERA_SB
        return {"events": []}

    board = fetch_live_board(
        live_only=False,
        leagues=[("uru.1", "Liga URU")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["chiclets"][0]["slug"] == "uru.1"
    assert board["chiclets"][0]["label"] == "Liga URU"
    assert board["chiclets"][0]["live_count"] == 1
    assert board["leagues"][0]["chiclet"] == "Liga URU"
    assert board["leagues"][0]["matches"][0]["home"] == "Peñarol"
    assert board["leagues"][0]["matches"][0]["away"] == "Cerro Largo"


CONCACAF_NL_SB = {
    "leagues": [{"name": "Concacaf Nations League", "slug": "concacaf.nations.league"}],
    "events": [
        {
            "id": "7000001",
            "date": "2026-11-17T01:00Z",
            "competitions": [
                {
                    "status": {
                        "type": {
                            "state": "pre",
                            "detail": "Scheduled",
                            "shortDetail": "Scheduled",
                        }
                    },
                    "competitors": [
                        {
                            "homeAway": "home",
                            "score": "0",
                            "team": {"id": "208", "displayName": "Canada"},
                        },
                        {
                            "homeAway": "away",
                            "score": "0",
                            "team": {"id": "216", "displayName": "Guatemala"},
                        },
                    ],
                }
            ],
        }
    ],
}


def test_parse_concacaf_nations_league_scoreboard():
    matches = parse_scoreboard(CONCACAF_NL_SB, "concacaf.nations.league", "CNL")
    assert len(matches) == 1
    match = matches[0]
    assert match.league_slug == "concacaf.nations.league"
    assert match.league_chiclet == "CNL"
    assert match.league_name == "Concacaf Nations League"
    assert match.home == "Canada"
    assert match.away == "Guatemala"
    assert match.state == "pre"


def test_fetch_live_board_includes_concacaf_nations_league():
    clear_live_cache()

    def fake_fetch(url: str):
        if "concacaf.nations.league" in url:
            return CONCACAF_NL_SB
        return {"events": []}

    board = fetch_live_board(
        live_only=False,
        leagues=[("concacaf.nations.league", "CNL")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["chiclets"][0]["slug"] == "concacaf.nations.league"
    assert board["chiclets"][0]["label"] == "CNL"
    assert board["chiclets"][0]["pre_count"] == 1
    assert board["leagues"][0]["chiclet"] == "CNL"
    assert board["leagues"][0]["matches"][0]["home"] == "Canada"
    assert board["leagues"][0]["matches"][0]["away"] == "Guatemala"


def _stamp_event_dates(payload: dict, *starts: str) -> dict:
    """Copy a scoreboard payload and rewrite event kickoff times."""
    import copy

    out = copy.deepcopy(payload)
    events = out["content"]["sbData"]["events"]
    for event, start in zip(events, starts, strict=False):
        event["date"] = start
    return out


def test_fetch_live_board_filters_and_groups():
    clear_live_cache()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    live_start = (now - timedelta(minutes=72)).strftime("%Y-%m-%dT%H:%M:%SZ")
    later = (now + timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ")
    payload = _stamp_event_dates(SAMPLE_SB, live_start, later)

    def fake_fetch(url: str):
        if "esp.1" in url:
            return payload
        return {"content": {"sbData": {"leagues": [{"name": "X"}], "events": []}}}

    board = fetch_live_board(
        live_only=True,
        leagues=[("esp.1", "La Liga"), ("eng.1", "EPL")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["live_total"] == 1
    assert board["total"] == 1
    assert len(board["leagues"]) == 1
    assert board["leagues"][0]["chiclet"] == "La Liga"
    assert board["leagues"][0]["matches"][0]["home"] == "Real Madrid"
    chic = {c["slug"]: c["live_count"] for c in board["chiclets"]}
    assert chic["esp.1"] == 1
    assert chic["eng.1"] == 0


def _event(eid: str, state: str, start: str, *, clock: str = "0'", detail: str = "Scheduled") -> dict:
    return {
        "id": eid,
        "date": start,
        "competitions": [
            {
                "status": {
                    "displayClock": clock,
                    "type": {"state": state, "detail": detail, "shortDetail": detail},
                },
                "competitors": [
                    {"homeAway": "home", "score": "0", "team": {"displayName": "Home FC"}},
                    {"homeAway": "away", "score": "0", "team": {"displayName": "Away FC"}},
                ],
            }
        ],
    }


def test_parse_site_api_scoreboard_shape():
    payload = {
        "leagues": [{"name": "English Premier League", "slug": "eng.1"}],
        "events": [_event("7", "in", "2026-09-05T14:00Z", clock="8'", detail="8'")],
    }
    matches = parse_scoreboard(payload, "eng.1", "EPL")
    assert len(matches) == 1
    assert matches[0].league_name == "English Premier League"
    assert matches[0].state == "in"
    assert matches[0].clock == "8'"


def test_kickoff_passed_pre_match_counts_as_live():
    now = datetime(2026, 9, 5, 14, 10, tzinfo=timezone.utc)
    payload = {
        "leagues": [{"name": "English Premier League"}],
        "events": [
            _event("ko-live", "pre", "2026-09-05T14:00Z", detail="Sat, September 5th at 10:00 AM EDT"),
            _event("later", "pre", "2026-09-05T16:30Z", detail="Sat, September 5th at 12:30 PM EDT"),
            _event("done", "post", "2026-09-05T11:30Z", clock="FT", detail="FT"),
            _event("ppd", "pre", "2026-09-05T14:00Z", detail="Postponed"),
        ],
    }
    matches = parse_scoreboard(payload, "eng.1", "EPL")
    by_id = {m.event_id: m for m in matches}
    assert match_is_live(by_id["ko-live"], now) is True
    assert match_is_live(by_id["later"], now) is False
    assert match_is_live(by_id["done"], now) is False
    assert match_is_live(by_id["ppd"], now) is False

    promoted = promote_started_match(by_id["ko-live"], now)
    assert promoted.state == "in"
    assert promoted.clock == "10'"
    assert promoted.clock_seconds == 600
    assert promote_started_match(by_id["later"], now).state == "pre"


def _lm(**kwargs) -> LiveMatch:
    now = kwargs.pop("now", datetime(2026, 9, 15, 19, 0, tzinfo=timezone.utc))
    start = kwargs.pop("start", (now - timedelta(minutes=70)).strftime("%Y-%m-%dT%H:%M:%SZ"))
    fields = dict(
        event_id="1",
        league_slug="eng.1",
        league_name="EPL",
        league_chiclet="EPL",
        home="A",
        away="B",
        home_score=0,
        away_score=0,
        state="in",
        clock="70'",
        detail="70'",
        start=start,
    )
    fields.update(kwargs)
    return LiveMatch(**fields)


def test_stale_or_ft_in_rows_are_not_live():
    now = datetime(2026, 9, 15, 19, 0, tzinfo=timezone.utc)
    live = _lm(now=now)
    assert match_is_live(live, now) is True
    assert settle_finished_match(live, now).state == "in"

    stale = _lm(now=now, start=(now - timedelta(hours=6)).strftime("%Y-%m-%dT%H:%M:%SZ"), clock="90'")
    assert match_is_live(stale, now) is False
    settled = settle_finished_match(stale, now)
    assert settled.state == "post"
    assert settled.clock == "FT"

    ft = _lm(now=now, clock="FT", detail="FT")
    assert match_is_live(ft, now) is False
    assert settle_finished_match(ft, now).state == "post"


def test_fetch_live_board_does_not_count_stale_in_as_live():
    """Yesterday's leftover ESPN `in` rows must not inflate ALL / live_total."""
    clear_live_cache()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    payload = {
        "content": {
            "sbData": {
                "leagues": [{"name": "English Premier League"}],
                "events": [
                    _event(
                        "stale",
                        "in",
                        (now - timedelta(hours=8)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                        clock="90'",
                        detail="90'",
                    ),
                    _event(
                        "ft-in",
                        "in",
                        (now - timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                        clock="FT",
                        detail="FT",
                    ),
                    _event(
                        "live",
                        "in",
                        (now - timedelta(minutes=40)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                        clock="40'",
                        detail="40'",
                    ),
                ],
            }
        }
    }

    def fake_fetch(url: str):
        return payload

    board = fetch_live_board(
        live_only=False, days_back=1, leagues=[("eng.1", "EPL")], fetcher=fake_fetch, use_cache=False
    )
    assert board["live_total"] == 1
    assert board["post_total"] == 2
    assert board["chiclets"][0]["live_count"] == 1
    states = {m["event_id"]: m["state"] for m in board["leagues"][0]["matches"]}
    assert states == {"stale": "post", "ft-in": "post", "live": "in"}

    live_only = fetch_live_board(
        live_only=True, leagues=[("eng.1", "EPL")], fetcher=fake_fetch, use_cache=False
    )
    assert live_only["live_total"] == 1
    assert live_only["leagues"][0]["matches"][0]["event_id"] == "live"


def test_fetch_live_board_keeps_finished_games_when_not_live_only():
    clear_live_cache()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    payload = {
        "content": {
            "sbData": {
                "leagues": [{"name": "Italian Serie A"}],
                "events": [
                    {
                        "id": "1",
                        "date": (now - timedelta(hours=3)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                        "competitions": [
                            {
                                "status": {"type": {"state": "post", "detail": "FT", "shortDetail": "FT"}},
                                "competitors": [
                                    {"homeAway": "home", "score": "1", "team": {"displayName": "Udinese", "id": "118"}},
                                    {"homeAway": "away", "score": "2", "team": {"displayName": "Lazio", "id": "112"}},
                                ],
                            }
                        ],
                    },
                    {
                        "id": "2",
                        "date": (now - timedelta(minutes=60)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                        "competitions": [
                            {
                                "status": {"type": {"state": "in", "detail": "60'"}, "displayClock": "60'"},
                                "competitors": [
                                    {"homeAway": "home", "score": "0", "team": {"displayName": "A"}},
                                    {"homeAway": "away", "score": "0", "team": {"displayName": "B"}},
                                ],
                            }
                        ],
                    },
                    {
                        "id": "3",
                        "date": (now + timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                        "competitions": [
                            {
                                "status": {
                                    "type": {"state": "pre", "detail": "Scheduled", "shortDetail": "Scheduled"},
                                    "displayClock": "0'",
                                },
                                "competitors": [
                                    {"homeAway": "home", "score": "0", "team": {"displayName": "Roma"}},
                                    {"homeAway": "away", "score": "0", "team": {"displayName": "Napoli"}},
                                ],
                            }
                        ],
                    },
                ],
            }
        }
    }
    seen_urls: list[str] = []

    def fake_fetch(url: str):
        seen_urls.append(url)
        return payload

    live = fetch_live_board(live_only=True, leagues=[("ita.1", "Serie A")], fetcher=fake_fetch, use_cache=False)
    assert live["total"] == 1 and live["post_total"] == 0 and live["pre_total"] == 0

    board = fetch_live_board(
        live_only=False, days_back=1, leagues=[("ita.1", "Serie A")], fetcher=fake_fetch, use_cache=False
    )
    assert board["total"] == 3
    assert board["live_total"] == 1
    assert board["post_total"] == 1
    assert board["pre_total"] == 1
    assert board["chiclets"][0]["post_count"] == 1
    assert board["chiclets"][0]["pre_count"] == 1
    states = {m["home"]: m["state"] for m in board["leagues"][0]["matches"]}
    assert states == {"Udinese": "post", "A": "in", "Roma": "pre"}
    # days_back widens the scoreboard window: one request per day, never a dates=A-B range
    # (ESPN's soccer scoreboard answers ranges with no events at all).
    day_urls = [u for u in seen_urls if "dates=" in u]
    assert len(day_urls) >= 3
    assert all("-" not in u.split("dates=")[-1] for u in day_urls)


def test_scoreboard_days_days_back():
    from eeesoc.live import _scoreboard_days

    noon = datetime(2026, 9, 7, 12, 0, tzinfo=timezone.utc)
    assert _scoreboard_days(noon) == ["20260907"]
    # days_back also reaches one day ahead so tonight's remaining kickoffs stay on the board
    assert _scoreboard_days(noon, days_back=1) == ["20260906", "20260907", "20260908"]
    late = datetime(2026, 9, 7, 21, 0, tzinfo=timezone.utc)
    assert _scoreboard_days(late) == ["20260907", "20260908"]
    assert _scoreboard_days(late, days_back=1) == ["20260906", "20260907", "20260908"]
    # 00:22 Eastern: ESPN still files tonight's West Coast games under yesterday's (Eastern) date.
    small_hours = datetime(2026, 10, 29, 4, 22, tzinfo=timezone.utc)
    assert _scoreboard_days(small_hours) == ["20261028", "20261029"]


def _sb_event(eid: str, date: str, home: str, away: str, state: str = "in", clock: str = "83'") -> dict:
    return {
        "id": eid,
        "date": date,
        "competitions": [
            {
                "status": {"type": {"state": state, "detail": clock, "shortDetail": clock}, "displayClock": clock},
                "competitors": [
                    {"homeAway": "home", "score": "0", "team": {"displayName": home, "id": f"h{eid}"}},
                    {"homeAway": "away", "score": "0", "team": {"displayName": away, "id": f"a{eid}"}},
                ],
            }
        ],
    }


def test_fetch_league_merges_each_scoreboard_day_and_skips_the_cdn():
    """A 7:30 PM Pacific MLS game at 00:22 Eastern lives on ESPN's *yesterday*; one request per day finds it."""
    from unittest.mock import patch

    from eeesoc.live import fetch_league

    now = datetime(2026, 10, 29, 4, 22, tzinfo=timezone.utc)
    seen: list[str] = []

    def fake_fetch(url: str):
        seen.append(url)
        if "dates=20261028-" in url or "-20261029" in url:
            return {"events": []}  # what ESPN does with a range
        if "dates=20261028" in url:
            return {"events": [
                _sb_event("1", "2026-10-28T23:30Z", "Inter Miami CF", "FC Cincinnati", "post", "FT"),
                _sb_event("2", "2026-10-29T02:30Z", "Seattle Sounders FC", "Houston Dynamo FC"),
            ]}
        if "dates=20261029" in url:
            return {"events": [_sb_event("2", "2026-10-29T02:30Z", "Seattle Sounders FC", "Houston Dynamo FC")]}
        raise AssertionError(f"CDN fallback should not be used: {url}")

    with patch("eeesoc.live.datetime") as fake_dt:
        fake_dt.now.return_value = now
        fake_dt.side_effect = lambda *a, **k: datetime(*a, **k)
        fake_dt.fromisoformat = datetime.fromisoformat
        matches = fetch_league("usa.1", "MLS", fetcher=fake_fetch)
    assert [u.split("dates=")[-1] for u in seen] == ["20261028", "20261029"]
    assert sorted(m.event_id for m in matches) == ["1", "2"]  # the same game on two days is one row
    seattle = next(m for m in matches if m.event_id == "2")
    assert seattle.state == "in" and seattle.clock == "83'"


def test_fetch_league_falls_back_to_the_cdn_only_when_the_api_is_down():
    import urllib.error

    from eeesoc.live import fetch_league

    cdn_payload = {"content": {"sbData": {"events": [_sb_event("9", "2026-10-29T02:30Z", "A", "B")]}}}

    def down(url: str):
        if "cdn.espn.com" in url:
            return cdn_payload
        raise urllib.error.URLError("down")

    assert [m.event_id for m in fetch_league("usa.1", "MLS", fetcher=down)] == ["9"]

    # The API answering with an empty day is an answer, not an outage.
    def quiet(url: str):
        if "cdn.espn.com" in url:
            raise AssertionError("CDN used after the API answered")
        return {"events": []}

    assert fetch_league("usa.1", "MLS", fetcher=quiet) == []


def test_timeline_marks_final_and_caches_longer():
    from eeesoc.live import _timeline_cache, build_event_timeline, clear_timeline_cache

    clear_timeline_cache()
    items = [
        {"type": {"type": "pass"}, "clock": {"displayValue": "88'"}, "team": {"$ref": ".../teams/1"},
         "fieldPositionX": 50.0, "fieldPositionY": 50.0},
    ]
    calls = {"n": 0}

    def fetch(url):
        calls["n"] += 1
        return {"pageCount": 1, "items": items}

    tl = build_event_timeline("ita.1", "77", home="A", away="B", home_id="1", away_id="2", clock="FT", fetcher=fetch)
    assert tl["final"] is True and tl["frozen"] is True
    # Age the entry past the live TTL but inside the full-time TTL — still served from cache.
    ts, payload = _timeline_cache["tl:ita.1:77"]
    _timeline_cache["tl:ita.1:77"] = (ts - 60, payload)
    build_event_timeline("ita.1", "77", home="A", away="B", home_id="1", away_id="2", clock="FT", fetcher=fetch)
    assert calls["n"] == 1
    clear_timeline_cache()


def test_fetch_live_board_includes_kickoff_passed_pre_epl():
    clear_live_cache()
    now = datetime.now(timezone.utc)
    started = (now.replace(microsecond=0) - timedelta(minutes=10)).strftime("%Y-%m-%dT%H:%M:%SZ")
    later = (now.replace(microsecond=0) + timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ")
    payload = {
        "content": {
            "sbData": {
                "leagues": [{"name": "English Premier League"}],
                "events": [
                    _event("epl-1", "pre", started, detail="Scheduled"),
                    _event("epl-later", "pre", later, detail="Scheduled"),
                ],
            }
        }
    }

    def fake_fetch(url: str):
        if "eng.1" in url:
            return payload
        return {"content": {"sbData": {"leagues": [{"name": "X"}], "events": []}}}

    board = fetch_live_board(
        live_only=True,
        leagues=[("eng.1", "EPL")],
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert board["live_total"] == 1
    assert board["leagues"][0]["matches"][0]["home"] == "Home FC"
    assert board["leagues"][0]["matches"][0]["state"] == "in"
    assert board["chiclets"][0]["live_count"] == 1


SAMPLE_PLAYS = {
    "count": 3,
    "pageIndex": 1,
    "pageSize": 100,
    "pageCount": 1,
    "items": [
        {
            "id": "1",
            "type": {"type": "pass", "text": "Pass"},
            "shortText": "Player A Pass",
            "clock": {"displayValue": "10'"},
            "fieldPositionX": 20,
            "fieldPositionY": 50,
            "fieldPosition2X": 40,
            "fieldPosition2Y": 55,
            "team": {"$ref": "http://sports.core.api.espn.com/v2/sports/soccer/leagues/eng.1/seasons/2026/teams/364"},
        },
        {
            "id": "2",
            "type": {"type": "shot-on-target", "text": "Shot On Target"},
            "shortText": "Player B Shot On Target",
            "text": "Player B (Liverpool) Shot On Target at 12'",
            "clock": {"displayValue": "12'"},
            "fieldPositionX": 88,
            "fieldPositionY": 48,
            "team": {"$ref": "http://sports.core.api.espn.com/v2/sports/soccer/leagues/eng.1/seasons/2026/teams/364"},
        },
        {
            "id": "3",
            "type": {"type": "shot-off-target", "text": "Shot Off Target"},
            "shortText": "Player C Shot Off Target",
            "text": "Player C (Nottingham Forest) Shot Off Target at 20'",
            "clock": {"displayValue": "20'"},
            "fieldPositionX": 20,
            "fieldPositionY": 40,
            "team": {"$ref": "http://sports.core.api.espn.com/v2/sports/soccer/leagues/eng.1/seasons/2026/teams/393"},
        },
        {
            "id": "4",
            "type": {"type": "goal", "text": "Goal"},
            "shortText": "Dan Ndoye Goal",
            "text": "Dan Ndoye (Nottingham Forest) Goal at 24'",
            "clock": {"displayValue": "24'"},
            "scoringPlay": True,
            "fieldPositionX": 95,
            "fieldPositionY": 50,
            "team": {"$ref": "http://sports.core.api.espn.com/v2/sports/soccer/leagues/eng.1/seasons/2026/teams/393"},
        },
    ],
}


def test_build_pitch_track_ball_passes_shots():
    clear_track_cache()

    def fake_fetch(url: str):
        return SAMPLE_PLAYS

    track = build_pitch_track(
        "esp.1",
        "99",
        home="Home",
        away="Away",
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert track["counts"]["passes"] == 1
    assert track["counts"]["shots"] == 3
    assert track["counts"]["goals"] == 1
    assert len(track["passes"]) == 1
    assert track["passes"][0]["x2"] == 40
    assert len(track["shots"]) == 3
    assert track["ball"]["type"] == "goal"
    assert track["ball"]["x"] == 95
    assert track["ball"]["y"] == 50
    assert track["window"] == 15
    assert track["from_minute"] == 10
    assert track["to_minute"] == 24
    assert all(p.get("age") is not None for p in track["passes"])


def test_pitch_track_last15_drops_old_plays_and_mirrors_away():
    clear_track_cache()

    def fake_fetch(url: str):
        return SAMPLE_PLAYS

    late = build_pitch_track(
        "esp.1",
        "99",
        home="Liverpool",
        away="Nottingham Forest",
        home_id="364",
        away_id="393",
        clock="90'",
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert late["from_minute"] == 76
    assert late["passes"] == []
    assert late["shots"] == []
    assert late["ball"] is None

    now = build_pitch_track(
        "esp.1",
        "99",
        home="Liverpool",
        away="Nottingham Forest",
        home_id="364",
        away_id="393",
        clock="24'",
        fetcher=fake_fetch,
        use_cache=False,
    )
    # Away goal at team-relative (95, 50) → home-absolute (5, 50).
    assert now["ball"]["type"] == "goal"
    assert now["ball"]["x"] == 5
    assert now["ball"]["y"] == 50
    assert now["ball"]["side"] == "away"
    away_shot = next(s for s in now["shots"] if s["type"] == "shot-off-target")
    assert away_shot["x"] == 80 and away_shot["y"] == 60
    home_pass = now["passes"][0]
    assert home_pass["x"] == 20 and home_pass["x2"] == 40
    assert home_pass["side"] == "home"
    assert now["territory"]["total"] == 4


def test_build_live_situation_goal_and_team_shots():
    from eeesoc.live import build_live_situation, clear_situation_cache, parse_clock_minute

    clear_situation_cache()
    assert parse_clock_minute("24'") == 24
    assert parse_clock_minute("45'+2") == 45

    def fake_fetch(url: str):
        return SAMPLE_PLAYS

    sit = build_live_situation(
        "eng.1",
        "401879314",
        home="Liverpool",
        away="Nottingham Forest",
        home_score=0,
        away_score=1,
        clock="33'",
        home_id="364",
        away_id="393",
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert sit["minute"] == 33
    snap = sit["snapshot"]
    assert snap["home_shots"] == 1
    assert snap["home_sot"] == 1
    assert snap["away_shots"] == 2  # off-target + goal
    assert snap["away_sot"] == 1
    assert snap["away_goals"] == 1
    assert sit["latest_goal"]["minute"] == 24
    assert sit["latest_goal"]["team"] == "away"
    assert sit["latest_goal"]["conceded_by_name"] == "Liverpool"
    assert sit["latest_goal"]["my_shots"] == 1
    assert sit["latest_goal"]["my_sot"] == 1
    assert sit["latest_goal"]["scorer_shots"] == 2
    assert sit["latest_goal"]["scorer_sot"] == 1


def test_build_event_timeline_kinds():
    from eeesoc.live import build_event_timeline, clear_timeline_cache

    clear_timeline_cache()
    plays = {
        "count": 6,
        "pageIndex": 1,
        "pageCount": 1,
        "items": [
            {
                "type": {"type": "corner-awarded"},
                "shortText": "Corner",
                "clock": {"displayValue": "11'"},
                "team": {"$ref": ".../teams/393"},
            },
            {
                "type": {"type": "shot-blocked"},
                "shortText": "Shot Blocked",
                "clock": {"displayValue": "12'"},
                "expectedGoals": 0.08,
                "team": {"$ref": ".../teams/393"},
            },
            {
                "type": {"type": "shot-off-target"},
                "shortText": "Shot Off",
                "clock": {"displayValue": "19'"},
                "expectedGoals": 0.12,
                "team": {"$ref": ".../teams/393"},
            },
            {
                "type": {"type": "shot-on-target"},
                "shortText": "Shot On",
                "clock": {"displayValue": "39'"},
                "expectedGoals": 0.2,
                "team": {"$ref": ".../teams/364"},
            },
            {
                "type": {"type": "goal---header"},
                "shortText": "Header Goal",
                "text": "Dan Ndoye (Nottingham Forest) Goal at 24'",
                "clock": {"displayValue": "24'"},
                "scoringPlay": True,
                "expectedGoals": 0.35,
                "team": {"$ref": ".../teams/393"},
            },
            {
                "type": {"type": "pass"},
                "shortText": "Pass",
                "clock": {"displayValue": "10'"},
                "team": {"$ref": ".../teams/364"},
            },
        ],
    }

    def fake_fetch(url: str):
        return plays

    tl = build_event_timeline(
        "eng.1",
        "401879314",
        home="Liverpool",
        away="Nottingham Forest",
        home_id="364",
        away_id="393",
        clock="85'",
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert tl["minute"] == 85
    kinds = [e["kind"] for e in tl["events"]]
    assert kinds == ["corner", "blocked", "shot", "goal", "shot_on"]
    assert tl["counts"]["corner"] == 1
    assert tl["counts"]["blocked"] == 1
    assert tl["counts"]["shot"] == 1
    assert tl["counts"]["goal"] == 1
    assert tl["counts"]["shot_on"] == 1
    assert tl["events"][3]["team"] == "away"
    assert tl["events"][4]["team"] == "home"
    assert tl["xg"]["away_total"] == 0.55  # 0.08+0.12+0.35
    assert tl["xg"]["home_total"] == 0.2
    assert tl["xg"]["away"][-1]["minute"] == 24
    assert tl["xg"]["home"][-1]["cumulative"] == 0.2
    # Scoreboard can still say 0-0 after a play-by-play goal
    assert tl["play_away_score"] == 1
    assert tl["play_home_score"] == 0
    assert tl["home_score"] == 0
    assert tl["away_score"] == 1
    # No period on these plays and every clock is ≤45′ — the 1H bucket matches the full row.
    assert tl["counts_by_half"]["1h"]["away_goal"] == 1
    assert tl["counts_by_half"]["1h"]["home_shot_on"] == 1
    assert tl["counts_by_half"]["1h"]["away_blocked"] == 1
    assert tl["counts"]["away_blocked"] == 1
    assert tl["counts_by_half"]["1h"]["away_xg"] == 0.55
    assert tl["counts_by_half"]["2h"]["away_goal"] == 0
    assert tl["counts_by_half"]["2h"]["home_xg"] == 0.0
    assert tl["counts_by_half"]["2h"]["away_blocked"] == 0


def test_timeline_counts_split_by_half():
    """1H / 2H buckets follow ESPN period; stoppage in period 1 stays first-half."""
    from eeesoc.live import build_event_timeline, clear_timeline_cache

    clear_timeline_cache()
    plays = {
        "pageCount": 1,
        "items": [
            {
                "type": {"type": "shot-off-target"},
                "clock": {"displayValue": "12'"},
                "period": {"number": 1},
                "expectedGoals": 0.1,
                "team": {"$ref": ".../teams/1"},
            },
            {
                "type": {"type": "corner-awarded"},
                "clock": {"displayValue": "40'"},
                "period": {"number": 1},
                "team": {"$ref": ".../teams/2"},
            },
            {
                "type": {"type": "foul"},
                "clock": {"displayValue": "45'+2'"},
                "period": {"number": 1},
                "team": {"$ref": ".../teams/1"},
            },
            {
                "type": {"type": "shot-blocked"},
                "clock": {"displayValue": "33'"},
                "period": {"number": 1},
                "expectedGoals": 0.05,
                "team": {"$ref": ".../teams/2"},
            },
            {
                "type": {"type": "shot-on-target"},
                "clock": {"displayValue": "52'"},
                "period": {"number": 2},
                "expectedGoals": 0.25,
                "team": {"$ref": ".../teams/2"},
            },
            {
                "type": {"type": "shot-blocked"},
                "clock": {"displayValue": "61'"},
                "period": {"number": 2},
                "expectedGoals": 0.07,
                "team": {"$ref": ".../teams/1"},
            },
            {
                "type": {"type": "goal"},
                "clock": {"displayValue": "70'"},
                "period": {"number": 2},
                "scoringPlay": True,
                "expectedGoals": 0.4,
                "team": {"$ref": ".../teams/1"},
            },
            {
                "type": {"type": "foul"},
                "clock": {"displayValue": "77'"},
                "period": {"number": 2},
                "team": {"$ref": ".../teams/2"},
            },
        ],
    }
    tl = build_event_timeline(
        "eng.1",
        "half-split",
        home="Home",
        away="Away",
        home_id="1",
        away_id="2",
        clock="80'",
        fetcher=lambda url: plays,
        use_cache=False,
    )
    h1, h2 = tl["counts_by_half"]["1h"], tl["counts_by_half"]["2h"]
    assert h1["home_shot"] == 1 and h1["away_corner"] == 1 and h1["home_foul"] == 1
    assert h1["away_blocked"] == 1 and h1["home_blocked"] == 0
    assert h1["home_xg"] == 0.1 and h1["away_xg"] == 0.05
    assert h1["home_goal"] == 0 and h2["home_goal"] == 1
    assert h2["away_shot_on"] == 1 and h2["away_foul"] == 1
    assert h2["home_blocked"] == 1 and h2["away_blocked"] == 0
    assert h2["home_xg"] == 0.47 and h2["away_xg"] == 0.25
    assert tl["counts"]["home_goal"] == 1
    assert tl["counts"]["home_foul"] == 1
    assert tl["counts"]["away_foul"] == 1


def test_chiclet_territory_and_pitch_use_last15():
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    assert "function renderPitchHeat" in js
    assert "function pitchFade" in js
    assert "last ${win} minutes" in js
    assert "Ball last ${win}" in js
    assert ".pitch-heat-cell" in css
    assert "Territory · last 15′" in html
    assert "where the ball has actually been in those last 15′" in html


def test_live_pitch_panel_sits_above_the_chiclet_grid():
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    pitch = html.find('id="pitchPanel"')
    grid = html.find('id="matchChiclets"')
    assert 0 <= pitch < grid
    assert "scrollIntoView" in js
    assert "at the top" in html
    panel = html[pitch:grid]
    assert panel.index('id="pitchClose"') < panel.index('id="pitchSvg"')
    assert panel.index('id="pitchFeed"') < panel.index('id="pitchCloseBottom"')
    assert "function closePitchPanel" in js
    assert "data-pc-close" in js
    assert ".pitch-close-row" in Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")


def test_chiclet_stats_keep_full_row_and_add_halves():
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    assert "function chicletStatCells" in js
    assert 'row("1H"' in js and 'row("2H"' in js
    assert "counts_by_half" in js
    assert 'key: "blocked", label: "Blocked"' in js
    assert "htStatPair(\"Blocked\"" in js
    assert ".mc-stat-grid" in css
    assert ".mc-grid-period" in css


def test_chiclet_stats_grid_adds_box_columns_and_posture_table():
    import subprocess

    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    assert "chicletStatsHtml(tl, m)" in js and "chicletStatsHtml(cached, m)" in js
    assert ".mc-posture .mc-grid-cell .mc-h.tight" in css and ".mc-posture .mc-grid-cell .mc-a.loose" in css
    assert ".mc-stat-grid.mc-posture" in css and ".mc-grid-tall" in css and "overflow-x: auto" in css
    assert "🧱 posture" in html and "xG/box" in html and "COMPACT / LEAKY / EVEN" in html
    start = js.index("  // xG divided by a count")
    end = js.index("  function buildMatchChicletButton")
    src = js[start:end]
    script = """
const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
const state = { clinical: { leagues: { "esp.1": { par_posture: { duel_win_pct: 60, clearances_per_45: 10, box_actions_per_45: 28, porosity: 0.52, central_pct: 50 } } } } };
const chicletGoalMixHtml = () => "";
""" + src + """
const half = (h) => ({ duels_won: 9, duels_lost: 4, clearances: 21, box_actions: 44, entries_allowed: 21, central_allowed: 13, f3_allowed: 38, minutes: 45 });
const tl = {
  counts: { home_shot: 3, home_shot_on: 2, home_blocked: 1, home_goal: 1, away_shot: 2, away_shot_on: 0, away_blocked: 0, away_goal: 0 },
  counts_by_half: { "1h": { home_shot: 3, home_shot_on: 2, home_blocked: 1, home_goal: 1, home_xg: 0.7, away_shot: 2, away_xg: 0.1 }, "2h": {} },
  xg: { home_total: 0.7, away_total: 0.1 },
  box_entries: { "1": { home: [3, 8, 9, 20, 30, 40, 41], away: [12, 33] }, "2": { home: [], away: [] } },
  posture: { "1": { home: { duels_won: 11, duels_lost: 2, clearances: 4, box_actions: 26, entries_allowed: 2, central_allowed: 1, f3_allowed: 15, minutes: 45 }, away: half(1) }, "2": { home: {}, away: {} } },
};
const m = { league_slug: "esp.1", event_id: "1" };
const out = chicletStatsHtml(tl, m);
let bad = 0;
const need = (s, why) => { if (!out.includes(s)) { console.error("missing", why, s); bad++; } };
const cell = (h, a, th = "", ta = "") => `<b class="mc-h${th}">${h}</b><span class="mc-stat-sep">–</span><b class="mc-a${ta}">${a}</b>`;
// Two tables: the counts with 9 columns, the posture with 6 (5 reads + the verdict).
need('class="mc-stat-grid mc-stat-grid-counts mc-grid-wide" style="--cols:9"', "counts grid");
need('class="mc-stat-grid mc-posture mc-grid-wide" style="--cols:6"', "posture grid");
// Phone form: the same cells transposed, Game · 1H · 2H across (the posture one has no 2H yet).
need('class="mc-stat-grid mc-stat-grid-counts mc-grid-tall" style="--cols:3"', "tall counts grid");
need('class="mc-stat-grid mc-posture mc-grid-tall" style="--cols:2"', "tall posture grid");
if ((out.match(/mc-grid-head/g) || []).length !== 15 + 3 + 2) { console.error("expected 9 + 6 wide headers and 3 + 2 tall ones"); bad++; }
need('<span class="mc-grid-period mc-grid-row" title="Shots on target">SOT</span>', "tall row label");
need('<span class="mc-grid-head" title="Shots on target">SOT</span>', "header with help");
need('<span class="mc-grid-period mc-grid-row">Game</span>', "game row");
need(cell(7, 2), "box column (7 home entries, 2 away)");
need(cell("0.10", "0.05"), "xG per shot / per box entry");
// Second half has nothing yet: the divisions stay blank and the row is dimmed.
need('<span class="mc-grid-period mc-grid-row mc-grid-quiet">2H</span>', "quiet 2H row");
need(cell("—", "—"), "empty half");
need('<span class="mc-grid-corner" title="', "posture help on the corner");
// Duels: home 11/13 = 85% (tight vs 60), away 9/13 = 69% (also 10%+ above par → tight).
need(cell("85%", "69%", " tight", " tight"), "duel cell");
// Leak: home 2/15 = 0.13 (tight vs 0.52), away 21/38 = 0.55 (within 10% → even).
need(cell("0.13", "0.55", " tight", ""), "leak cell");
// Central: home 1 of 2 entries is under the sample floor → no tone; away 13/21 = 62% → loose.
need(cell("50%", "62%", "", " loose"), "central cell");
need(cell(26, 44, "", " loose"), "in-box cell (44 per 45′ vs 28)");
need(cell(4, 21), "clearances stay untoned");
need(cell("COMPACT", "EVEN", " tight", ""), "verdict: away duels +1, central -1");
if ((out.match(/>1H</g) || []).length !== 4 || (out.match(/>2H</g) || []).length !== 2) { console.error("posture should have Game and 1H rows only"); bad++; }
// No league par yet: cells still render, nothing is toned and there is no verdict column.
state.clinical = null;
const bare = chicletStatsHtml(tl, m);
if (/class="mc-[ha] (tight|loose)"/.test(bare) || bare.includes(">Read<") || !bare.includes('mc-posture mc-grid-wide" style="--cols:5"')) { console.error("toned or verdict without a par"); bad++; }
// A timeline from before posture shipped just shows the six core columns.
const old = chicletStatsHtml({ counts: {}, counts_by_half: {}, xg: {} }, m);
if (old.includes("mc-posture") || old.includes(">Box<") || !old.includes('mc-grid-wide" style="--cols:6"')) { console.error("posture/box without data"); bad++; }
process.exit(bad ? 1 : 0);
"""
    r = subprocess.run(["node", "-e", script], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr or r.stdout


def test_live_chiclets_show_last5_games_with_halves():
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    assert "function last5GamesRowHtml" in js
    assert "function last5GamesSideHtml" in js
    assert "function last5OppName" in js
    assert "function shortTeamName" in js
    assert "N. United" not in js
    assert '${parts[parts.length - 2][0]}. ${last}' not in js
    assert "function last5GameHalves" in js
    assert "function last5PitchScore" in js
    assert "function last5ThenBits" in js
    assert "function last5DateLabel" in js
    assert 'g.venue === "away" ? last5HalfScore(ga, gf)' in js
    assert '">🥅 last 5</span>' in js
    assert "1H ${h1}" in js and "2H ${h2}" in js
    assert "mc-form-when" in js
    assert "then.clin" in js and "then.table" in js
    assert "as of that night" in js
    assert "tap for the line graph" in js
    assert "mc-last5-xggraph" in js
    assert "${mini}${row}" in js
    assert "rows.splice(afterMomentum + 1, 0, last5)" in js
    assert ".mc-form-g" in css and ".mc-form-games" in css
    assert ".mc-form-then" in css
    assert ".mc-form-when" in css
    assert "who they faced" in html
    assert "the <b>date</b>" in html
    assert "first-half score" in html and "second-half score" in html
    assert "50 = a league-typical attack" in js
    assert "50 = allows the league's typical chances" in js
    assert "50 = league average" in html


def test_short_team_name_prefers_first_word():
    import subprocess

    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    start = js.index("  const TEAM_DROP")
    end = js.index("  function last5HalfScore")
    src = js[start:end]
    script = src + """
const cases = [
  ["Newcastle United", 14, "Newcastle"],
  ["Newcastle United", 10, "Newcastle"],
  ["Manchester United", 14, "Man United"],
  ["Manchester United", 10, "Man United"],
  ["Manchester City", 14, "Man City"],
  ["West Ham United", 14, "West Ham"],
  ["Tottenham Hotspur", 14, "Tottenham"],
  ["Brighton & Hove Albion", 14, "Brighton"],
  ["Crystal Palace", 14, "Crystal Palace"],
  ["Real Madrid", 14, "Real Madrid"],
  ["Real Valladolid", 14, "Valladolid"],
  ["Wolverhampton Wanderers", 14, "Wolves"],
  ["Wolverhampton Wanderers", 10, "Wolves"],
  ["Nottingham Forest", 14, "Nottm Forest"],
  ["Nottingham Forest", 10, "Forest"],
  ["AFC Bournemouth", 14, "Bournemouth"],
  // Numbers and club tags go; the words that name the club stay.
  ["1. FC Union Berlin", 14, "Union Berlin"],
  ["1. FC Union Berlin", 10, "Union"],
  ["1. FC Köln", 14, "1. FC Köln"],
  ["1. FC Heidenheim 1846", 14, "Heidenheim"],
  ["TSG 1899 Hoffenheim", 14, "Hoffenheim"],
  ["FSV Mainz 05", 10, "Mainz"],
  ["VfB Stuttgart", 10, "Stuttgart"],
  ["1860 Munich", 14, "1860 Munich"],
  ["Stade Brestois 29", 14, "Stade Brestois"],
  // A shared brand says less than the city: Dortmund, not Borussia.
  ["Borussia Dortmund", 14, "Dortmund"],
  ["Borussia Dortmund", 10, "Dortmund"],
  ["Borussia Mönchengladbach", 14, "Gladbach"],
  ["Eintracht Frankfurt", 14, "Frankfurt"],
  ["Bayer Leverkusen", 14, "Leverkusen"],
  ["Deportivo Alavés", 14, "Alavés"],
  ["Olympique de Marseille", 14, "Marseille"],
  ["Olympique Lyonnais", 14, "Lyon"],
  ["Paris Saint-Germain", 14, "PSG"],
  ["Atlético Madrid", 14, "Atlético"],
  ["Athletic Bilbao", 14, "Athletic"],
  // Two-word places: never "New" or "San" on their own.
  ["New England Revolution", 14, "New England"],
  ["New England Revolution", 10, "Revolution"],
  ["San Jose Earthquakes", 14, "San Jose"],
  ["San Jose Earthquakes", 10, "San Jose"],
  ["St. Louis City SC", 14, "St. Louis"],
  ["New York Red Bulls", 14, "NY Red Bulls"],
  ["New York Red Bulls", 10, "Red Bulls"],
  ["New York City FC", 14, "New York City"],
  ["New York City FC", 10, "NYCFC"],
  ["Inter Miami CF", 14, "Inter Miami"],
  ["Inter Miami CF", 10, "Miami"],
  ["Los Angeles FC", 14, "LAFC"],
  ["LA Galaxy", 10, "LA Galaxy"],
  ["D.C. United", 10, "DC United"],
  ["Philadelphia Union", 14, "Philadelphia"],
  ["Real Salt Lake", 10, "Salt Lake"],
];
let bad = 0;
for (const [name, max, want] of cases) {
  const got = shortTeamName(name, max);
  if (got !== want) { console.error(JSON.stringify({name, max, want, got})); bad++; }
}
if (shortName("Newcastle United") !== "Newcastle") { console.error("shortName"); bad++; }
if (shortName("1. FC Union Berlin") !== "Union Berlin") { console.error("shortName Union"); bad++; }
if (shortName("Borussia Dortmund") !== "Dortmund") { console.error("shortName BVB"); bad++; }
if (shortName("New England Revolution") !== "New England") { console.error("shortName Revs"); bad++; }
if (last5OppName("New England Revolution") !== "Revolution") { console.error("last5 Revs"); bad++; }
if (last5OppName("Newcastle United") !== "Newcastle") { console.error("last5"); bad++; }
if (last5OppName("Borussia Dortmund") !== "Dortmund") { console.error("last5 BVB"); bad++; }
if (last5OppName("Newcastle United") === "N. United") { console.error("old last5"); bad++; }
process.exit(bad ? 1 : 0);
"""
    r = subprocess.run(["node", "-e", script], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr or r.stdout


def test_timeline_fouls_and_territory():
    from eeesoc.live import build_event_timeline, clear_timeline_cache

    clear_timeline_cache()
    items = [
        # Home fouls twice, away once
        {"type": {"type": "foul"}, "clock": {"displayValue": "5'"}, "team": {"$ref": ".../teams/1"}},
        {"type": {"type": "foul"}, "clock": {"displayValue": "9'"}, "team": {"$ref": ".../teams/1"}},
        {"type": {"type": "foul"}, "clock": {"displayValue": "12'"}, "team": {"$ref": ".../teams/2"}},
    ]
    # Home plays in its attacking third (team-relative x≈80);
    # away plays also team-relative x≈80 — mirrored to home-defensive third.
    for i in range(12):
        items.append(
            {
                "type": {"type": "pass"},
                "clock": {"displayValue": f"{15 + i}'"},
                "team": {"$ref": ".../teams/1"},
                "fieldPositionX": 80.0,
                "fieldPositionY": 50.0,
            }
        )
    for i in range(4):
        items.append(
            {
                "type": {"type": "pass"},
                "clock": {"displayValue": f"{30 + i}'"},
                "team": {"$ref": ".../teams/2"},
                "fieldPositionX": 80.0,
                "fieldPositionY": 30.0,
            }
        )
    plays = {"pageCount": 1, "items": items}

    tl = build_event_timeline(
        "ger.1",
        "7",
        home="Stuttgart",
        away="Cologne",
        home_id="1",
        away_id="2",
        clock="40'",
        fetcher=lambda url: plays,
        use_cache=False,
    )
    assert tl["counts"]["home_foul"] == 2
    assert tl["counts"]["away_foul"] == 1
    terr = tl["territory"]
    # Last 15′ at 40′ is 26–40′: one late home pass (26′) plus four away passes (30–33′).
    # The earlier home siege is on the pressure graph, not this heat map.
    assert terr["window"] == 15
    assert terr["from_minute"] == 26 and terr["to_minute"] == 40
    assert terr["total"] == 5
    assert terr["thirds"]["home_att"] == round(1 / 5, 3)
    assert terr["thirds"]["home_def"] == round(4 / 5, 3)
    assert terr["ball_share"]["home"] == round(1 / 5, 3)
    assert terr["cells"][2][4] == 1
    assert terr["cells"][2][1] == 4
    # Five actions is still a thin sample — the tilt is in the thirds, not the tag.
    assert terr["label"] == "warming_up"


def test_territory_midfield_battle_label():
    from eeesoc.live import _build_territory

    pts = [(50.0, 50.0, "home") for _ in range(10)] + [(55.0, 40.0, "away") for _ in range(10)]
    terr = _build_territory(pts)
    assert terr["label"] == "midfield"
    assert terr["thirds"]["mid"] == 1.0


def test_territory_last15_shows_the_late_siege():
    from eeesoc.live import PRESSURE_WINDOW_MIN, _build_territory

    # First half: home camps forward. Second half: away returns the favour.
    pts = [(80.0, 50.0, "home", m) for m in range(5, 40)]
    pts += [(80.0, 50.0, "away", m) for m in range(60, 89)]
    full = _build_territory([(x, y, s) for x, y, s, _ in pts])
    assert full["window"] is None
    # Whole match is a wash. Last 15′ at 88′ is only the away siege (mirrored
    # onto the home-defensive third).
    late = _build_territory(pts, now_minute=88)
    assert late["window"] == PRESSURE_WINDOW_MIN
    assert late["from_minute"] == 74
    assert late["label"] == "away_attacking"
    assert late["thirds"]["home_def"] == 1.0
    assert late["total"] == 15


def test_territory_attacking_tilt_beats_midfield_label():
    from eeesoc.live import _build_territory

    # Middle third still holds most actions, but the away side owns the final third:
    # 12 mid, 9 away-attacking (mirrored to home-defensive), 3 home-attacking.
    pts = [(50.0, 50.0, "home") for _ in range(12)]
    pts += [(85.0, 50.0, "away") for _ in range(9)]
    pts += [(85.0, 50.0, "home") for _ in range(3)]
    terr = _build_territory(pts)
    assert terr["thirds"]["mid"] == 0.5
    assert terr["label"] == "away_attacking"


def test_pressure_window_flags_late_siege_the_territory_map_hides():
    from eeesoc.live import _build_pressure

    # First half: home camps in the away final third. Second half: away returns the favour.
    pts = [(m, 85.0, 50.0, "home", None) for m in range(5, 40)]
    pts += [(m, 40.0, 50.0, "away", None) for m in range(5, 40)]
    pts += [(m, 40.0, 50.0, "home", None) for m in range(60, 89)]
    pts += [(m, 85.0, 50.0, "away", "shot" if m % 7 == 0 else None) for m in range(60, 89)]
    pts += [(m, 95.0, 50.0, "away", "corner") for m in range(80, 88, 2)]

    early = _build_pressure(pts, now_minute=30)
    assert early["from_minute"] == 16
    assert early["leader"] == "home"
    assert early["share"]["home"] == 1.0

    late = _build_pressure(pts, now_minute=88)
    assert late["window"] == 15
    assert late["from_minute"] == 74
    assert late["leader"] == "away"
    assert late["share"]["away"] == 1.0
    assert late["away"]["final_third"] == 15 + 4
    assert late["away"]["box"] == 15 + 4
    assert late["away"]["corners"] == 4
    assert late["away"]["shots"] == 2  # minutes 77 and 84
    assert late["home"]["final_third"] == 0


def test_pressure_series_keeps_the_first_half_siege_after_the_flip():
    from eeesoc.live import _build_pressure, _build_pressure_series

    pts = [(m, 85.0, 50.0, "home", None) for m in range(5, 40)]
    pts += [(m, 40.0, 50.0, "away", None) for m in range(5, 40)]
    pts += [(m, 40.0, 50.0, "home", None) for m in range(60, 89)]
    pts += [(m, 85.0, 50.0, "away", None) for m in range(60, 89)]

    series = _build_pressure_series(pts, now_minute=88)
    assert [p["minute"] for p in series] == list(range(1, 89))
    # Too few actions in the opening window — gap, not a fake 50-50.
    assert series[4]["label"] == "quiet"
    assert series[4]["home"] is None

    at_30 = next(p for p in series if p["minute"] == 30)
    assert at_30["leader"] == "home"
    assert at_30["home"] == 1.0
    assert at_30["final_third"] == {"home": 15, "away": 0}

    at_88 = series[-1]
    assert at_88["leader"] == "away"
    assert at_88["away"] == 1.0
    assert at_88["final_third"]["home"] == 0

    # The snapshot at 88' still agrees with the last series point, but the
    # first-half siege is still on the series — that is the graph's job.
    snap = _build_pressure(pts, now_minute=88)
    assert snap["leader"] == "away"
    assert snap["series"][29]["leader"] == "home"
    assert snap["series"][-1]["leader"] == "away"


def test_pressure_quiet_when_too_little_data():
    from eeesoc.live import _build_pressure

    pts = [(m, 85.0, 50.0, "away", None) for m in range(80, 85)]
    p = _build_pressure(pts, now_minute=85)
    assert p["label"] == "quiet"
    assert p["leader"] is None


def test_possession_series_flips_when_control_changes():
    from eeesoc.live import _POSSESSION_MIN_ACTIONS, _POSSESSION_TILT, _build_share_clock

    pts = [(m, "home") for m in range(5, 40) for _ in range(2)]
    pts += [(m, "away") for m in range(60, 89) for _ in range(2)]
    early = _build_share_clock(
        pts, now_minute=30, min_actions=_POSSESSION_MIN_ACTIONS, tilt=_POSSESSION_TILT
    )
    assert early["from_minute"] == 16
    assert early["leader"] == "home"
    assert early["share"]["home"] == 1.0
    assert early["home"] == 30

    late = _build_share_clock(
        pts, now_minute=88, min_actions=_POSSESSION_MIN_ACTIONS, tilt=_POSSESSION_TILT
    )
    assert late["window"] == 15
    assert late["from_minute"] == 74
    assert late["leader"] == "away"
    assert late["share"]["away"] == 1.0
    assert late["away"] == 30
    assert late["series"][29]["leader"] == "home"
    assert late["series"][-1]["leader"] == "away"
    assert late["series"][4]["home"] is None
    assert late["series"][4]["label"] == "quiet"


def test_duel_series_tracks_who_is_winning_the_contests():
    from eeesoc.live import _DUEL_MIN_ACTIONS, _DUEL_TILT, _build_share_clock

    pts = [(m, "home") for m in range(10, 40)]
    pts += [(m, "away") for m in range(70, 89)]
    late = _build_share_clock(
        pts, now_minute=88, min_actions=_DUEL_MIN_ACTIONS, tilt=_DUEL_TILT
    )
    assert late["leader"] == "away"
    assert late["away"] == 15
    assert late["home"] == 0
    at_30 = next(p for p in late["series"] if p["minute"] == 30)
    assert at_30["leader"] == "home"
    assert at_30["counts"] == {"home": 15, "away": 0}


def test_share_clock_quiet_when_too_few_actions():
    from eeesoc.live import _POSSESSION_MIN_ACTIONS, _POSSESSION_TILT, _build_share_clock

    pts = [(m, "home") for m in range(80, 83)]
    p = _build_share_clock(
        pts, now_minute=85, min_actions=_POSSESSION_MIN_ACTIONS, tilt=_POSSESSION_TILT
    )
    assert p["label"] == "quiet"
    assert p["leader"] is None
    assert p["share"]["home"] == 1.0
    assert p["series"][-1]["home"] is None


def test_timeline_payload_includes_possession_and_duels():
    from eeesoc.live import (
        _is_duel_play,
        _is_possession_play,
        build_event_timeline,
        clear_timeline_cache,
    )

    assert _is_possession_play("pass")
    assert _is_possession_play("shot-on-target")
    assert _is_possession_play("goal---header")
    assert not _is_possession_play("tackle")
    assert _is_duel_play("tackle")
    assert _is_duel_play("aerial")
    assert _is_duel_play("take-on")
    assert not _is_duel_play("pass")

    clear_timeline_cache()
    items = []
    for i in range(24):
        items.append(
            {
                "type": {"type": "pass"},
                "clock": {"displayValue": f"{61 + i // 2}'"},
                "team": {"$ref": ".../teams/1"},
            }
        )
    for i in range(10):
        items.append(
            {
                "type": {"type": "tackle"},
                "clock": {"displayValue": f"{62 + i}'"},
                "team": {"$ref": ".../teams/2"},
            }
        )
    tl = build_event_timeline(
        "ita.1",
        "11",
        home="Udinese",
        away="Lazio",
        home_id="1",
        away_id="2",
        clock="75'",
        fetcher=lambda url: {"pageCount": 1, "items": items},
        use_cache=False,
    )
    poss = tl["possession"]
    assert poss["to_minute"] == 75
    assert poss["leader"] == "home"
    assert poss["home"] == 24
    assert poss["away"] == 0
    assert poss["series"][-1]["leader"] == "home"
    assert len(poss["series"]) == 75
    spells = tl["possession_spells"]
    assert spells["1h"]["spells"] == []
    assert spells["2h"]["spells"] == [{"from": 61.0, "to": 75.0, "side": "home"}]
    assert spells["2h"]["now"] == 75.0

    duels = tl["duels"]
    assert duels["leader"] == "away"
    assert duels["away"] == 10
    assert duels["home"] == 0
    assert duels["series"][-1]["leader"] == "away"


def test_chiclet_shows_possession_and_duel_graphs():
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    assert "function shareClockHtml" in js
    assert "function shareSeriesSvg" in js
    assert "function possessionRibbonsHtml" in js
    assert "function possessionRibbonSvg" in js
    assert "function possessionHalfPcts" in js
    assert "function possessionPctLabels" in js
    assert "possessionRibbonsHtml(cached)" in js
    assert "poss-chip poss-home" in js
    assert "poss-chip poss-away" in js
    assert "poss-pct poss-pct-home" in js
    assert "function longestPossessionSpell" not in js
    assert 'shareClockHtml(cached, "duels", "Duels")' in js
    assert "poss-seg poss-${sp.side}" in js
    assert "share-line-h" in js and "share-line-a" in js and "share-line-mid" in js
    assert "home / 50% / away" in js
    assert ".mc-share-wrap" in css
    assert ".share-line-h" in css
    assert ".poss-seg.poss-home" in css and ".poss-seg.poss-away" in css
    assert ".poss-pct" in css
    assert ".poss-chip.poss-home" in css
    assert "function intensityHtml" in js
    assert "function intensitySvg" in js
    assert "function intensityYScale" in js
    assert "function intensityYAt" in js
    assert "intensityHtml(tl)" in js
    assert "int-line" in js and "int-league" in js
    assert 'class="tl-label">league</text>' in js
    assert "league average through the middle" in js
    assert ".int-line" in css and ".int-league" in css
    assert "possession graph" in html
    assert "intensity graph" in html
    assert "duel graph" in html
    assert "box-to-box graph" in html
    assert "Possession · 1H / 2H ribbons" in html
    assert "Intensity · vs league" in html
    assert "Duels · last 15′" in html
    assert "Box to box · home box on top" in html
    assert "no player GPS" in html
    assert "function endToEndHtml" in js
    assert "function endToEndSvg" in js
    assert "function endToEndEvents" in js
    assert "top is the home penalty box" in js
    assert "only the other team" in js
    assert "own box is left off" in js
    assert "e2e-link" in js
    assert "Y is how many so far" not in js
    assert "endToEndHtml(cached, m)" in js
    assert "touches in the box per goal" in js
    assert "function boxTouchesNow" in js
    assert "endToEndEvents(block)" in js
    assert 'mc-box-win">now' in js and 'mc-box-win">1H' in js and 'mc-box-win">2H' in js
    assert "box_per_goal" in js and "recent_box_per_goal" in js
    assert ".mc-box-rate" in css
    assert "touches in the box per goal" in html
    # eeehoc-style table: to score / to allow × season / last 5, with the league rank per cell.
    assert "function boxRateCellHtml" in js and "function boxRateTone" in js
    assert "box_per_goal_against" in js and "recent_box_per_goal_against" in js
    assert "`${spec.key}_rank`" in js
    assert "par_box_per_goal" in js and "box_rank_n" in js
    assert ">To score<" in js and ">To allow<" in js
    assert 'class="mc-box-rank"' in js
    assert ".mc-box-grid" in css and ".mc-box-cell.up" in css and ".mc-box-cell.down" in css and ".mc-box-rank" in css
    assert "to allow" in html and "#rank in the league" in html
    assert 'data-e2e-for="' in js
    assert "e2e-rail" in js and "e2e-link" in js
    assert ".mc-e2e" in css
    assert ".e2e-link" in css and ".e2e-rail" in css
    assert "mc-e2e svg" in js


def test_intensity_scale_pins_league_average_in_the_middle():
    import subprocess

    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    start = js.index("  function intensityYScale")
    end = js.index("  function intensitySvg")
    src = js[start:end]
    script = src + """
const s = intensityYScale({
  series: [{score: 0.9}, {score: 0.7}, {score: 0.4}],
  league: { mean: 0.33 },
});
if (Math.abs(s.center - 0.33) > 1e-9) process.exit(2);
if (Math.abs((s.hi + s.lo) / 2 - s.center) > 1e-9) process.exit(3);
if (s.hi < 0.9 - 1e-9) process.exit(4);
const padT = 12, innerH = 58;
const yMid = intensityYAt(s.center, s, padT, innerH);
const yTop = intensityYAt(s.hi, s, padT, innerH);
const yBot = intensityYAt(s.lo, s, padT, innerH);
if (Math.abs(yMid - (padT + innerH / 2)) > 0.05) process.exit(5);
if (Math.abs(yTop - padT) > 0.05) process.exit(6);
if (Math.abs(yBot - (padT + innerH)) > 0.05) process.exit(7);
const quiet = intensityYScale({ series: [{score: 0.34}, {score: 0.32}], league: { mean: 0.33 } });
if (quiet.span < 0.18) process.exit(8);
const yQuiet = intensityYAt(0.33, quiet, padT, innerH);
if (Math.abs(yQuiet - (padT + innerH / 2)) > 0.05) process.exit(9);
"""
    subprocess.run(["node", "-e", script], check=True)


def test_possession_spells_colour_each_half_by_who_has_the_ball():
    from eeesoc.live import _build_possession_spells

    touches = [
        (2.0, "home", "1h"),
        (3.0, "home", "1h"),
        (10.0, "away", "1h"),
        (10.02, "home", "1h"),  # one-second wobble collapses into the away spell
        (10.03, "away", "1h"),
        (20.0, "home", "1h"),
        (46.5, "away", "2h"),
        (60.0, "home", "2h"),
    ]
    live = _build_possession_spells(touches, now_minute=70)
    h1 = live["1h"]
    assert h1["from"] == 0.0 and h1["to"] == 45.0 and h1["now"] == 45.0
    assert [(s["from"], s["to"], s["side"]) for s in h1["spells"]] == [
        (2.0, 10.0, "home"),
        (10.0, 20.0, "away"),
        (20.0, 45.0, "home"),
    ]
    assert h1["flips"] == 2
    assert h1["minutes"] == {"home": 33.0, "away": 10.0}
    assert h1["share"]["home"] == round(33 / 43, 3)
    h2 = live["2h"]
    assert h2["now"] == 70.0
    assert [(s["from"], s["to"], s["side"]) for s in h2["spells"]] == [
        (46.5, 60.0, "away"),
        (60.0, 70.0, "home"),
    ]

    early = _build_possession_spells(touches[:3], now_minute=12)
    assert early["1h"]["now"] == 12.0
    assert early["1h"]["spells"][-1] == {"from": 10.0, "to": 12.0, "side": "away"}
    assert early["2h"]["spells"] == []

    done = _build_possession_spells(touches, now_minute=90, final=True)
    assert done["2h"]["spells"][-1]["to"] == 90.0


def test_intensity_counts_end_to_end_not_slow_buildup():
    from eeesoc.live import _build_intensity, _intensity_swings, intensity_score

    ping = [
        (10.00, 12.0, 50.0),
        (10.20, 88.0, 50.0),
        (10.40, 14.0, 50.0),
        (10.60, 90.0, 50.0),
    ]
    assert _intensity_swings(ping) == [10.20, 10.40, 10.60]
    hot = _build_intensity(ping, now_minute=12)
    assert hot["swings_total"] == 3
    assert hot["swings"] == 3
    assert hot["label"] in {"busy", "end to end"}
    assert hot["score"] >= 0.45
    assert hot["series"][10]["swings"] == 3
    assert hot["ball_km_total"] > 0.2
    assert hot["league"]["source"] == "prior"

    crawl = [(10.0, 12.0, 50.0), (11.2, 88.0, 50.0)]
    assert _intensity_swings(crawl) == []
    cold = _build_intensity(crawl, now_minute=12)
    assert cold["swings_total"] == 0
    assert cold["score"] < hot["score"]
    assert intensity_score(3, 0.25, 4) > intensity_score(0, 0.08, 2)


def test_timeline_payload_includes_intensity_from_coordinates():
    from eeesoc.live import build_event_timeline, clear_timeline_cache

    clear_timeline_cache()
    items = []
    for i, x in enumerate((12, 88, 14, 90, 16, 86)):
        items.append(
            {
                "type": {"type": "pass"},
                "clock": {"displayValue": f"{20 + i}'", "value": (20 + i) * 12},
                "team": {"$ref": f".../teams/{1 if i % 2 == 0 else 2}"},
                "fieldPositionX": float(x if i % 2 == 0 else 100 - x),
                "fieldPositionY": 50.0,
            }
        )
    tl = build_event_timeline(
        "usa.1",
        "88",
        home="Whitecaps",
        away="Austin",
        home_id="1",
        away_id="2",
        clock="26'",
        fetcher=lambda url: {"pageCount": 1, "items": items},
        use_cache=False,
    )
    block = tl["intensity"]
    assert block["swings_total"] >= 3
    assert block["to_minute"] >= 26
    assert block["series"][-1]["score"] == block["score"] or block["series"]
    assert block["ball_km_total"] > 0


def test_box_touch_counts_once_until_the_other_half():
    from eeesoc.live import _build_end_to_end, _clock_from_minute

    assert _clock_from_minute(10.0) == "10'"
    assert _clock_from_minute(10.15) == "10'09"

    pts = [
        (10.00, 90.0, 50.0, "home", "1h"),  # right box — counts
        (10.20, 92.0, 50.0, "home", "1h"),  # still in that box
        (10.40, 70.0, 50.0, "away", "1h"),  # out of the box, still the same half
        (10.50, 88.0, 50.0, "away", "1h"),  # back in — still no
        (10.60, 90.0, 10.0, "home", "1h"),  # in the end, but wide of the box
        (11.00, 40.0, 50.0, "home", "1h"),  # other half, not a box — rearms the right box
        (12.00, 91.0, 50.0, "home", "1h"),  # back in the right box — counts again
        (12.20, 10.0, 50.0, "away", "1h"),  # other box — counts for away
        (12.30, 12.0, 50.0, "away", "1h"),  # still in the left box
        (12.40, 90.0, 50.0, "home", "1h"),  # other box again — home, right
        (44.00, 90.0, 50.0, "home", "1h"),  # same box, never left that half
        (46.00, 90.0, 50.0, "home", "2h"),  # new half — counts again
    ]
    block = _build_end_to_end(pts, now_minute=46)
    home = [p for p in block["home"] if p["minute"]]
    away = [p for p in block["away"] if p["minute"]]
    assert [(p["minute"], p["box"], p["cumulative"]) for p in home] == [
        (10.0, "R", 1),
        (12.0, "R", 2),
        (12.4, "R", 3),
        (46.0, "R", 4),
    ]
    assert [(p["minute"], p["box"], p["cumulative"]) for p in away] == [(12.2, "L", 1)]
    assert block["home_total"] == 4
    assert block["away_total"] == 1
    assert [p["half"] for p in home] == ["1h", "1h", "1h", "2h"]
    assert away[0]["half"] == "1h"
    assert "seconds" not in home[0]
    assert block["to_minute"] == 46


def test_box_touch_ignores_a_team_in_its_own_box():
    from eeesoc.live import _build_end_to_end

    pts = [
        (5.0, 90.0, 50.0, "away", "1h"),  # away in their own box
        (5.5, 88.0, 50.0, "home", "1h"),  # home in the away box — still counts
        (9.0, 10.0, 50.0, "home", "1h"),  # home in their own box
        (9.2, 12.0, 50.0, "away", "1h"),  # away in the home box
        (9.4, 11.0, 50.0, "home", "1h"),  # home still in their own box
    ]
    block = _build_end_to_end(pts, now_minute=12)
    home = [p for p in block["home"] if p["minute"]]
    away = [p for p in block["away"] if p["minute"]]
    assert [(p["minute"], p["box"]) for p in home] == [(5.5, "R")]
    assert [(p["minute"], p["box"]) for p in away] == [(9.2, "L")]


def test_box_touch_ignores_play_outside_the_box():
    from eeesoc.live import _build_end_to_end

    pts = [
        (8.00, 25.0, 50.0, "home", "1h"),  # defensive third, not the box
        (8.40, 90.0, 50.0, "home", "1h"),  # right box
    ]
    block = _build_end_to_end(pts, now_minute=12)
    home = [p for p in block["home"] if p["minute"]]
    assert block["home_total"] == 1
    assert home[0]["box"] == "R"
    assert home[0]["minute"] == 8.4


def test_timeline_payload_includes_end_to_end_from_coordinates():
    from eeesoc.live import build_event_timeline, clear_timeline_cache

    clear_timeline_cache()
    items = [
        {
            "type": {"type": "pass"},
            "clock": {"displayValue": "10'", "value": 10 * 60},
            "period": {"number": 1},
            "team": {"$ref": ".../teams/1"},
            "fieldPositionX": 10.0,
            "fieldPositionY": 50.0,
        },
        {
            "type": {"type": "pass"},
            "clock": {"displayValue": "10'", "value": 10 * 60 + 9},
            "period": {"number": 1},
            "team": {"$ref": ".../teams/1"},
            "fieldPositionX": 90.0,
            "fieldPositionY": 50.0,
        },
        {
            "type": {"type": "shot-on-target"},
            "clock": {"displayValue": "20'", "value": 20 * 60},
            "period": {"number": 1},
            "team": {"$ref": ".../teams/2"},
            "fieldPositionX": 12.0,
            "fieldPositionY": 50.0,
        },
        {
            "type": {"type": "pass"},
            "clock": {"displayValue": "20'", "value": 20 * 60 + 18},
            "period": {"number": 1},
            "team": {"$ref": ".../teams/2"},
            "fieldPositionX": 88.0,
            "fieldPositionY": 50.0,
        },
    ]
    tl = build_event_timeline(
        "eng.1",
        "e2e-1",
        home="Arsenal",
        away="Chelsea",
        home_id="1",
        away_id="2",
        clock="21'",
        fetcher=lambda url: {"pageCount": 1, "items": items},
        use_cache=False,
    )
    block = tl["end_to_end"]
    home = [p for p in block["home"] if p["minute"]]
    away = [p for p in block["away"] if p["minute"]]
    # Home's first touch is in their own box, so it is left off. The next
    # home touch is in the away box. Away's touch in their own box is left
    # off; the following away touch is in the home box.
    assert [(p["minute"], p["box"]) for p in home] == [(10.15, "R")]
    assert [(p["minute"], p["box"]) for p in away] == [(20.3, "L")]
    assert block["home_total"] == 1
    assert block["away_total"] == 1


def test_timeline_payload_includes_pressure():
    from eeesoc.live import build_event_timeline, clear_timeline_cache

    clear_timeline_cache()
    items = []
    for i in range(30):
        items.append(
            {
                "type": {"type": "pass"},
                "clock": {"displayValue": f"{61 + i // 2}'"},
                "team": {"$ref": ".../teams/2"},
                "fieldPositionX": 88.0,
                "fieldPositionY": 50.0,
            }
        )
    for i in range(10):
        items.append(
            {
                "type": {"type": "pass"},
                "clock": {"displayValue": f"{60 + i}'"},
                "team": {"$ref": ".../teams/1"},
                "fieldPositionX": 30.0,
                "fieldPositionY": 50.0,
            }
        )
    tl = build_event_timeline(
        "ita.1",
        "9",
        home="Udinese",
        away="Lazio",
        home_id="1",
        away_id="2",
        clock="75'",
        fetcher=lambda url: {"pageCount": 1, "items": items},
        use_cache=False,
    )
    p = tl["pressure"]
    assert p["to_minute"] == 75
    assert p["leader"] == "away"
    assert p["away"]["final_third"] == 30
    assert p["home"]["final_third"] == 0
    assert p["series"][-1]["leader"] == "away"
    assert p["series"][-1]["minute"] == 75
    assert len(p["series"]) == 75


def test_own_goal_is_not_a_regular_goal_tick():
    """ESPN own-goal plays must not render as the green goal marker."""
    from eeesoc.live import (
        _event_kind,
        _is_own_goal,
        _normalize_play_type,
        _side_for_own_goal,
        build_event_timeline,
        build_live_situation,
        build_pitch_track,
        clear_situation_cache,
        clear_timeline_cache,
        clear_track_cache,
    )

    assert _is_own_goal("own-goal", {"ownGoal": True})
    assert _is_own_goal("goal---own-goal")
    assert _normalize_play_type("goal---own-goal") == "own-goal"
    assert _normalize_play_type("own-goal") == "own-goal"
    assert _event_kind("own-goal", scoring=True) == "own_goal"
    assert _event_kind("goal", scoring=True) == "goal"

    # ESPN team $ref is the benefiting side (Bournemouth), not the scorer.
    og_play = {
        "type": {"id": "97", "text": "Own Goal", "type": "own-goal"},
        "ownGoal": True,
        "scoringPlay": True,
        "shortText": "Malick Thiaw Own Goal",
        "text": "Own Goal by Malick Thiaw, Newcastle United. Newcastle United 0, Bournemouth 2.",
        "clock": {"displayValue": "35'"},
        "team": {"$ref": ".../teams/349"},
        "fieldPositionX": 95.8,
        "fieldPositionY": 56.7,
    }
    assert (
        _side_for_own_goal(
            "349",
            home_id="361",
            away_id="349",
            home="Newcastle United",
            away="Bournemouth",
            play=og_play,
        )
        == "away"
    )
    # Without a team id, "Own Goal by X, Newcastle United" is the conceding club.
    assert (
        _side_for_own_goal(
            None,
            home_id="361",
            away_id="349",
            home="Newcastle United",
            away="Bournemouth",
            play=og_play,
        )
        == "away"
    )

    clear_timeline_cache()
    plays = {
        "pageCount": 1,
        "items": [
            {
                "type": {"type": "goal"},
                "scoringPlay": True,
                "ownGoal": False,
                "shortText": "Marcus Tavernier Goal",
                "text": "Marcus Tavernier (Bournemouth) Goal at 12'",
                "clock": {"displayValue": "12'"},
                "team": {"$ref": ".../teams/349"},
            },
            og_play,
            {
                "type": {"type": "shot-on-target"},
                "shortText": "Home SOT",
                "clock": {"displayValue": "20'"},
                "team": {"$ref": ".../teams/361"},
            },
        ],
    }
    tl = build_event_timeline(
        "eng.1",
        "401879286",
        home="Newcastle United",
        away="Bournemouth",
        home_id="361",
        away_id="349",
        clock="40'",
        home_score=0,
        away_score=2,
        fetcher=lambda url: plays,
        use_cache=False,
    )
    kinds = [e["kind"] for e in tl["events"]]
    assert kinds == ["goal", "shot_on", "own_goal"]
    og = next(e for e in tl["events"] if e["kind"] == "own_goal")
    assert og["team"] == "away"
    assert og["type"] == "own-goal"
    assert tl["counts"]["goal"] == 1
    assert tl["counts"]["own_goal"] == 1
    assert tl["counts"]["away_goal"] == 1
    assert tl["counts"]["away_own_goal"] == 1
    assert tl["counts"]["home_goal"] == 0
    assert tl["play_away_score"] == 2
    assert tl["away_score"] == 2
    # Own goals are not shots / SOT for either side
    assert tl["counts"]["home_shot_on"] == 1
    assert tl["counts"]["away_shot_on"] == 0

    clear_situation_cache()
    sit = build_live_situation(
        "eng.1",
        "401879286",
        home="Newcastle United",
        away="Bournemouth",
        home_score=0,
        away_score=2,
        clock="40'",
        home_id="361",
        away_id="349",
        fetcher=lambda url: plays,
        use_cache=False,
    )
    assert sit["snapshot"]["away_goals"] == 2
    assert sit["snapshot"]["home_goals"] == 0
    assert sit["goals"][1]["own_goal"] is True
    assert sit["goals"][1]["team"] == "away"
    assert sit["snapshot"]["away_sot"] == 1  # Tavernier goal only; OG is not SOT
    assert sit["snapshot"]["away_shots"] == 1

    clear_track_cache()
    track = build_pitch_track(
        "eng.1",
        "401879286",
        home="Newcastle United",
        away="Bournemouth",
        fetcher=lambda url: plays,
        use_cache=False,
    )
    assert track["counts"]["goals"] == 2
    assert any(s.get("own_goal") for s in track["shots"])
    assert any(s.get("type") == "own-goal" for s in track["shots"])

    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    assert 'ev.kind === "own_goal"' in js
    assert "tl-og" in js
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    assert "Own goal" in html


def test_typed_goal_with_own_goal_copy_is_not_a_green_tick():
    """Some feeds send type=goal plus 'Own Goal' text — still an OG, not a goal tick."""
    from eeesoc.live import build_event_timeline, clear_timeline_cache

    clear_timeline_cache()
    plays = {
        "pageCount": 1,
        "items": [
            {
                "type": {"type": "goal"},
                "scoringPlay": True,
                "shortText": "João Pedro Own Goal",
                "text": "Own Goal by João Pedro, Chelsea. Chelsea 3, Brighton and Hove Albion 2.",
                "clock": {"displayValue": "71'"},
                "team": {"$ref": ".../teams/331"},
            }
        ],
    }
    tl = build_event_timeline(
        "eng.1",
        "2",
        home="Chelsea",
        away="Brighton and Hove Albion",
        home_id="363",
        away_id="331",
        clock="75'",
        home_score=3,
        away_score=2,
        fetcher=lambda url: plays,
        use_cache=False,
    )
    assert [e["kind"] for e in tl["events"]] == ["own_goal"]
    assert tl["events"][0]["team"] == "away"
    assert tl["counts"]["goal"] == 0
    assert tl["play_away_score"] == 1


def test_bulletin_lists_scorers_and_substitutions():
    from eeesoc.live import (
        _player_name_from_goal,
        _sub_players,
        build_event_timeline,
        clear_timeline_cache,
    )

    assert (
        _player_name_from_goal(
            {
                "shortText": "Bryan Mbeumo Goal",
                "text": "Goal! Everton 0, Manchester United 1. Bryan Mbeumo (Manchester United) left footed shot.",
            }
        )
        == "Bryan Mbeumo"
    )
    assert (
        _player_name_from_goal(
            {"shortText": "Serhou Guirassy Penalty - Scored", "text": ""},
        )
        == "Serhou Guirassy"
    )
    assert (
        _player_name_from_goal(
            {
                "shortText": "Renato Veiga Own Goal",
                "text": "Own Goal by Renato Veiga, Villarreal. Borussia Dortmund 1, Villarreal 0.",
            },
            own=True,
        )
        == "Renato Veiga"
    )
    assert _sub_players(
        {
            "shortText": "Jack Grealish Substitution",
            "text": "Substitution, Everton. Jack Grealish replaces Brennan Johnson.",
        }
    ) == ("Jack Grealish", "Brennan Johnson")
    assert _sub_players(
        {
            "shortText": "Ainsley Maitland-Niles Substitution",
            "text": "Substitution, Everton. Ainsley Maitland-Niles replaces James Garner because of an injury.",
        }
    ) == ("Ainsley Maitland-Niles", "James Garner")

    clear_timeline_cache()
    plays = {
        "pageCount": 1,
        "items": [
            {
                "type": {"type": "goal"},
                "scoringPlay": True,
                "shortText": "Bryan Mbeumo Goal",
                "text": "Goal! Everton 0, Manchester United 1. Bryan Mbeumo (Manchester United) left footed shot.",
                "clock": {"displayValue": "46'", "value": 2760.0},
                "team": {"$ref": ".../teams/360"},
            },
            {
                "type": {"type": "substitution"},
                "substitution": True,
                "shortText": "Jack Grealish Substitution",
                "text": "Substitution, Everton. Jack Grealish replaces Brennan Johnson.",
                "clock": {"displayValue": "66'", "value": 3960.0},
                "team": {"$ref": ".../teams/368"},
            },
            {
                "type": {"type": "goal---header"},
                "scoringPlay": True,
                "shortText": "Benjamin Sesko Goal - Header",
                "text": "Goal! Everton 1, Manchester United 2. Benjamin Sesko (Manchester United) header.",
                "clock": {"displayValue": "88'", "value": 5280.0},
                "team": {"$ref": ".../teams/360"},
            },
            {
                "type": {"type": "penalty---scored"},
                "scoringPlay": True,
                "shortText": "Serhou Guirassy Penalty - Scored",
                "text": "Goal! Home 1, Away 0. Serhou Guirassy (Everton) converts the penalty.",
                "clock": {"displayValue": "85'", "value": 5100.0},
                "team": {"$ref": ".../teams/368"},
            },
        ],
    }
    tl = build_event_timeline(
        "eng.1",
        "401879291",
        home="Everton",
        away="Manchester United",
        home_id="368",
        away_id="360",
        clock="90'",
        home_score=1,
        away_score=2,
        fetcher=lambda url: plays,
        use_cache=False,
    )
    kinds = [e["kind"] for e in tl["bulletin"]]
    assert kinds == ["goal", "sub", "goal", "goal"]
    # 90'+1 before 90'+6 even if ESPN elapsed is messy
    late = build_event_timeline(
        "eng.1",
        "late",
        home="Everton",
        away="Manchester United",
        home_id="368",
        away_id="360",
        clock="FT",
        fetcher=lambda url: {
            "pageCount": 1,
            "items": [
                {
                    "type": {"type": "goal"},
                    "scoringPlay": True,
                    "shortText": "Late Goal",
                    "text": "Goal! Everton 2, Manchester United 2. Ainsley Maitland-Niles (Everton) shot.",
                    "clock": {"displayValue": "90'+6'", "value": 5400.0},
                    "team": {"$ref": ".../teams/368"},
                },
                {
                    "type": {"type": "substitution"},
                    "substitution": True,
                    "shortText": "Noussair Mazraoui Substitution",
                    "text": "Substitution, Manchester United. Noussair Mazraoui replaces Luke Shaw.",
                    "clock": {"displayValue": "90'+1'", "value": 5460.0},
                    "team": {"$ref": ".../teams/360"},
                },
            ],
        },
        use_cache=False,
    )
    assert [e["clock"] for e in late["bulletin"]] == ["90'+1'", "90'+6'"]
    by_clock = {e["clock"]: e for e in tl["bulletin"]}
    assert by_clock["46'"]["player"] == "Bryan Mbeumo"
    assert by_clock["46'"]["team"] == "away"
    assert by_clock["66'"]["kind"] == "sub"
    assert by_clock["66'"]["player_on"] == "Jack Grealish"
    assert by_clock["66'"]["player_off"] == "Brennan Johnson"
    assert by_clock["66'"]["team"] == "home"
    assert by_clock["88'"]["player"] == "Benjamin Sesko"
    assert by_clock["85'"]["player"] == "Serhou Guirassy"
    assert by_clock["85'"]["penalty"] is True
    assert by_clock["85'"]["team"] == "home"
    # Subs stay off the shot/goal strip
    assert "sub" not in [e["kind"] for e in tl["events"]]
    assert tl["events"][0]["player"] == "Bryan Mbeumo"

    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    assert "function chicletBulletinHtml" in js
    assert "data-bulletin-for" in js
    assert 'r.kind === "red"' in js
    assert "function chicletRedHtml" in js
    assert "function applyChicletReds" in js


def test_bulletin_lists_red_cards():
    from eeesoc.live import (
        _is_red_card,
        _player_name_from_card,
        build_event_timeline,
        clear_timeline_cache,
    )

    assert _is_red_card("red-card")
    assert _is_red_card("yellow-red-card")
    assert _is_red_card(
        "yellow-card",
        {"shortText": "Player Second Yellow Card", "text": "shown a second yellow card"},
    )
    assert not _is_red_card("yellow-card", {"shortText": "Player Yellow Card", "text": "is shown a yellow card."})
    assert (
        _player_name_from_card(
            {
                "shortText": "Willian José Red Card",
                "text": "Willian José (Bahia) is shown a red card.",
                "athletesInvolved": [{"displayName": "Willian José", "shortName": "Willian José"}],
            }
        )
        == "Willian José"
    )

    clear_timeline_cache()
    plays = {
        "pageCount": 1,
        "items": [
            {
                "type": {"type": "goal"},
                "scoringPlay": True,
                "shortText": "Home Goal",
                "text": "Goal! Home 1, Away 0. Alpha (Home) shot.",
                "clock": {"displayValue": "12'", "value": 720.0},
                "team": {"$ref": ".../teams/1"},
            },
            {
                "type": {"type": "red-card"},
                "shortText": "Willian José Red Card",
                "text": "Willian José (Away) is shown a red card.",
                "clock": {"displayValue": "34'", "value": 2040.0},
                "team": {"$ref": ".../teams/2"},
                "athletesInvolved": [{"displayName": "Willian José"}],
            },
            {
                "type": {"type": "yellow-red-card"},
                "shortText": "Beta Second Yellow Card",
                "text": "Beta (Home) is shown a second yellow card.",
                "clock": {"displayValue": "71'", "value": 4260.0},
                "team": {"$ref": ".../teams/1"},
            },
        ],
    }
    tl = build_event_timeline(
        "bra.1",
        "reds",
        home="Home",
        away="Away",
        home_id="1",
        away_id="2",
        clock="72'",
        home_score=1,
        away_score=0,
        fetcher=lambda url: plays,
        use_cache=False,
    )
    reds = [e for e in tl["bulletin"] if e["kind"] == "red"]
    assert [(e["clock"], e["player"], e["team"], e["second_yellow"]) for e in reds] == [
        ("34'", "Willian José", "away", False),
        ("71'", "Beta", "home", True),
    ]
    assert tl["red_cards"] == [
        {"minute": 34, "clock": "34'", "team": "away", "player": "Willian José", "second_yellow": False, "text": "Willian José Red Card"},
        {"minute": 71, "clock": "71'", "team": "home", "player": "Beta", "second_yellow": True, "text": "Beta Second Yellow Card"},
    ]
    assert "red" not in [e["kind"] for e in tl["events"]]


def test_shot_on_target_grades_a_good_save_against_a_routine_one():
    from eeesoc.live import GOOD_SAVE_XG, build_event_timeline, clear_timeline_cache, save_grade

    assert GOOD_SAVE_XG == 0.15
    assert save_grade(0.203) == "good"
    assert save_grade(0.15) == "good"
    assert save_grade(0.149) == "routine"
    assert save_grade(None) == "routine"

    clear_timeline_cache()
    plays = {
        "pageCount": 1,
        "items": [
            {
                "type": {"type": "shot-on-target"},
                "shortText": "Bruno Damiani Shot On Target",
                "text": "Attempt saved. Bruno Damiani (Philadelphia Union) left footed shot from the left side of the six yard box is saved in the centre of the goal by Matt Turner (New England Revolution).",
                "clock": {"displayValue": "46'"},
                "expectedGoals": 0.203,
                "team": {"$ref": ".../teams/1"},
            },
            {
                "type": {"type": "shot-on-target"},
                "shortText": "Cavan Sullivan Shot On Target",
                "text": "Attempt saved. Cavan Sullivan (Philadelphia Union) left footed shot from outside the box is saved in the bottom left corner by Matt Turner (New England Revolution).",
                "clock": {"displayValue": "60'"},
                "expectedGoals": 0.017,
                "team": {"$ref": ".../teams/1"},
            },
            {
                "type": {"type": "goal"},
                "scoringPlay": True,
                "text": "Goal! Home 1, Away 0.",
                "clock": {"displayValue": "86'"},
                "expectedGoals": 0.79,
                "team": {"$ref": ".../teams/1"},
            },
        ],
    }
    tl = build_event_timeline(
        "usa.1",
        "saves",
        home="Philadelphia Union",
        away="New England Revolution",
        home_id="1",
        away_id="2",
        clock="FT",
        fetcher=lambda url: plays,
        use_cache=False,
    )
    saved = [e for e in tl["events"] if e["kind"] == "shot_on"]
    assert [(e["clock"], e["save"], e["keeper"], e["where"], e["xg"]) for e in saved] == [
        ("46'", "good", "Matt Turner", "centre of the goal", 0.203),
        ("60'", "routine", "Matt Turner", "bottom left corner", 0.017),
    ]
    assert [e["kind"] for e in tl["events"] if e["kind"] == "goal"] == ["goal"]


def test_xg_chart_marks_a_red_card_and_reads_saves():
    import os
    import subprocess
    import tempfile

    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    assert ".xg-red line" in css and ".tl-save-good circle" in css and ".mc-sot-read" in css
    assert "function xgRedMarks" in js and "function shotSaveGrade" in js and "function sotReadHtml" in js

    script = (
        "function shortName(name) { return String(name || '').split(' ').slice(-1)[0]; }\n"
        "const state = {};\n"
        + js[js.index("  function escapeHtml(s)") : js.index("  // Club-type tags and articles")]
        + js[js.index("  function liveElapsedSeconds(tl)") : js.index("  function endToEndGap(minutes)")]
        + r"""
const tl = {
  minute: 90, elapsed_seconds: 5400, frozen: true, max_minute: 90,
  home: "Philadelphia Union", away: "New England Revolution",
  xg: { home: [{minute:0,xg:0,cumulative:0},{minute:46,xg:0.203,cumulative:0.203}], away: [], home_total: 0.203, away_total: 0 },
  red_cards: [{ minute: 34, clock: "34'", team: "away", player: "Willian José", second_yellow: false, text: "Willian José Red Card" }],
  events: [
    { minute: 46, kind: "shot_on", team: "home", xg: 0.203, save: "good", keeper: "Matt Turner", where: "centre of the goal", clock: "46'", text: "saved" },
    { minute: 60, kind: "shot_on", team: "home", xg: 0.017, save: "routine", keeper: "Matt Turner", where: "bottom left corner", clock: "60'", text: "saved" },
  ],
};
const chart = xgSvg(tl);
if (!chart.includes('class="xg-red away"')) process.exit(2);
if (!chart.includes(">RED</text>")) process.exit(3);
if (!chart.includes("Willian José")) process.exit(4);
if (!chart.includes("Matt Turner 1 good · 1 routine · 0.22 xG kept out")) process.exit(5);
const strip = timelineSvg(tl);
if (!strip.includes('class="tl-sot tl-save-good"')) process.exit(6);
if (!strip.includes('class="tl-sot tl-save-routine"')) process.exit(7);
if (!strip.includes("good save")) process.exit(8);
if (!strip.includes("routine save")) process.exit(9);
"""
    )
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as fh:
        fh.write(script)
        name = fh.name
    try:
        proc = subprocess.run(["node", name], capture_output=True, text=True, env={**os.environ, "TZ": "UTC"})
    finally:
        os.unlink(name)
    assert proc.returncode == 0, proc.stderr or proc.stdout


def test_goal_ruled_out_by_var_marks_the_strip_without_counting():
    """ESPN deletes the goal play and files 'Deleted After Review' + a 'VAR Decision: No Goal' echo.

    The strip gets one ``disallowed`` event (scorer, clock), the bulletin a row,
    the score and goal counts nothing.
    """
    from eeesoc.live import _is_disallowed_goal, _player_name_from_disallowed, build_event_timeline, clear_timeline_cache

    deleted = {
        "type": {"id": "175", "text": "Deleted After Review", "type": "deleted-after-review"},
        "shortText": "Morten Hjulmand Deleted After Re",
        "text": "GOAL OVERTURNED BY VAR: Morten Hjulmand (Atletico Madrid) scores but the goal is ruled out after a VAR review.",
        "clock": {"displayValue": "16'", "value": 960.0},
        "period": {"number": 1},
        "scoringPlay": False,
        "team": {"$ref": ".../teams/1068"},
    }
    echo = {
        "type": {"id": "172", "text": "VAR - Referee decision cancelled", "type": "var---referee-decision-cancelled"},
        "shortText": "Morten Hjulmand VAR - Referee de",
        "text": "VAR Decision: No Goal Levante 0-0 Atletico Madrid.",
        "clock": {"displayValue": "17'", "value": 1020.0},
        "period": {"number": 1},
        "team": {"$ref": ".../teams/1068"},
    }
    assert _is_disallowed_goal("deleted-after-review", deleted)
    assert _is_disallowed_goal("var---referee-decision-cancelled", echo)
    assert not _is_disallowed_goal("var---referee-decision-cancelled", {"text": "VAR Decision: Penalty Levante."})
    assert not _is_disallowed_goal("goal", {"text": "Goal! No goal was ever sweeter."})  # not a review play
    assert _player_name_from_disallowed(deleted) == "Morten Hjulmand"
    assert _player_name_from_disallowed(echo) == "Morten Hjulmand"

    clear_timeline_cache()
    plays = {
        "pageCount": 1,
        "items": [
            {"type": {"type": "shot-off-target"}, "shortText": "Shot", "clock": {"displayValue": "5'", "value": 300.0}, "team": {"$ref": ".../teams/1538"}},
            deleted,
            echo,
            {
                "type": {"type": "goal"},
                "scoringPlay": True,
                "shortText": "Alejandro Grimaldo Goal",
                "text": "Goal! Levante 0, Atletico Madrid 1. Alejandro Grimaldo (Atletico Madrid) left footed shot.",
                "clock": {"displayValue": "36'", "value": 2160.0},
                "period": {"number": 1},
                "team": {"$ref": ".../teams/1068"},
            },
        ],
    }
    tl = build_event_timeline(
        "esp.1", "var1", home="Levante", away="Atlético Madrid", home_id="1538", away_id="1068",
        clock="40'", home_score=0, away_score=1, fetcher=lambda url: plays, use_cache=False,
    )
    marks = [e for e in tl["events"] if e["kind"] == "disallowed"]
    assert [(e["minute"], e["team"], e["player"], e["clock"], e["period"]) for e in marks] == [(16, "away", "Morten Hjulmand", "16'", 1)]
    assert marks[0]["text"].startswith("GOAL OVERTURNED BY VAR")
    assert "category" not in marks[0]
    assert [(b["clock"], b["kind"], b["player"]) for b in tl["bulletin"]] == [("16'", "disallowed", "Morten Hjulmand"), ("36'", "goal", "Alejandro Grimaldo")]
    assert tl["counts"]["away_goal"] == 1 and tl["counts"]["goal"] == 1 and tl["counts"]["disallowed"] == 1
    assert tl["home_score"] == 0 and tl["away_score"] == 1
    assert tl["counts_by_half"]["1h"]["away_goal"] == 1


def test_disallowed_goal_renders_as_a_crossed_out_post_and_bulletin_row():
    import os
    import subprocess
    import tempfile

    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    assert ".tl-var line" in css and ".tl-var-label" in css and ".mc-bl-row.disallowed" in css and ".tl-mark.tl-var" in css
    assert '<i class="tl-mark tl-var"></i> Goal ruled out (VAR)' in html

    script = (
        "const state = {};\n"
        + js[js.index("  function escapeHtml(s)") : js.index("  // Club-type tags and articles")]
        + js[js.index("  // —— Goal categories ——") : js.index("  // Clinical power — goals per 100 xG")]
        + js[js.index("  function liveElapsedSeconds(tl)") : js.index("  function xgSeriesPath(series, xAt, yAt, nowM)")]
        + r"""
const tl = {
  minute: 40, elapsed_seconds: 2400, frozen: true, max_minute: 90,
  events: [
    { minute: 16, kind: "disallowed", team: "away", player: "Morten Hjulmand", clock: "16'", text: "GOAL OVERTURNED BY VAR: Morten Hjulmand (Atletico Madrid) scores but the goal is ruled out after a VAR review." },
    { minute: 36, kind: "goal", team: "away", player: "Alejandro Grimaldo", clock: "36'", xg: 0.11, category: "mistake", reason: "miscontrol" },
  ],
  bulletin: [
    { minute: 16, kind: "disallowed", team: "away", player: "Morten Hjulmand", clock: "16'", text: "GOAL OVERTURNED BY VAR: Morten Hjulmand (Atletico Madrid) scores but the goal is ruled out after a VAR review." },
    { minute: 36, kind: "goal", team: "away", player: "Alejandro Grimaldo", clock: "36'", category: "mistake", reason: "miscontrol" },
  ],
};
const svg = timelineSvg(tl);
// One hollow dashed post below the axis (away) at 16', crossed at the ball, labelled VAR; the real goal keeps its mark.
const x16 = (10 + (16 / 90) * 300).toFixed(1);
if (!svg.includes(`<g class="tl-var"><title>16' goal ruled out by VAR · Morten Hjulmand — GOAL OVERTURNED BY VAR`)) process.exit(2);
if (!svg.includes(`<line x1="${x16}" y1="34" x2="${x16}" y2="56"/><circle cx="${x16}" cy="45" r="4"/><path d="M`)) process.exit(3);
if (!svg.includes(`class="tl-var-label" text-anchor="middle">VAR</text>`)) process.exit(4);
if ((svg.match(/<g class="tl-goal">/g) || []).length !== 1) process.exit(5);
const bl = chicletBulletinHtml(tl, { league_slug: "esp.1" });
if (!bl.includes(`<div class="mc-bl-row disallowed" title="GOAL OVERTURNED BY VAR: Morten Hjulmand (Atletico Madrid) scores but the goal is ruled out after a VAR review."><span class="mc-bl-min">16'</span><span class="mc-bl-who mc-bl-goal"><span class="mc-bl-name"><s>Morten Hjulmand</s></span> <span class="mc-bl-tag var">VAR ✕</span></span></div>`)) process.exit(6);
if (!bl.includes(`<div class="mc-bl-row goal"><span class="mc-bl-min">36'</span>`)) process.exit(7);
"""
    )
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as fh:
        fh.write(script)
        name = fh.name
    try:
        proc = subprocess.run(["node", name], capture_output=True, text=True, env={**os.environ, "TZ": "UTC"})
    finally:
        Path(name).unlink(missing_ok=True)
    assert proc.returncode == 0, proc.stderr or proc.stdout or proc.returncode


def test_penalties_from_plays_pairs_var_check_with_outcome():
    from eeesoc.live import penalties_from_plays

    plays = [
        {
            "type": {"type": "foul"},
            "text": "Foul by Smith in the penalty area.",
            "clock": {"displayValue": "11'"},
            "team": {"$ref": ".../teams/2"},
        },
        {
            "type": {"type": "var---referee-decision-cancelled"},
            "text": "VAR Decision: Penalty Vasco da Gama.",
            "clock": {"displayValue": "13'"},
            "team": {"$ref": ".../teams/1"},
        },
        {
            "type": {"type": "penalty---scored"},
            "text": "Pablo Vegetti (Vasco da Gama) converts the penalty with a right footed shot.",
            "clock": {"displayValue": "17'"},
            "team": {"$ref": ".../teams/1"},
        },
        {
            "type": {"type": "var---referee-decision-cancelled"},
            "text": "VAR Decision: No Penalty Fortaleza.",
            "clock": {"displayValue": "85'"},
            "team": {"$ref": ".../teams/2"},
        },
        {
            "type": {"type": "penalty---scored"},
            "text": "Shootout taker converts the penalty.",
            "clock": {"displayValue": "91'"},
            "shootout": True,
            "team": {"$ref": ".../teams/1"},
        },
    ]
    pens = penalties_from_plays(plays, home_id="1", away_id="2", home="Vasco da Gama", away="Fortaleza")
    assert [(p["phase"], p["minute"], p["outcome"], p["outcome_minute"], p["team"]) for p in pens] == [
        ("check", 13, "scored", 17, "home"),
        ("check", 85, "no_penalty", 85, "away"),
    ]


def test_penalties_from_plays_keeps_var_side_when_goal_copy_names_both_teams():
    from eeesoc.live import penalties_from_plays

    plays = [
        {
            "type": {"type": "var---referee-decision-cancelled"},
            "text": "VAR Decision: Penalty Paris Saint Germain.",
            "clock": {"displayValue": "27'"},
        },
        {
            "type": {"type": "penalty---scored"},
            "scoringPlay": True,
            "text": "Goal! Nice 1, Paris Saint Germain 1. Senny Mayulu (Paris Saint Germain) converts the penalty with a right footed shot.",
            "clock": {"displayValue": "31'"},
        },
        {
            "type": {"type": "var---penalty-not-awarded"},
            "text": "VAR Decision: No Penalty Paris Saint Germain.",
            "clock": {"displayValue": "65'"},
        },
    ]
    pens = penalties_from_plays(
        plays, home_id="1", away_id="2", home="Nice", away="Paris Saint-Germain"
    )
    assert [(p["phase"], p["minute"], p["outcome"], p["outcome_minute"], p["team"]) for p in pens] == [
        ("check", 27, "scored", 31, "away"),
        ("check", 65, "no_penalty", 65, "away"),
    ]


def test_penalties_from_plays_given_then_missed_without_var():
    from eeesoc.live import penalties_from_plays

    plays = [
        {
            "type": {"type": "penalty-conceded"},
            "text": "Penalty conceded by the last defender.",
            "clock": {"displayValue": "40'"},
            "team": {"$ref": ".../teams/2"},
        },
        {
            "type": {"type": "penalty---missed"},
            "text": "Penalty missed! Shot goes wide.",
            "clock": {"displayValue": "41'"},
            "team": {"$ref": ".../teams/1"},
        },
    ]
    pens = penalties_from_plays(plays, home_id="1", away_id="2", home="Home", away="Away")
    assert len(pens) == 1
    assert pens[0]["phase"] == "given"
    assert pens[0]["minute"] == 40
    assert pens[0]["outcome"] == "missed"
    assert pens[0]["outcome_minute"] == 41
    assert pens[0]["team"] == "home"


def test_penalties_from_plays_saved_after_var_and_ignores_box_fouls():
    from eeesoc.live import penalties_from_plays

    plays = [
        {
            "type": {"type": "penalty-conceded"},
            "text": "Penalty conceded by Piero Hincapié (Bayer 04 Leverkusen) with a hand ball in the penalty area.",
            "clock": {"displayValue": "90'+6'"},
            "team": {"$ref": ".../teams/9"},
        },
        {
            "type": {"type": "var---referee-decision-cancelled"},
            "text": "VAR Decision: Penalty Atletico Madrid.",
            "clock": {"displayValue": "90'+7'"},
            "team": {"$ref": ".../teams/8"},
        },
        {
            "type": {"type": "penalty---saved"},
            "text": "Penalty saved! Yannick Carrasco (Atletico Madrid) fails to capitalise on this great opportunity.",
            "clock": {"displayValue": "90'+9'"},
            "team": {"$ref": ".../teams/8"},
        },
    ]
    pens = penalties_from_plays(
        plays, home_id="8", away_id="9", home="Atletico Madrid", away="Bayer 04 Leverkusen"
    )
    assert len(pens) == 1
    pen = pens[0]
    assert pen["phase"] == "check"
    assert pen["minute"] == 90
    assert pen["outcome"] == "saved"
    assert pen["team"] == "home"
    assert pen["clock"] == "90'+7'"
    assert pen["outcome_clock"] == "90'+9'"


def test_timeline_payload_includes_penalties_for_xg_chart():
    from eeesoc.live import build_event_timeline, clear_timeline_cache

    clear_timeline_cache()
    plays = {
        "pageCount": 1,
        "items": [
            {
                "type": {"type": "var---penalty-not-awarded"},
                "text": "VAR Decision: Penalty Ulsan Hyundai.",
                "clock": {"displayValue": "54'"},
                "team": {"$ref": ".../teams/2"},
            },
            {
                "type": {"type": "penalty---scored"},
                "text": "Júnior Negrão (Ulsan Hyundai) converts the penalty.",
                "clock": {"displayValue": "55'"},
                "expectedGoals": 0.79,
                "team": {"$ref": ".../teams/2"},
            },
        ],
    }
    tl = build_event_timeline(
        "afc.champions",
        "586004",
        home="Persepolis",
        away="Ulsan Hyundai",
        home_id="1",
        away_id="2",
        clock="FT",
        fetcher=lambda url: plays,
        use_cache=False,
    )
    assert tl["penalties"] == [
        {
            "phase": "check",
            "minute": 54,
            "clock": "54'",
            "team": "away",
            "outcome": "scored",
            "outcome_minute": 55,
            "outcome_clock": "55'",
            "outcome_text": "Júnior Negrão (Ulsan Hyundai) converts the penalty.",
            "text": "VAR Decision: Penalty Ulsan Hyundai.",
        }
    ]


def test_xg_svg_draws_penalty_check_and_outcome_lines():
    import os
    import subprocess
    import tempfile

    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    assert ".xg-pen-start.check line" in css and ".xg-pen-out line" in css
    assert "penalty is given or VAR is checking" in html

    script = (
        "const state = {};\n"
        + js[js.index("  function escapeHtml(s)") : js.index("  // Club-type tags and articles")]
        + js[js.index("  function liveElapsedSeconds(tl)") : js.index("  function endToEndGap(minutes)")]
        + r"""
const tl = {
  minute: 90, elapsed_seconds: 5400, frozen: true, max_minute: 90,
  xg: { home: [{minute:0,xg:0,cumulative:0},{minute:55,xg:0.79,cumulative:0.79}], away: [], home_total: 0.79, away_total: 0 },
  penalties: [
    { phase: "check", minute: 54, clock: "54'", team: "away", outcome: "scored", outcome_minute: 55, outcome_clock: "55'", text: "VAR Decision: Penalty Ulsan Hyundai.", outcome_text: "converts the penalty" },
    { phase: "given", minute: 72, clock: "72'", team: "home", outcome: "missed", outcome_minute: 73, outcome_clock: "73'", text: "Penalty conceded", outcome_text: "Penalty missed" },
  ],
};
const svg = xgSvg(tl);
if (!svg.includes('class="xg-pen xg-pen-start check away"')) process.exit(2);
if (!svg.includes('>VAR</text>')) process.exit(3);
if (!svg.includes('class="xg-pen xg-pen-out scored away"')) process.exit(4);
if (!svg.includes('>IN</text>')) process.exit(5);
if (!svg.includes("penalty being checked")) process.exit(6);
if (!svg.includes('class="xg-pen xg-pen-start given home"')) process.exit(7);
if (!svg.includes('>PEN</text>')) process.exit(8);
if (!svg.includes('class="xg-pen xg-pen-out missed home"')) process.exit(9);
if (!svg.includes('>MISS</text>')) process.exit(10);
"""
    )
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as fh:
        fh.write(script)
        name = fh.name
    try:
        proc = subprocess.run(["node", name], capture_output=True, text=True, env={**os.environ, "TZ": "UTC"})
    finally:
        Path(name).unlink(missing_ok=True)
    assert proc.returncode == 0, proc.stderr or proc.stdout or proc.returncode


def test_timeline_score_prefers_plays_over_stale_board():
    from eeesoc.live import build_event_timeline, clear_timeline_cache

    clear_timeline_cache()
    plays = {
        "pageCount": 1,
        "items": [
            {
                "type": {"type": "goal"},
                "scoringPlay": True,
                "shortText": "Stuttgart Goal",
                "text": "Undav (Stuttgart) Goal at 12'",
                "clock": {"displayValue": "12'"},
                "team": {"$ref": ".../teams/134"},
            }
        ],
    }
    tl = build_event_timeline(
        "ger.1",
        "1",
        home="Stuttgart",
        away="Cologne",
        home_id="134",
        away_id="122",
        clock="14'",
        home_score=0,
        away_score=0,
        fetcher=lambda url: plays,
        use_cache=False,
    )
    assert tl["counts"]["home_goal"] == 1
    assert tl["board_home_score"] == 0
    assert tl["home_score"] == 1
    assert tl["away_score"] == 0


def test_timeline_now_follows_latest_play_not_stale_board_clock():
    from eeesoc.live import build_event_timeline, clear_timeline_cache

    clear_timeline_cache()
    plays = {
        "pageCount": 1,
        "items": [
            {
                "type": {"type": "shot-off-target"},
                "shortText": "Late shot",
                "clock": {"displayValue": "35'", "value": 2049.0},
                "team": {"$ref": ".../teams/2950"},
            },
            {
                "type": {"type": "corner-awarded"},
                "shortText": "Corner",
                "clock": {"displayValue": "36'", "value": 2133.0},
                "team": {"$ref": ".../teams/2950"},
            },
        ],
    }

    def fake_fetch(url: str):
        return plays

    # Scoreboard chiclet still says 26' while plays already reach 36'
    tl = build_event_timeline(
        "ger.1",
        "401884812",
        home="Mainz",
        away="Paderborn",
        home_id="2950",
        away_id="3307",
        clock="26'",
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert tl["board_minute"] == 26
    assert tl["play_minute"] == 36
    assert tl["minute"] == 36
    assert max(e["minute"] for e in tl["events"]) <= tl["minute"]
    # elapsed follows the freshest play clock (2133s), not the stale board clock
    assert tl["elapsed_seconds"] == 2133
    assert tl["frozen"] is False


def test_timeline_elapsed_prefers_board_clock_seconds_and_freezes_at_ht():
    from eeesoc.live import build_event_timeline, clear_timeline_cache

    clear_timeline_cache()
    plays = {
        "pageCount": 1,
        "items": [
            {
                "type": {"type": "shot-on-target"},
                "shortText": "Early shot",
                "clock": {"displayValue": "12'", "value": 700.0},
                "team": {"$ref": ".../teams/86"},
            }
        ],
    }

    tl = build_event_timeline(
        "esp.1",
        "9",
        home="Real Madrid",
        away="Real Sociedad",
        home_id="86",
        away_id="89",
        clock="45'",
        clock_seconds=2700,
        fetcher=lambda url: plays,
        use_cache=False,
    )
    assert tl["elapsed_seconds"] == 2700

    clear_timeline_cache()
    ht = build_event_timeline(
        "esp.1",
        "9",
        home="Real Madrid",
        away="Real Sociedad",
        home_id="86",
        away_id="89",
        clock="HT",
        fetcher=lambda url: plays,
        use_cache=False,
    )
    assert ht["frozen"] is True


def test_opponent_scored_context_averages():
    from eeesoc.models import GoalEvent, Match
    from eeesoc.similar import opponent_scored_context

    peers = [
        Match(
            match_id="a",
            season="EPL:2024",
            date="01/01/2024",
            home="A",
            away="B",
            home_goals_ft=1,
            away_goals_ft=2,
            home_shots_ft=8,
            away_shots_ft=10,
            home_sot_ft=2,
            away_sot_ft=4,
            goals=[GoalEvent(24, "away"), GoalEvent(55, "home"), GoalEvent(78, "away")],
            home_shots_by_min=[0] + [3] * 90,
            away_shots_by_min=[0] + [5] * 90,
            home_sot_by_min=[0] + [1] * 90,
            away_sot_by_min=[0] + [2] * 90,
        ),
        Match(
            match_id="b",
            season="EPL:2024",
            date="02/01/2024",
            home="C",
            away="D",
            home_goals_ft=0,
            away_goals_ft=1,
            home_shots_ft=6,
            away_shots_ft=9,
            home_sot_ft=1,
            away_sot_ft=3,
            goals=[GoalEvent(22, "away")],
            home_shots_by_min=[0] + [5] * 90,
            away_shots_by_min=[0] + [7] * 90,
            home_sot_by_min=[0] + [2] * 90,
            away_sot_by_min=[0] + [3] * 90,
        ),
    ]
    ctx = opponent_scored_context(peers, goal_minute=24, scored_by="away", window=5)
    assert ctx["count"] == 2
    assert ctx["conceded_by"] == "home"
    assert ctx["avg_my_shots"] == 4.0
    assert ctx["avg_my_sot"] == 1.5
    assert ctx["peers"][0]["conceded_by_name"] == "A"
    assert ctx["peers"][0]["more_goals"] == 2
    assert ctx["peers"][0]["more_goals_2h"] == 2
    assert ctx["peers"][0]["my_2h"] == 1
    assert ctx["peers"][0]["opp_2h"] == 1
    assert ctx["peers"][0]["after_label"] == "55'm · 78'o"
    assert ctx["peers"][0]["second_half_label"] == "55'm · 78'o"
    assert ctx["peers"][1]["more_goals"] == 0
    assert ctx["peers"][1]["second_half_label"] == "no 2H goals"
    assert ctx["avg_more_goals"] == 1.0
    assert ctx["avg_more_goals_2h"] == 1.0
    assert ctx["pct_equalized"] == 0.5
    assert ctx["pct_any_2h_goals"] == 0.5
    assert any(w["bucket"] == "46-60" and w["side"] == "my" for w in ctx["when_2h"])
    assert any(w["bucket"] == "76-90" and w["side"] == "opp" for w in ctx["when_2h"])


def test_half_goals_row_tags_each_side_with_its_own_ht_score():
    """A 2–0 home lead must look up 2–0 for home and 0–2 for away — the label says so."""
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    assert "function ownHtScore" in js
    assert 'side === "home" ? `${hp.htHome}–${hp.htAway}` : `${hp.htAway}–${hp.htHome}`' in js
    assert "mc-half-ht" in js
    assert "never the leader's sample on the trailer" in js


def test_half_goal_cells_show_count_for_season_and_last_five():
    """Each 0/1/2/3+ cell prints the percent and the game count, for season and last 5."""
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    assert "recent_half_goals" in js
    assert 'const recent = windowName === "recent"' in js
    # Last 5 never borrows the league-wide season table.
    assert "wide = recent ? null" in js
    assert "if (!recent && wideN)" in js
    assert 'tag: "season"' in js
    assert 'tag: "last 5"' in js
    assert "mc-half-window" in js
    assert "mc-half-pct" in js
    assert "mc-half-c" in js
    assert "(${dist.counts[i]})" in js
    assert "Last 5 is only that club's last five games" in js
    assert ".mc-half-c" in css
    assert "count of games in that bucket" in html
    assert "whole season" in html and "last five" in html


def test_starters_row_flags_regulars_out_or_on_the_bench():
    """Today's XI and bench against the board's regulars, matched on athlete id."""
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    assert "function startersRowHtml" in js and "👥 starters" in js
    assert "rows.unshift(...startersRowHtml(m))" in js
    assert "function refreshChicletLineups" in js
    assert "refreshChicletLineups();" in js[js.index("async function refreshLive()") :]
    assert ".mc-xi-p.out" in css and ".mc-xi-p.bench" in css and ".mc-xi-side.full" in css
    assert "<b>👥 starters</b>" in html

    script = (
        js[js.index("  function escapeHtml(s)") : js.index("  // Club-type tags and articles")]
        + js[js.index("  const LINEUP_POLL_MS") : js.index("  // A game is worth a lineup call")]
        + r"""
const games = 8;
const reg = (id, short, pos, starts) => ({ id, short, pos, starts, bench: games - starts });
const regulars = [reg("1", "Keeper", "G", 8), reg("2", "Back", "CB", 8), reg("9", "Striker", "ST", 7), reg("10", "Playmaker", "AM", 6)];
const row = { xi: { games, regulars, others: [reg("20", "Kid", "ST", 2)] } };
const state = { clinical: { regular_min_games: 3, leagues: { "t.1": {} } } };
function clinicalFor(slug, id) { return id === "H" ? row : id === "A" ? { xi: { games: 2, regulars: [], others: [] } } : null; }
function isFinishedMatch(m) { return m.state === "post"; }
function isDeadMatch() { return false; }
const m = { event_id: "e1", league_slug: "t.1", home: "Home", away: "Away", home_id: "H", away_id: "A", state: "in" };

// No squad yet → dash with a pending note, and the tooltip lists the usual XI.
state.lineups = {};
let side = startersSideHtml(m, "home");
if (!side.includes('class="mc-power-side mc-xi-side home none"') || !side.includes("XI pending")) process.exit(2);
if (!side.includes("Usual XI (starts over 8 archived games): Keeper (G) 8/8")) process.exit(3);
const pre = startersSideHtml({ ...m, state: "pre" }, "home");
if (!pre.includes("XI ~1h before KO") || !pre.includes("about an hour before kickoff")) process.exit(4);

// Today: Keeper and Back start, Striker is on the bench, Playmaker is nowhere; Kid stands in.
const player = (id, short, starter) => ({ id, short, starter });
state.lineups.e1 = {
  available: true,
  home: { players: [player("1", "Keeper", true), player("2", "Back", true), player("20", "Kid", true), player("9", "Striker", false)], bench: [{ id: "30", short: "Spare" }] },
  away: { players: [player("50", "Someone", true)], bench: [] },
};
const pick = startersPick(m, "home");
if (pick.starting.map((p) => p.id).join() !== "1,2") process.exit(5);
if (pick.bench.map((p) => p.id).join() !== "9") process.exit(6);
if (pick.out.map((p) => p.id).join() !== "10") process.exit(7);
if (JSON.stringify(pick.standIns) !== JSON.stringify([{ id: "20", short: "Kid", pos: "ST", starts: 2, bench: 6 }])) process.exit(8);
side = startersSideHtml(m, "home");
if (!side.includes('mc-xi-side home missing"')) process.exit(9);
if (!side.includes('<span class="mc-xi-p out" title="Playmaker (AM) 6/8"><em>out</em><b>Playmaker</b><i>6/8 AM</i></span>')) process.exit(10);
if (!side.includes('<span class="mc-xi-p bench" title="Striker (ST) 7/8"><em>bench</em><b>Striker</b><i>7/8 ST</i></span>')) process.exit(11);
if (!side.includes('<span class="mc-power-rank mc-xi-n">2/4 reg</span>')) process.exit(12);
if (!side.includes("OUT (not in the squad): Playmaker (AM) 6/8.") || !side.includes("On the bench: Striker (ST) 7/8.") || !side.includes("Standing in: Kid (ST) 2/8.")) process.exit(13);
// Out chips come before bench chips.
if (side.indexOf("mc-xi-p out") > side.indexOf("mc-xi-p bench")) process.exit(14);

// Every regular starting → full XI.
state.lineups.e1.home.players = [player("1", "Keeper", true), player("2", "Back", true), player("9", "Striker", true), player("10", "Playmaker", true)];
side = startersSideHtml(m, "home");
if (!side.includes('mc-xi-side home full"') || !side.includes("full XI") || !side.includes("4/4 reg")) process.exit(15);

// Too few archived squads → dash, no pending note, and the reason in the tooltip.
const away = startersSideHtml(m, "away");
if (!away.includes("none") || away.includes("XI pending") || !away.includes("needs 3 archived games with a squad — 2 so far")) process.exit(16);

// Finished games carry no row; live ones carry exactly one.
if (startersRowHtml({ ...m, state: "post" }).length !== 0) process.exit(17);
const rowHtml = startersRowHtml(m);
if (rowHtml.length !== 1 || !rowHtml[0].includes("👥 starters")) process.exit(18);
"""
    )
    import subprocess
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as fh:
        fh.write(script)
        name = fh.name
    try:
        proc = subprocess.run(["node", name], capture_output=True, text=True)
    finally:
        Path(name).unlink(missing_ok=True)
    assert proc.returncode == 0, proc.stderr or proc.stdout


def test_expected_goals_row_scales_league_average_by_offence_and_defence():
    """League goals per team-game × attack over par × par over the other defence."""
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    assert "function expectedGoalsRowsHtml" in js
    assert "⚽ expected" in js
    assert 'rows.findIndex((html) => html.includes("🛡 defence"))' in js
    assert "rows.splice(afterDefence + 1, 0, ...expected)" in js
    assert "${read.attackAbbr} ${own[read.attack]} ${oRank}" in js
    assert "v ${read.defenceAbbr} ${opp[read.defence]} ${dRank}" in js
    # Two reads, one row each, labelled like the half-goal windows.
    assert '<span class="mc-half-label">⚽ expected</span><span class="mc-half-window">${pair.read.id}</span>' in js
    assert ".mc-xg-side.favoured" in css and ".mc-xg-side.underdog" in css
    assert "<b>⚽ expected</b>" in html
    assert "<i>chances</i>" in html and "<i>results</i>" in html

    script = (
        js[js.index("const XG_READS = [") : js.index("function expectedGoalsSideHtml")]
        + r"""
if (XG_READS.map((r) => r.id).join() !== "chances,results") process.exit(1);
const league = { par_power: 50, par_goals_per_game: 1.4 };
const home = { offense_power: 70, defense_power: 70, scoring_power: 40, stopping_power: 40 };
const away = { offense_power: 40, defense_power: 40, scoring_power: 70, stopping_power: 70 };
const pair = expectedGoalsPair(home, away, league);
// Chances (the default read): 1.4 × (70/50) × (50/40) = 2.45 for the home side.
if (pair.read.id !== "chances") process.exit(10);
if (Math.abs(pair.home - 2.45) > 1e-9) process.exit(2);
// 1.4 × (40/50) × (50/70) = 0.8 for the away side.
if (Math.abs(pair.away - 0.8) > 1e-9) process.exit(3);
if (expectedEdge(pair.home, pair.away) !== "favoured") process.exit(4);
if (expectedEdge(pair.away, pair.home) !== "underdog") process.exit(5);
if (expectedEdge(1.2, 1.4) !== "even") process.exit(6);
// Results read the goals-only indexes, so the same two clubs flip.
const results = expectedGoalsPair(home, away, league, XG_READS[1]);
if (results.read.id !== "results") process.exit(11);
if (Math.abs(results.home - 0.8) > 1e-9 || Math.abs(results.away - 2.45) > 1e-9) process.exit(12);
if (expectedEdge(results.home, results.away) !== "underdog") process.exit(13);
// Par attack against par defence is the league average.
const par = expectedGoalsPair({ offense_power: 50, defense_power: 50 }, { offense_power: 50, defense_power: 50 }, league);
if (Math.abs(par.home - 1.4) > 1e-9 || Math.abs(par.away - 1.4) > 1e-9) process.exit(7);
// A missing club has no read.
const missing = expectedGoalsPair(home, null, league);
if (missing.home !== null || missing.away !== null) process.exit(8);
if (expectedEdge(null, 1) !== "") process.exit(9);
// An older board without the goals-only indexes has no results read, but the chances read still works.
const old = expectedGoalsPair({ offense_power: 60, defense_power: 60 }, { offense_power: 50, defense_power: 50 }, league, XG_READS[1]);
if (old.home !== null || old.away !== null) process.exit(14);
"""
    )
    import subprocess
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as fh:
        fh.write(script)
        name = fh.name
    try:
        proc = subprocess.run(["node", name], capture_output=True, text=True)
    finally:
        Path(name).unlink(missing_ok=True)
    assert proc.returncode == 0, proc.stderr or proc.stdout


def test_live_chiclets_use_pointer_drag():
    """Live reorder must not rely on HTML5 DnD on <button> (broken in Firefox / SVG).

    A mouse drag anywhere on the card reorders. The pointer is captured, and
    moves are watched on the window, because an upward drag leaves the card
    at once. A finger swipe still scrolls; the grip is the touch handle.
    """
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    assert "function placeChicletAtY" in js
    assert 'addEventListener("pointerdown"' in js
    assert 'e.target.closest(".mc-grip")' in js
    assert "btn.draggable = true" not in js
    assert "makeChicletDropZone" not in js
    assert "scrollFromCard" not in js
    card = css.split(".match-chiclet-tl {", 1)[1].split("}", 1)[0]
    grip = css.split("\n.mc-grip {", 1)[1].split("}", 1)[0]
    assert "touch-action: pan-y" in card
    assert "cursor: grab" not in card
    assert "touch-action: none" in grip
    assert ".match-chiclet-tl:has(.mc-grip)" in css
    # The page stays still during the drag. Direction follows the pointer:
    # up moves the chiclet up one slot, down moves it down one slot.
    assert "function chicletDragStep" in js
    assert "lockPage" in js
    assert "edgeTick" not in js
    assert 'window.addEventListener("pointermove", onMove' in js
    assert "capturePointer()" in js
    # Arrows beside the grip move a card one slot without any gesture at all.
    assert "function chicletMoveHtml" in js
    assert "function moveChiclet" in js
    assert 'class="mc-move-btn up"' in js and 'class="mc-move-btn down"' in js
    assert 'e.target.closest(".mc-move-btn")' in js
    assert "bindChicletMove(btn)" in js
    assert ".mc-move-btn" in css
    assert "move it one slot up or down" in html
    # Touch: a finger on the grip drags straight away — no hold timer to beat —
    # and the arrows are finger-sized on coarse pointers.
    assert "TOUCH_HOLD_MS" not in js
    assert "holdTimer" not in js
    assert "@media (pointer: coarse)" in css
    assert "on a phone too" in html

    script = r"""
""" + js[js.index("function chicletDragStep") : js.index("function placeChicletAtY")] + r"""
if (chicletDragStep(1, 3, -10) !== 1) process.exit(2);
// Dragging up moves up, even when the card is taller than the window.
if (chicletDragStep(1, 3, -28) !== 0) process.exit(3);
// Dragging down moves down, and does not wrap off the end.
if (chicletDragStep(1, 3, 28) !== 2) process.exit(4);
if (chicletDragStep(0, 3, -40) !== 0) process.exit(5);
if (chicletDragStep(2, 3, 40) !== 2) process.exit(6);
"""
    import subprocess
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as fh:
        fh.write(script)
        name = fh.name
    try:
        proc = subprocess.run(["node", name], capture_output=True, text=True)
    finally:
        Path(name).unlink(missing_ok=True)
    assert proc.returncode == 0, proc.stderr or proc.stdout


def test_live_league_chips_toggle_instead_of_replacing():
    """Live / Upcoming / Finished league chips stack; a second click adds, not swaps."""
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    assert "function toggleLeagueFilter" in js
    assert "function pruneLeagueFilter" in js
    assert "state[filterKey] = toggleLeagueFilter(state[filterKey], c.slug)" in js
    assert "state[filterKey] = new Set([c.slug])" not in js
    assert "click more than one" in html

    # Exercise the toggle itself (extracted from app.js) so ALL → A → A+B → B → ALL.
    script = r"""
function toggleLeagueFilter(filter, slug) {
  const next = filter instanceof Set ? new Set(filter) : new Set();
  if (next.has(slug)) next.delete(slug);
  else next.add(slug);
  return next.size ? next : null;
}
let f = toggleLeagueFilter(null, "eng.1");
if (!(f instanceof Set) || f.size !== 1 || !f.has("eng.1")) process.exit(2);
f = toggleLeagueFilter(f, "esp.1");
if (f.size !== 2 || !f.has("eng.1") || !f.has("esp.1")) process.exit(3);
f = toggleLeagueFilter(f, "eng.1");
if (f.size !== 1 || !f.has("esp.1")) process.exit(4);
f = toggleLeagueFilter(f, "esp.1");
if (f !== null) process.exit(5);
"""
    import subprocess

    subprocess.run(["node", "-e", script], check=True)


def test_live_league_chips_count_in_play_rows_not_slate_totals():
    """ALL / per-league numbers must match the grid, not live_total from the 3-day slate."""
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    assert "function isLiveMatch" in js
    assert "function scopeNoun" in js
    assert "return flatLiveMatches(new Set([c.slug]), scope).length;" in js
    assert "const total = flatLiveMatches(null, scope).length;" in js
    assert "state.live.live_total || 0" not in js
    assert "Number(c.live_count) || 0" not in js
    assert "archived quiet starts — not live games" in js
    assert 'qs-count-hint">quiet' in js

    script = r"""
function kickoffDate(m) {
  if (!m || !m.start) return null;
  const d = new Date(m.start);
  return Number.isNaN(d.getTime()) ? null : d;
}
const DEAD_STATUS = ["postponed", "canceled", "cancelled", "suspended", "abandoned", "forfeit"];
const FT_RE = /(?<![a-z])(ft(?:-pens)?|full[\s-]?time|final|aet|after\s+extra)(?![a-z])/i;
const KO_AHEAD_S = 45;
const KO_STALE_IN_S = 4 * 3600 + 15 * 60;
function matchStatusBlob(m) {
  return `${m?.detail || ""} ${m?.clock || ""} ${m?.state || ""}`.toLowerCase();
}
function isDeadMatch(m) {
  const blob = matchStatusBlob(m);
  return DEAD_STATUS.some((w) => blob.includes(w));
}
function isFinishedMatch(m) { return m?.state === "post"; }
function looksFinished(m) {
  if (isDeadMatch(m)) return false;
  return FT_RE.test(matchStatusBlob(m));
}
function isLiveMatch(m) {
  if (!m || isDeadMatch(m) || isFinishedMatch(m) || looksFinished(m)) return false;
  if (m.state !== "in") return false;
  const d = kickoffDate(m);
  if (!d) return true;
  const elapsed = (Date.now() - d.getTime()) / 1000;
  return elapsed >= -KO_AHEAD_S && elapsed <= KO_STALE_IN_S;
}
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const live = { state: "in", clock: "40'", detail: "40'", start: iso(now - 40 * 60 * 1000) };
const stale = { state: "in", clock: "90'", detail: "90'", start: iso(now - 8 * 3600 * 1000) };
const ft = { state: "in", clock: "FT", detail: "FT", start: iso(now - 2 * 3600 * 1000) };
const post = { state: "post", clock: "FT", detail: "FT", start: iso(now - 3 * 3600 * 1000) };
if (!isLiveMatch(live)) process.exit(2);
if (isLiveMatch(stale) || isLiveMatch(ft) || isLiveMatch(post)) process.exit(3);
"""
    import subprocess

    subprocess.run(["node", "-e", script], check=True)


# —— Lineups: formation, subs, power ——


def _lu_player(
    jersey,
    name,
    place,
    pos="M",
    *,
    starter=True,
    stats=None,
    subbed_in=False,
    subbed_out=False,
    sub_minute=None,
    in_for=None,
    out_for=None,
):
    entry = {
        "starter": starter,
        "jersey": jersey,
        "athlete": {"id": f"a{jersey}", "displayName": name, "shortName": name},
        "position": {"name": pos, "abbreviation": pos},
        "formationPlace": str(place),
        "subbedIn": subbed_in,
        "subbedOut": subbed_out,
        "stats": [{"name": k, "value": v} for k, v in (stats or {}).items()],
    }
    if sub_minute is not None:
        entry["plays"] = [{"substitution": True, "clock": {"displayValue": f"{sub_minute}'"}}]
    if in_for:
        entry["subbedInFor"] = {"jersey": in_for[0], "athlete": {"shortName": in_for[1]}}
    if out_for:
        entry["subbedOutFor"] = {"jersey": out_for[0], "athlete": {"shortName": out_for[1]}}
    return entry


def _lu_summary():
    home_roster = [
        _lu_player("1", "Keeper", 1, "G", stats={"saves": 3, "goalsConceded": 1}),
        _lu_player(
            "2", "Right Back", 2, "RB", subbed_out=True, sub_minute=57, out_for=("27", "New Legs")
        ),
        _lu_player("9", "Striker", 9, "F", stats={"totalGoals": 1, "totalShots": 2, "shotsOnTarget": 1}),
        _lu_player(
            "27", "New Legs", 0, "SUB", starter=False, subbed_in=True, sub_minute=57, in_for=("2", "Right Back")
        ),
        _lu_player("30", "Bench Only", 0, "SUB", starter=False),
    ]
    away_roster = [_lu_player("13", "Away Keeper", 1, "G")]
    return {
        "rosters": [
            {"homeAway": "home", "formation": "4-2-3-1", "team": {"displayName": "Alpha"}, "roster": home_roster},
            {"homeAway": "away", "formation": "4-4-2", "team": {"displayName": "Beta"}, "roster": away_roster},
        ],
        "header": {"competitions": [{"status": {"type": {"state": "in"}}}]},
    }


def test_build_lineups_formation_subs_and_power():
    from eeesoc.live import build_lineups, clear_lineup_cache

    clear_lineup_cache()
    payload = build_lineups("eng.1", "42", fetcher=lambda url: _lu_summary(), use_cache=False)
    assert payload["available"] is True
    assert payload["final"] is False
    home = payload["home"]
    assert home["team"] == "Alpha" and home["formation"] == "4-2-3-1"
    by_jersey = {p["jersey"]: p for p in home["players"]}
    assert set(by_jersey) == {"1", "2", "9", "27"}  # bench-only player is not on the pitch list…
    assert home["bench"] == [{"id": "a30", "short": "Bench Only", "pos": "SUB"}]  # …but is still in the squad

    keeper = by_jersey["1"]
    assert keeper["id"] == "a1"
    assert keeper["place"] == 1 and keeper["on_pitch"] is True
    assert keeper["power"] == 65 + 3 * 3 - 3  # saves help, conceded hurts

    rb = by_jersey["2"]
    assert rb["on_pitch"] is False and rb["out_minute"] == 57 and rb["sub_by"] == "New Legs"

    sub = by_jersey["27"]
    assert sub["place"] == 2  # inherits the replaced player's formation place
    assert sub["in_minute"] == 57 and sub["sub_for"] == "Right Back" and sub["on_pitch"] is True

    striker = by_jersey["9"]
    assert striker["power"] == 65 + 12 + 4 + 1  # goal + SOT + off-target shot (int round of 1.5)

    assert payload["away"]["formation"] == "4-4-2"


def test_compact_lineups_keeps_starters_and_bench_per_side():
    from eeesoc.live import compact_lineups, fetch_lineup_block

    block = compact_lineups(_lu_summary())
    assert [p["id"] for p in block["home"]["starters"]] == ["a1", "a2", "a9"]
    # The bench is everyone who did not start, whether or not he came on.
    assert [p["id"] for p in block["home"]["bench"]] == ["a27", "a30"]
    assert block["home"]["starters"][0] == {"id": "a1", "short": "Keeper", "pos": "G"}
    assert block["away"] == {"starters": [{"id": "a13", "short": "Away Keeper", "pos": "G"}], "bench": []}
    # No starters filed at all → None, so the archive can tell "none" from "not fetched".
    assert compact_lineups({}) is None
    assert compact_lineups({"rosters": [{"homeAway": "home", "roster": [_lu_player("30", "Bench Only", 0, starter=False)]}]}) is None

    urls = []

    def fetcher(url):
        urls.append(url)
        return _lu_summary()

    assert fetch_lineup_block("eng.1", "77", fetcher=fetcher) == block
    assert urls == ["https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/summary?event=77"]

    def broken(url):
        raise TimeoutError("slow")

    assert fetch_lineup_block("eng.1", "77", fetcher=broken) is None


def test_player_power_bounds():
    from eeesoc.live import player_power

    assert player_power({"goals": 3, "sot": 5, "assists": 2}, is_keeper=False) == 99
    assert player_power({"red": 2, "fouls": 6, "yellow": 2}, is_keeper=False) == 40
    assert player_power({}, is_keeper=False) == 65


def test_build_lineups_unavailable_and_cache():
    from eeesoc.live import build_lineups, clear_lineup_cache

    clear_lineup_cache()
    empty = build_lineups("eng.1", "43", fetcher=lambda url: {}, use_cache=True)
    assert empty["available"] is False and empty["home"]["players"] == []

    calls = []

    def fetcher(url):
        calls.append(url)
        return _lu_summary()

    clear_lineup_cache()
    first = build_lineups("eng.1", "44", fetcher=fetcher)
    second = build_lineups("eng.1", "44", fetcher=fetcher)
    assert first is second and len(calls) == 1
    assert "summary?event=44" in calls[0]
    clear_lineup_cache()


def test_pitch_lineups_annotate_subbed_in_players():
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    assert "function lineupPlayerSvg" in js
    assert "lu-sub" in js and "IN ${p.in_minute}" in js
    assert "SUB ON" in js
    assert "data-sub-for=" in js
    assert "the card names who came off" in js
    assert ".lu-sub .lu-dot" in css and ".lu-sub-tag" in css
    assert ".lu-sub-badge" in css and ".lu-sub-ring" in css
    # Minutes on the pitch are printed on each player, not hover-only.
    assert 'class="lu-mins"' in js
    assert "function tickLineupMinutes" in js
    assert "On the pitch · ${now}" in js
    assert ".lu-mins" in css
    assert "flex-shrink: 0" in css[css.index(".lu-title") : css.index(".lu-title") + 400]


def test_lineup_marker_shows_goals_and_shots_beside_power():
    """The power badge already sits on the player; goals and shots in this match print next to it."""
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    start = js.index("  function lineupPlayerSvg")
    end = js.index("  function lineupSideSvg")
    assert "s.shots ? `${s.shots} shot" in js[start:end]
    assert "2⚽ 5sh" in js
    assert ".lu-face" in css and ".lu-goal" in css

    script = js[start:end] + r"""
function escapeHtml(s) { return String(s ?? ""); }
function shortName(s) { return String(s || ""); }
function lineupMinutes() { return 40; }
function powerClass() { return "hot"; }
const p = {
  name: "H. Son", short: "Son", jersey: "7", pos: "F", power: 82,
  in_minute: 0, out_minute: null, keeper: false, sub_for: "",
  stats: { goals: 2, assists: 1, shots: 5, sot: 3, saves: 0, yellow: 0, red: 0 },
};
const svg = lineupPlayerSvg(p, 100, 200, "home", 50);
if (!svg.includes(">2⚽ 5sh<")) process.exit(2);
if (!svg.includes("5 shots") || !svg.includes("3 on target")) process.exit(3);
if (!svg.includes("power 82")) process.exit(4);
const quiet = lineupPlayerSvg(
  Object.assign({}, p, { stats: { goals: 0, shots: 0, sot: 0, assists: 0, saves: 0, yellow: 0, red: 0 } }),
  1, 1, "away", 10,
);
if (quiet.includes("lu-goal")) process.exit(5);
const sotOnly = lineupPlayerSvg(
  Object.assign({}, p, { stats: { goals: 0, shots: 4, sot: 2, assists: 0, saves: 0, yellow: 0, red: 0 } }),
  1, 1, "home", 20,
);
if (!sotOnly.includes(">4sh<") || !sotOnly.includes("4 shots") || !sotOnly.includes("2 on target")) process.exit(6);
"""
    import subprocess

    subprocess.run(["node", "-e", script], check=True)


def _pe_play(minute, ptype, player, team="1", *, seconds=None, x=None, y=None, scoring=False):
    play = {
        "type": {"type": ptype},
        "clock": {"displayValue": f"{minute}'"},
        "team": {"$ref": f".../teams/{team}"},
        "athletesInvolved": [{"shortName": player}],
        "scoringPlay": scoring,
    }
    if seconds is not None:
        play["clock"]["value"] = seconds
    if x is not None:
        play["fieldPositionX"] = x
        play["fieldPositionY"] = y if y is not None else 50.0
    return play


def test_player_events_group_touches_passes_shots_by_player():
    from eeesoc.live import build_player_events, clear_player_events_cache

    clear_player_events_cache()
    items = [
        _pe_play(3, "pass", "H. Son", seconds=150, x=40.0),
        _pe_play(9, "cross", "H. Son", seconds=520, x=80.0),
        _pe_play(12, "shot-on-target", "H. Son", seconds=700, x=90.0),
        _pe_play(52, "goal", "H. Son", seconds=3130, x=93.0, scoring=True),
        _pe_play(20, "tackle", "C. Romero", seconds=1180),
        _pe_play(21, "pass", "C. Romero", seconds=1260),
        _pe_play(30, "pass", "Opp Mid", team="2", seconds=1800),
        # Un-named and un-tagged plays never reach a card.
        {"type": {"type": "pass"}, "clock": {"displayValue": "5'"}, "team": {"$ref": ".../teams/1"}},
        _pe_play(6, "offside", "H. Son", seconds=380),
    ]
    out = build_player_events(
        "eng.1",
        "55",
        home="Tottenham",
        away="Everton",
        home_id="1",
        away_id="2",
        clock="60'",
        fetcher=lambda url: {"pageCount": 1, "items": items},
        use_cache=False,
    )
    assert out["clip"] == {"before_s": 6, "after_s": 7}
    home = out["players"]["home"]
    assert [p["name"] for p in home] == ["H. Son", "C. Romero"]
    son = home[0]
    assert son["team"] == "Tottenham"
    assert [e["tag"] for e in son["events"]] == ["pass", "pass", "shot_on", "goal"]
    assert [e["seconds"] for e in son["events"]] == [150, 520, 700, 3130]
    assert son["events"][-1]["half"] == "2h"
    assert son["events"][0]["half"] == "1h"
    assert son["events"][2]["x"] == 90.0
    assert son["counts"]["touches"] == 4
    assert son["counts"]["passes"] == 2
    assert son["counts"]["shots"] == 2
    assert son["counts"]["sot"] == 2
    assert son["counts"]["goals"] == 1
    romero = home[1]
    assert romero["counts"]["duels"] == 1
    assert romero["counts"]["passes"] == 1
    away = out["players"]["away"]
    assert [p["name"] for p in away] == ["Opp Mid"]
    assert out["final"] is False


def test_player_events_final_and_cache():
    from eeesoc.live import build_player_events, clear_player_events_cache

    clear_player_events_cache()
    calls = []

    def fetcher(url):
        calls.append(url)
        return {"pageCount": 1, "items": [_pe_play(10, "pass", "A. Player", seconds=600)]}

    first = build_player_events("eng.1", "77", home="A", away="B", home_id="1", away_id="2", clock="FT", fetcher=fetcher)
    second = build_player_events("eng.1", "77", home="A", away="B", home_id="1", away_id="2", clock="FT", fetcher=fetcher)
    assert first is second and len(calls) == 1
    assert first["final"] is True
    clear_player_events_cache()


def test_player_card_and_highlight_export_in_frontend():
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    py = Path("src/eeesoc/dashboard.py").read_text(encoding="utf-8")
    assert "/api/live/player-events" in py
    assert "function openPlayerCard" in js
    assert "function renderPlayerCard" in js
    assert "function playerClipWindows" in js
    assert "function playerCutListText" in js
    assert "function playerFfmpegScript" in js
    assert "function playerTouchMapSvg" in js
    assert "function bindLineupPlayerClicks" in js
    assert "function playerCardSubHtml" in js
    assert "data-player=" in js
    assert "data-sub-for=" in js
    assert 'id="playerCard"' in html
    assert ".player-card" in css
    assert ".pc-ev" in css and ".pc-chip" in css and ".pc-dot.pc-goal" in css
    assert ".pc-sub" in css
    assert "IN ${inMinute}" in js and "for ${escapeHtml(off || \"?\")}" in js
    assert "KICKOFF_1H" in js and "KICKOFF_2H" in js
    assert "ffmpeg" in js
    assert "highlight cut list" in html.lower()


def test_live_tab_opens_with_quiet_start_graphs():
    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    py = Path("src/eeesoc/dashboard.py").read_text(encoding="utf-8")
    assert "/api/halftime/quiet" in py
    assert 'fetch("/api/halftime/quiet")' in js
    # The graphs sit at the top of the Live tab, above the tap-to-open pitch panel.
    assert html.index('id="quietStart"') < html.index('id="pitchPanel"')
    assert 'id="quietLeagues"' in html and 'id="quietCharts"' in html
    assert "function pctBarChartSvg" in js
    assert "function quietGoalsChartHtml" in js
    assert "function oneGoalChartHtml" in js
    assert "function renderQuietLeagueChips" in js
    assert "function refreshQuietStart" in js
    assert "refreshQuietStart();" in js
    assert "dataset.quietLeague" in js
    assert ".qs-bar.qs-ht rect" in css and ".qs-bar.qs-ft rect" in css and ".qs-bar.qs-win rect" in css
    assert ".qs-svg" in css
    assert ".qs-count-hint" in css
    assert "not live games" in html


def test_anticipated_added_time_per_half():
    """Each half's clock allowance comes from goals, fouls, injuries, subs and cards."""
    from eeesoc.live import added_time_from_plays, build_event_timeline, clear_timeline_cache

    plays = [
        {"type": {"type": "pass"}, "clock": {"displayValue": "3'"}, "period": {"number": 1}},
        {"type": {"type": "goal"}, "clock": {"displayValue": "12'"}, "period": {"number": 1}, "scoringPlay": True},
        {"type": {"type": "foul"}, "clock": {"displayValue": "18'"}, "period": {"number": 1}},
        {"type": {"type": "foul"}, "clock": {"displayValue": "22'"}, "period": {"number": 1}},
        {"type": {"type": "foul"}, "clock": {"displayValue": "31'"}, "period": {"number": 1}},
        {"type": {"type": "foul"}, "clock": {"displayValue": "44'"}, "period": {"number": 1}},
        {
            "type": {"type": "yellow-card"},
            "clock": {"displayValue": "33'"},
            "period": {"number": 1},
            "text": "is shown a yellow card.",
        },
        # First-half stoppage stays on 1H.
        {"type": {"type": "foul"}, "clock": {"displayValue": "45'+2'"}, "period": {"number": 1}},
        {
            "type": {"type": "substitution"},
            "substitution": True,
            "clock": {"displayValue": "58'"},
            "period": {"number": 2},
            "text": "Substitution, Everton. Ainsley Maitland-Niles replaces James Garner because of an injury.",
        },
        {
            "type": {"type": "red-card"},
            "clock": {"displayValue": "71'"},
            "period": {"number": 2},
            "text": "is shown a red card.",
        },
        {"type": {"type": "foul"}, "clock": {"displayValue": "74'"}, "period": {"number": 2}},
        {"type": {"type": "foul"}, "clock": {"displayValue": "77'"}, "period": {"number": 2}},
        {"type": {"type": "foul"}, "clock": {"displayValue": "80'"}, "period": {"number": 2}},
        {"type": {"type": "foul"}, "clock": {"displayValue": "83'"}, "period": {"number": 2}},
        {"type": {"type": "foul"}, "clock": {"displayValue": "86'"}, "period": {"number": 2}},
        {"type": {"type": "foul"}, "clock": {"displayValue": "88'"}, "period": {"number": 2}},
        {
            "type": {"type": "var-review"},
            "clock": {"displayValue": "89'"},
            "period": {"number": 2},
            "text": "VAR review. Goal confirmed.",
        },
    ]
    added = added_time_from_plays(plays)
    # 1 goal (50) + 5 fouls (50) + 1 yellow (30) = 130s → 2′
    assert added["1h"]["minutes"] == 2
    assert added["1h"]["goals"] == 1
    assert added["1h"]["fouls"] == 5
    assert added["1h"]["yellows"] == 1
    assert added["1h"]["detail"] == "1 goal, 5 fouls, 1 yellow"
    # injury sub 30+60, red 90, 6 fouls 60, VAR 120 = 360s → 6′
    assert added["2h"]["minutes"] == 6
    assert added["2h"]["subs"] == 1
    assert added["2h"]["injuries"] == 1
    assert added["2h"]["reds"] == 1
    assert added["2h"]["fouls"] == 6
    assert added["2h"]["var"] == 1
    assert added["2h"]["goals"] == 0
    assert "1 injury" in added["2h"]["detail"]
    assert "1 VAR" in added["2h"]["detail"]

    # A penalty goal is the spot kick, not a second plain goal. A quiet foul stays under a minute.
    pen = added_time_from_plays(
        [
            {
                "type": {"type": "penalty---scored"},
                "clock": {"displayValue": "40'"},
                "period": {"number": 1},
                "scoringPlay": True,
                "shortText": "Penalty - Scored",
            },
            {"type": {"type": "foul"}, "clock": {"displayValue": "8'"}, "period": {"number": 1}},
            {"type": {"type": "foul"}, "clock": {"displayValue": "9'"}, "period": {"number": 1}},
        ]
    )
    assert pen["1h"]["penalties"] == 1
    assert pen["1h"]["goals"] == 0
    assert pen["1h"]["minutes"] == 2
    assert pen["2h"]["minutes"] == 0
    assert "penalty area" not in (pen["1h"]["detail"] or "")

    # A foul in the penalty area is a foul, not a penalty.
    area = added_time_from_plays(
        [
            {
                "type": {"type": "foul"},
                "clock": {"displayValue": "15'"},
                "period": {"number": 1},
                "text": "Foul by Smith in the penalty area.",
            }
        ]
    )
    assert area["1h"]["fouls"] == 1
    assert area["1h"]["penalties"] == 0
    assert area["1h"]["minutes"] == 0

    stretcher = added_time_from_plays(
        [
            {
                "type": {"type": "delay"},
                "clock": {"displayValue": "61'"},
                "period": {"number": 2},
                "text": "Play delayed. Player taken off on a stretcher.",
            }
        ]
    )
    assert stretcher["2h"]["injuries"] == 1
    assert stretcher["2h"]["minutes"] == 2
    assert stretcher["1h"]["minutes"] == 0

    clear_timeline_cache()

    def fake_fetch(_url):
        return {"pageCount": 1, "items": plays}

    tl = build_event_timeline(
        "eng.1",
        "401",
        clock="70'",
        fetcher=fake_fetch,
        use_cache=False,
    )
    assert tl["added_time"]["1h"]["minutes"] == 2
    assert tl["added_time"]["2h"]["minutes"] == 6

    js = Path("src/eeesoc/static/app.js").read_text(encoding="utf-8")
    css = Path("src/eeesoc/static/app.css").read_text(encoding="utf-8")
    html = Path("src/eeesoc/static/index.html").read_text(encoding="utf-8")
    assert "function paintAddedTime" in js
    assert "function addedTimeHtml" in js
    assert 'data-half="1h"' in js or 'data-half="${key}"' in js
    assert "mc-added-half" in js
    assert "Anticipated added time" in js
    assert "Not the official board" in js
    assert ".mc-added" in css
    assert ".mc-added-half.on" in css
    assert "anticipated added time" in html
