"""Closing a sync stream stops its work before the lock is released, and its log row says so."""

import asyncio
import json
from unittest.mock import AsyncMock, patch

import anyio
import pytest

import database as db
from database.connection import get_connection
from database.setup import init_db
from main import app
from models import SyncResult
from sync import sync_screenshots, unified_sync
from sync.core import is_sync_running
from sync.games import sync_game_details


async def _statuses():
    cursor = await (await get_connection()).execute("SELECT status FROM sync_log ORDER BY id")
    return [r["status"] for r in await cursor.fetchall()]


@pytest.fixture
def slow_sync():
    """A unified sync of two games: one is done at once, the other never ends. Yields what became of it."""
    games = [{"title_id": t, "name": t} for t in ("QUICK", "SLOW")]
    seen = {}

    async def fetch(title_id, _sync_type, _playtimes):
        if title_id == "SLOW":
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                seen["lock held when stopped"] = is_sync_running()
                raise
        return SyncResult(success=True, message="ok")

    with (
        patch("sync.orchestrator.get_all_games", new_callable=AsyncMock, return_value=games),
        patch("sync.orchestrator.snapshot_db", new_callable=AsyncMock),
        patch("sync.orchestrator.sync_profile", new_callable=AsyncMock, return_value=1),
        patch("sync.orchestrator.sync_friends", new_callable=AsyncMock),
        patch("sync.orchestrator.sync_game_selective", new=fetch),
        patch("sync.orchestrator.sync_playtimes", new_callable=AsyncMock, return_value=(set(), 0)),
    ):
        yield seen


async def test_closed_stream_stops_the_running_games(slow_sync):
    stream = unified_sync()
    async for item in stream:
        if json.loads(item)["type"] == "progress":
            break
    await stream.aclose()
    assert slow_sync == {"lock held when stopped": True}
    assert not is_sync_running()
    assert await _statuses() == ["failed"]


async def test_cancelled_request_stops_the_running_games(slow_sync):
    """Starlette cancels through anyio, which cancels every later await of the task again."""
    waiting = asyncio.Event()

    async def request():
        async for item in unified_sync():
            if json.loads(item)["type"] == "progress":
                waiting.set()

    async with anyio.create_task_group() as tg:
        tg.start_soon(request)
        await waiting.wait()
        await asyncio.sleep(0)
        tg.cancel_scope.cancel()
    assert slow_sync == {"lock held when stopped": True}
    assert not is_sync_running()
    assert await _statuses() == ["failed"]


async def test_browser_that_disconnects_stops_the_sync(slow_sync):
    """The same through the app itself: middleware, StreamingResponse and all."""
    progress = asyncio.Event()
    asked = False

    async def receive():
        nonlocal asked
        if not asked:
            asked = True
            return {"type": "http.request", "body": b"", "more_body": False}
        await progress.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        if b"progress" in message.get("body", b""):
            progress.set()

    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": "/api/sync",
        "raw_path": b"/api/sync",
        "query_string": b"",
        "root_path": "",
        "headers": [],
        "client": ("test", 1),
        "server": ("test", 80),
    }
    await app(scope, receive, send)
    while is_sync_running():
        await asyncio.sleep(0.01)
    assert slow_sync == {"lock held when stopped": True}
    assert await _statuses() == ["failed"]


async def test_closed_captures_stream_marks_its_row():
    stream = sync_screenshots()
    await anext(stream)
    await stream.aclose()
    assert not is_sync_running()
    assert await _statuses() == ["failed"]


async def test_close_after_the_end_leaves_a_finished_row_alone():
    with (
        patch("sync.screenshots.get_screenshots", new_callable=AsyncMock, return_value=([], None)),
        patch("sync.screenshots.can_make_requests", return_value=True),
    ):
        stream = sync_screenshots()
        async for item in stream:
            if json.loads(item)["type"] == "finished":
                break
        await stream.aclose()
    assert await _statuses() == ["success"]


async def test_cancelled_game_fetch_marks_its_row():
    started = asyncio.Event()

    async def hang(*_args):
        started.set()
        await asyncio.sleep(60)

    with (
        patch("sync.games.get_playtimes", new=hang),
        patch("sync.games._merge_modern_achievements", new=hang),
        patch("sync.games.can_make_requests", return_value=True),
    ):
        task = asyncio.create_task(sync_game_details("G1"))
        await started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert await _statuses() == ["failed"]


async def test_startup_marks_rows_left_running_by_a_crash():
    await db.create_sync_log("unified_sync")
    done = await db.create_sync_log("unified_sync")
    await db.update_sync_log(done, "success")
    await init_db()
    assert await _statuses() == ["failed", "success"]
