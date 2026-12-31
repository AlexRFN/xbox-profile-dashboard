"""A game whose numbers changed stays due for a detail fetch until one fully succeeds."""

from unittest.mock import AsyncMock, patch

import pytest

import database as db
import xbox_api
from database.connection import get_connection
from sync.games import detect_changed_games, keep_progress, sync_game_details


def _api(gs=100, ach=5, total_ach=10, last_played="2024-05-01T10:00:00Z", devices=("XboxSeries",)):
    return {
        "title_id": "G1",
        "name": "Game",
        "devices": list(devices),
        "current_gamerscore": gs,
        "total_gamerscore": 1000,
        "current_achievements": ach,
        "total_achievements": total_ach,
        "last_played": last_played,
    }


async def _scan(game):
    """What a detail sync does with the library: the changes it finds."""
    snapshot = await db.get_games_for_change_detection()
    no_progress = keep_progress([game], snapshot)
    await db.upsert_games_bulk([game])
    return detect_changed_games([game], snapshot, no_progress)


async def _set_fetched(when):
    conn = await get_connection()
    await conn.execute("UPDATE games SET stats_last_fetched = ?", (when,))
    await conn.commit()


def _player_achievements(unlocked):
    return [{"id": str(i), "name": f"A{i}", "progressState": "Achieved"} for i in range(unlocked)]


async def _fetch_details(unlocked=5, achievements_error=None, stats_error=None):
    with (
        patch(
            "sync.games.get_playtimes", new_callable=AsyncMock, return_value=({"G1": 60}, {}), side_effect=stats_error
        ),
        patch(
            "sync.achievements.get_player_achievements",
            new_callable=AsyncMock,
            return_value=(_player_achievements(unlocked), 1),
            side_effect=achievements_error,
        ),
        patch("sync.games.can_make_requests", return_value=True),
    ):
        return await sync_game_details("G1")


async def test_change_seen_by_a_library_scan_is_fetched_by_the_next_detail_sync():
    await _scan(_api())
    await _fetch_details()
    assert await _scan(_api()) == []

    await db.upsert_games_bulk([_api(gs=150, ach=6)])
    changes = await _scan(_api(gs=150, ach=6))
    assert [c["sync_type"] for c in changes] == ["full"]

    await _fetch_details(unlocked=6)
    assert await _scan(_api(gs=150, ach=6)) == []


@pytest.mark.parametrize("failure", ["achievements_error", "stats_error"])
async def test_half_a_fetch_leaves_the_game_due(failure):
    await _scan(_api())
    await _fetch_details()
    await _scan(_api(gs=150, ach=6))
    result = await _fetch_details(unlocked=6, **{failure: RuntimeError("down")})
    assert not result.success
    assert [c["sync_type"] for c in await _scan(_api(gs=150, ach=6))] == ["full"]


async def test_play_later_on_the_day_of_the_last_fetch_is_noticed():
    await _scan(_api())
    await _set_fetched("2024-05-01 12:00:00")
    await db.upsert_games_bulk([_api(last_played="2024-05-01T18:00:00.123Z")])
    changes = await _scan(_api(last_played="2024-05-01T18:00:00.123Z"))
    assert [c["sync_type"] for c in changes] == ["full"]


async def test_zero_total_achievements_is_not_a_change():
    await _scan(_api())
    await _fetch_details()
    await db.upsert_games_bulk([_api(total_ach=0)])
    assert await _scan(_api(total_ach=0)) == []


async def test_numbers_that_never_match_the_stored_achievements_do_not_sync_forever():
    """Xbox keeps saying 7 where the achievement list holds 5."""
    await _scan(_api(ach=7))
    await _fetch_details(unlocked=5)
    for _ in range(2):
        assert await _scan(_api(ach=7)) == []
        # The counted number is the right one, and a scan leaves it alone.
        assert (await db.get_game("G1"))["current_achievements"] == 5


async def test_first_scan_after_the_update_compares_with_the_old_columns():
    await _scan(_api())
    await _fetch_details()
    conn = await get_connection()
    await conn.execute("UPDATE games SET api_gamerscore = NULL, api_achievements = NULL, current_gamerscore = 100")
    await conn.commit()
    assert await _scan(_api()) == []
    assert len(await _scan(_api(gs=150))) == 1


async def test_achievement_list_cut_off_by_the_budget_is_not_passed_on_as_whole():
    page = {"achievements": [{"id": "1"}], "pagingInfo": {"continuationToken": "more"}}
    with (
        patch("xbox_api._get", new_callable=AsyncMock, side_effect=[page, xbox_api.RateLimitExceeded("budget")]),
        patch("xbox_api.can_make_requests", return_value=False),
        pytest.raises(xbox_api.RateLimitExceeded),
    ):
        await xbox_api.get_player_achievements("G1")


async def test_progress_xbox_forgets_for_a_while_is_kept():
    """2026-12-31: for some minutes the list said 0 for all 363 games with a gamerscore, and none was Mythic."""
    await _scan({**_api(), "is_mythic": True, "progress_percentage": 100})
    await _fetch_details()
    before = await db.get_game("G1")
    forgotten = {"is_mythic": False, "progress_percentage": 0, "total_achievements": 37}
    assert await _scan({**_api(gs=0, ach=0), **forgotten}) == []
    after = await db.get_game("G1")
    for field in (
        "current_gamerscore",
        "current_achievements",
        "progress_percentage",
        "is_mythic",
        "stats_last_fetched",
    ):
        assert after[field] == before[field]
    assert after["is_mythic"] and after["current_achievements"] == 5
    # And what is really new afterwards is seen.
    assert [c["sync_type"] for c in await _scan(_api(gs=150, ach=6))] == ["full"]


async def test_an_achievement_is_never_un_earned():
    await _scan(_api())
    earned = {"achievement_id": "1", "name": "A", "progress_state": "Achieved", "time_unlocked": "2024-05-01T10:00:00Z"}
    await db.upsert_achievements("G1", [earned])
    await db.upsert_achievements("G1", [{**earned, "progress_state": "NotStarted", "time_unlocked": None}])
    conn = await get_connection()
    row = await (await conn.execute("SELECT progress_state, time_unlocked FROM achievements")).fetchone()
    assert tuple(row) == ("Achieved", "2024-05-01T10:00:00Z")


async def test_what_is_unlocked_while_xbox_forgets_is_fetched_from_the_game():
    """The list says 0 for all, but that one has played. The game itself still answers."""
    await _scan(_api())
    await _fetch_details()
    played = _api(gs=0, ach=0, last_played="2999-05-01T18:00:00Z")
    assert [(c["sync_type"], c["api_cost"]) for c in await _scan(dict(played))] == [("full", 1)]
    await _fetch_details(unlocked=6)
    assert (await db.get_game("G1"))["current_achievements"] == 6
    await _set_fetched("2999-05-01 19:00:00")
    assert await _scan(dict(played)) == [], "once, not at every look"
    assert (await db.get_game("G1"))["current_achievements"] == 6, "and the list doesn't take it back"
