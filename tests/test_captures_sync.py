"""The captures sync against a fake Xbox and the real database."""

import json
from unittest.mock import AsyncMock, patch

import pytest

import database as db
from database.connection import get_connection
from sync.orchestrator import _unified_sync_inner
from sync.screenshots import _sync_screenshots_inner
from xbox_api import RateLimitExceeded


def _capture(cid, title="G1"):
    return {
        "screenshotId": cid,
        "titleId": title,
        "titleName": f"Game {title}",
        "dateTaken": "2024-05-01T10:00:00Z",
        "screenshotUris": [{"uriType": 2, "uri": f"https://x/{cid}.png", "fileSize": 5}],
        "thumbnails": [{"thumbnailType": 1, "uri": f"https://x/{cid}-s.png"}],
    }


class FakeXbox:
    """Pages of captures, newest first; the token of a page is its index."""

    def __init__(self, *pages, fail_at=None, error=None):
        self.pages = [[c if isinstance(c, dict) else _capture(c) for c in p] for p in pages]
        self.fail_at, self.error, self.calls = fail_at, error, 0

    async def __call__(self, token=None):
        index = int(token or 0)
        if index == self.fail_at and self.error:
            raise self.error
        self.calls += 1
        return self.pages[index], str(index + 1) if index + 1 < len(self.pages) else None


async def _sync(xbox, max_api_calls=0):
    with (
        patch("sync.screenshots.get_screenshots", new=xbox),
        patch("sync.screenshots.can_make_requests", return_value=True),
        patch("sync.screenshots.fire_and_forget", side_effect=lambda coro: coro.close()),
    ):
        return [json.loads(e) async for e in _sync_screenshots_inner(max_api_calls)][-1]


async def _saved():
    return sorted(await db.get_existing_screenshot_ids())


async def _log_row():
    cursor = await (await get_connection()).execute("SELECT * FROM sync_log ORDER BY id DESC LIMIT 1")
    return dict(await cursor.fetchone())


@pytest.fixture(autouse=True)
async def game():
    await db.upsert_games_bulk([{"title_id": "G1", "name": "Game G1"}])


async def test_upsert_screenshots_saves_and_updates():
    assert await db.upsert_screenshots([_capture("a")]) == 1
    await db.upsert_screenshots([{**_capture("a"), "views": 7}])
    (row,) = await db.get_screenshots_for_game("G1")
    assert row["download_uri"] == "https://x/a.png"
    assert row["thumbnail_small_uri"] == "https://x/a-s.png"
    assert row["file_size"] == 5
    assert row["view_count"] == 7


async def test_catch_up_stops_at_the_first_page_with_nothing_new():
    await _sync(FakeXbox(["c", "b"], ["a"]))
    xbox = FakeXbox(["d", "c"], ["b", "a"], ["never asked for"])
    finished = await _sync(xbox)
    assert finished["total_screenshots"] == 1
    assert xbox.calls == 2
    assert await _saved() == ["a", "b", "c", "d"]
    assert (await _log_row())["status"] == "success"


@pytest.mark.parametrize(
    "stopped",
    [
        {"max_api_calls": 1},
        {"error": RateLimitExceeded("budget")},
        {"error": RuntimeError("network")},
    ],
    ids=["budget", "rate limit", "error"],
)
async def test_run_that_stopped_early_is_completed_by_the_next(stopped):
    pages = ["d", "c"], ["b"], ["a"]
    error = stopped.get("error")
    first = await _sync(FakeXbox(*pages, fail_at=1 if error else None, error=error), stopped.get("max_api_calls", 0))
    assert await _saved() == ["c", "d"]
    assert first["total_screenshots"] == 2
    assert first.get("ok", True) is not bool(error)
    first_status = (await _log_row())["status"]

    await _sync(FakeXbox(*pages))
    assert await _saved() == ["a", "b", "c", "d"]

    caught_up = FakeXbox(*pages)
    await _sync(caught_up)
    assert caught_up.calls == 1
    assert first_status == ("failed" if error else "partial")


async def test_gap_from_before_the_mark_existed_is_filled_once():
    await db.upsert_screenshots([_capture("c"), _capture("b")])
    await _sync(FakeXbox(["c"], ["b"], ["a"]))
    assert await _saved() == ["a", "b", "c"]


async def test_run_that_got_nothing_does_not_make_the_next_one_read_everything():
    await _sync(FakeXbox(["b"], ["a"]))
    await _sync(FakeXbox(["b"], fail_at=0, error=RuntimeError("network")))
    xbox = FakeXbox(["b"], ["a"])
    await _sync(xbox)
    assert xbox.calls == 1


async def test_capture_of_an_unknown_game_waits_for_the_game():
    pages = ["d", _capture("pc", "PC")], ["c", _capture("new", "NEW")], ["b"], ["a"]
    finished = await _sync(FakeXbox(*pages))
    assert finished.get("ok", True)
    assert finished["total_screenshots"] == 4
    assert await _saved() == ["a", "b", "c", "d"]

    # Skipped captures do not keep a later run from stopping at the first page.
    xbox = FakeXbox(*pages)
    await _sync(xbox)
    assert xbox.calls == 1

    # The game arrives; its capture is on a page behind one that is already known.
    await db.upsert_games_bulk([{"title_id": "NEW", "name": "New Game"}])
    await _sync(FakeXbox(*pages))
    assert await _saved() == ["a", "b", "c", "d", "new"]

    xbox = FakeXbox(*pages)
    await _sync(xbox)
    assert xbox.calls == 1


async def test_failed_save_ends_with_a_failed_event_and_log_row():
    with patch("sync.screenshots.upsert_screenshots", new_callable=AsyncMock, side_effect=RuntimeError("disk full")):
        finished = await _sync(FakeXbox(["a"]))
    assert finished["type"] == "finished"
    assert finished["ok"] is False
    assert "disk full" in finished["message"]
    assert (await _log_row())["status"] == "failed"


async def test_failed_captures_make_the_full_sync_partial():
    with (
        patch("sync.orchestrator.snapshot_db", new_callable=AsyncMock),
        patch("sync.orchestrator.get_all_games", new_callable=AsyncMock, return_value=[]),
        patch("sync.orchestrator.sync_profile", new_callable=AsyncMock, return_value=True),
        patch("sync.orchestrator.sync_friends", new_callable=AsyncMock),
        patch("sync.orchestrator.fire_and_forget", side_effect=lambda coro: coro.close()),
        patch("sync.screenshots.get_screenshots", new=FakeXbox(["a"], fail_at=0, error=RuntimeError("network"))),
    ):
        finished = [json.loads(e) async for e in _unified_sync_inner()][-1]
    assert finished["status"] == "partial"
    cursor = await (await get_connection()).execute("SELECT * FROM sync_log WHERE sync_type = 'unified_sync'")
    assert "network" in (await cursor.fetchone())["error_message"]
