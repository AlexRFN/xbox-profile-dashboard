"""Tests for sync/games.py — pure logic functions.

Covers detect_changed_games (no I/O) and sync_game_selective dispatch
with all external calls mocked.  These are contract-level tests: they
verify that the change-detection algorithm correctly maps OpenXBL API
payload shapes to sync decisions, and that sync_game_selective routes
to the right code path for each sync_type.
"""

from unittest.mock import AsyncMock, patch

import pytest

from sync.games import (
    detect_changed_games,
    games_out_of_date,
    playtimes_to_ask,
    sync_game_numbers,
    sync_game_selective,
    sync_playtimes,
)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _api_game(
    title_id="G1",
    gs=100,
    total_gs=200,
    ach=5,
    total_ach=10,
    last_played="2024-05-01T00:00:00Z",
    progress=50.0,
):
    return {
        "title_id": title_id,
        "name": f"Game {title_id}",
        "current_gamerscore": gs,
        "total_gamerscore": total_gs,
        "current_achievements": ach,
        "total_achievements": total_ach,
        "last_played": last_played,
        "progress_percentage": progress,
    }


def _db_row(
    title_id="G1",
    gs=100,
    total_gs=200,
    ach=5,
    total_ach=10,
    last_played="2024-05-01T00:00:00Z",
    stats_last_fetched: str | None = "2024-06-01T00:00:00Z",
):
    return {
        "title_id": title_id,
        "current_gamerscore": gs,
        "total_gamerscore": total_gs,
        "current_achievements": ach,
        "total_achievements": total_ach,
        "last_played": last_played,
        "stats_last_fetched": stats_last_fetched,
    }


# ---------------------------------------------------------------------------
# detect_changed_games — new / never-fetched
# ---------------------------------------------------------------------------


def test_new_game_not_in_db():
    """Game absent from snapshot → sync_type='full', reason='new game'."""
    changes = detect_changed_games([_api_game()], {})
    assert len(changes) == 1
    assert changes[0]["sync_type"] == "full"
    assert changes[0]["reason"] == "new game"
    assert changes[0]["api_cost"] == 1


def test_game_never_fetched():
    """Game in DB but stats_last_fetched is None → 'never fetched'."""
    db = {"G1": _db_row(stats_last_fetched=None)}
    changes = detect_changed_games([_api_game()], db)
    assert len(changes) == 1
    assert changes[0]["reason"] == "never fetched"
    assert changes[0]["sync_type"] == "full"


# ---------------------------------------------------------------------------
# detect_changed_games — no-change (skip)
# ---------------------------------------------------------------------------


def test_no_changes_skipped():
    """Identical API and DB data → no changes."""
    db = {"G1": _db_row()}
    changes = detect_changed_games([_api_game()], db)
    assert changes == []


def test_empty_api_list():
    assert detect_changed_games([], {}) == []


def test_empty_both():
    assert detect_changed_games([], {"G1": _db_row()}) == []


# ---------------------------------------------------------------------------
# detect_changed_games — score / achievement diffs
# ---------------------------------------------------------------------------


def test_gamerscore_increase_triggers_full_sync():
    db = {"G1": _db_row(gs=50)}
    changes = detect_changed_games([_api_game(gs=100)], db)
    assert len(changes) == 1
    assert changes[0]["sync_type"] == "full"
    assert "current_gamerscore" in changes[0]["reason"]
    assert "50->100" in changes[0]["reason"]


def test_total_gamerscore_change_triggers_full_sync():
    db = {"G1": _db_row(total_gs=100)}
    changes = detect_changed_games([_api_game(total_gs=200)], db)
    assert len(changes) == 1
    assert "total_gamerscore" in changes[0]["reason"]


def test_achievement_count_increase():
    db = {"G1": _db_row(ach=3)}
    changes = detect_changed_games([_api_game(ach=5)], db)
    assert len(changes) == 1
    assert "current_achievements" in changes[0]["reason"]


def test_multiple_diffs_all_listed_in_reason():
    """When several fields change the reason string lists all of them."""
    db = {"G1": _db_row(gs=50, ach=3)}
    changes = detect_changed_games([_api_game(gs=100, ach=5)], db)
    assert len(changes) == 1
    reason = changes[0]["reason"]
    assert "current_gamerscore" in reason
    assert "current_achievements" in reason


# ---------------------------------------------------------------------------
# detect_changed_games — API quirk: total_achievements == 0 is ignored
# ---------------------------------------------------------------------------


def test_total_achievements_zero_api_not_a_change():
    """API returns total_achievements=0 even when achievements exist — must be ignored."""
    db = {"G1": _db_row(total_ach=10)}
    # API reports 0 — this is the known Xbox API quirk
    changes = detect_changed_games([_api_game(total_ach=0)], db)
    assert changes == []


def test_total_achievements_real_increase_is_a_change():
    """Non-zero total_achievements change IS meaningful."""
    db = {"G1": _db_row(total_ach=10)}
    changes = detect_changed_games([_api_game(total_ach=20)], db)
    assert len(changes) == 1
    assert "total_achievements" in changes[0]["reason"]


# ---------------------------------------------------------------------------
# detect_changed_games — last_played → stats_only
# ---------------------------------------------------------------------------


def test_last_played_change_is_stats_only():
    """Changed last_played with no score diffs → stats_only: the playtimes' call covers it."""
    db = {"G1": _db_row(last_played="2024-03-01T00:00:00Z")}
    changes = detect_changed_games([_api_game(last_played="2024-05-01T00:00:00Z")], db)
    assert len(changes) == 1
    assert changes[0]["sync_type"] == "stats_only"
    assert changes[0]["api_cost"] == 0
    assert changes[0]["reason"] == "last_played changed"


# ---------------------------------------------------------------------------
# detect_changed_games — played-after-last-fetch heuristic
# ---------------------------------------------------------------------------


def test_played_after_last_detail_fetch_triggers_full():
    """Game was played more recently than last detail sync → full re-fetch."""
    db = {
        "G1": _db_row(
            last_played="2024-05-01",
            stats_last_fetched="2024-04-01T00:00:00Z",
        )
    }
    # same last_played in API (no delta), but db_played > db_fetched
    changes = detect_changed_games([_api_game(last_played="2024-05-01")], db)
    assert len(changes) == 1
    assert changes[0]["sync_type"] == "full"
    assert "played after last detail sync" in changes[0]["reason"]


def test_fetched_after_played_no_change():
    """When last detail fetch is newer than last_played, no re-sync needed."""
    db = {
        "G1": _db_row(
            last_played="2024-04-01",
            stats_last_fetched="2024-05-01T00:00:00Z",
        )
    }
    changes = detect_changed_games([_api_game(last_played="2024-04-01")], db)
    assert changes == []


# ---------------------------------------------------------------------------
# detect_changed_games — sort order
# ---------------------------------------------------------------------------


def test_changes_sorted_by_last_played_descending():
    """Most recently played games should be processed first."""
    api = [
        _api_game("G1", last_played="2024-01-01T00:00:00Z"),
        _api_game("G2", last_played="2024-03-01T00:00:00Z"),
        _api_game("G3", last_played="2024-02-01T00:00:00Z"),
    ]
    changes = detect_changed_games(api, {})  # all new
    ids = [c["game"]["title_id"] for c in changes]
    assert ids == ["G2", "G3", "G1"]


def test_multiple_games_mixed_states():
    """Smoke: new + changed + unchanged games in one batch."""
    api = [
        _api_game("NEW"),
        _api_game("CHANGED", gs=200),
        _api_game("SAME"),
    ]
    db = {
        "CHANGED": _db_row("CHANGED", gs=100),
        "SAME": _db_row("SAME"),
    }
    changes = detect_changed_games(api, db)
    ids = {c["game"]["title_id"] for c in changes}
    assert "NEW" in ids
    assert "CHANGED" in ids
    assert "SAME" not in ids


# ---------------------------------------------------------------------------
# Playtimes — a hundred games in one call
# ---------------------------------------------------------------------------


def test_the_room_left_in_a_call_goes_to_games_without_a_playtime_then_to_the_last_played():
    api = [_api_game(f"G{i}", last_played=f"2024-01-{i:02}T00:00:00Z") for i in range(1, 7)]
    known = {f"G{i}": {**_db_row(f"G{i}"), "minutes_played": 0 if i == 2 else 60} for i in range(1, 7)}
    with patch("sync.games.PLAYTIME_BATCH", 4):
        assert playtimes_to_ask(api, [{"game": api[0]}], known) == ["G1", "G2", "G6", "G5"]
        assert playtimes_to_ask(api, [], known) == ["G2", "G6", "G5", "G4"]
        assert playtimes_to_ask(api, [{"game": g} for g in api[:4]], known) == ["G1", "G2", "G3", "G4"]


async def test_playtimes_are_fetched_by_the_hundred_and_a_failure_keeps_what_came():
    ids = [str(i) for i in range(250)]
    fetch = AsyncMock(side_effect=[{"0": 5}, {"100": 7}, ConnectionError("down")])
    with (
        patch("sync.games.get_playtimes", fetch),
        patch("sync.games.update_playtimes", new_callable=AsyncMock) as store,
    ):
        done, calls = await sync_playtimes(ids)
    assert [len(c.args[0]) for c in fetch.call_args_list] == [100, 100, 50]
    assert (done, calls) == (set(ids[:200]), 2)
    assert [c.args[0] for c in store.call_args_list] == [{"0": 5}, {"100": 7}]


@pytest.mark.parametrize("came", [True, False])
async def test_a_game_that_was_only_played_is_done_with_its_playtime(came):
    with patch("sync.games.mark_game_fetched", new_callable=AsyncMock) as mark:
        result = await sync_game_selective("G1", "stats_only", {"G1"} if came else set())
    assert (result.success, result.api_calls_used, mark.called) == (came, 0, came)


@pytest.mark.parametrize("came", [True, False])
async def test_a_changed_game_costs_one_call_after_the_playtimes(came):
    """Without its playtime the achievements are stored all the same, and the game stays due."""
    names = ("get_playtimes", "_merge_modern_achievements", "mark_game_fetched", "create_sync_log", "update_sync_log")
    mocks = {n: AsyncMock(return_value=(3, 1)) for n in names}
    with (
        patch.multiple("sync.games", **mocks, get_game=AsyncMock(return_value=None)),
        patch("sync.games.can_make_requests", return_value=True),
    ):
        result = await sync_game_selective("G1", "full", {"G1"} if came else set())
    assert (result.success, result.api_calls_used) == (came, 1)
    assert not mocks["get_playtimes"].called and mocks["_merge_modern_achievements"].called
    assert mocks["mark_game_fetched"].called is came


def test_the_games_fetched_longest_ago_are_fetched_again():
    api = [_api_game(i) for i in ("NEW", "RECENT", "OLD", "OLDER", "CHANGED", "X360")]
    api[-1]["devices"] = ["Xbox360"]
    fetched = {
        "RECENT": "2999-01-01",
        "OLD": "2024-02-01",
        "OLDER": "2024-01-01",
        "CHANGED": "2023-01-01",
        "X360": "2023-01-01",
    }
    known = {i: _db_row(i, stats_last_fetched=when + " 00:00:00") for i, when in fetched.items()}
    old = games_out_of_date(api, [{"game": api[4]}], known)
    assert [c["game"]["title_id"] for c in old] == ["OLDER", "OLD"]
    with patch("sync.games.REFRESH_GAMES", 1):
        assert len(games_out_of_date(api, [], known)) == 1


async def test_game_numbers_are_asked_for_by_the_six_and_never_fail_a_sync():
    fetch = AsyncMock(side_effect=[{"0": []}, RuntimeError("Xbox refused the request (400)")])
    with (
        patch("sync.games.get_game_numbers", fetch),
        patch("sync.games.set_game_numbers", new_callable=AsyncMock) as store,
    ):
        assert await sync_game_numbers([str(i) for i in range(14)]) == 1
    assert [len(c.args[0]) for c in fetch.call_args_list] == [6, 6] and store.call_count == 1
