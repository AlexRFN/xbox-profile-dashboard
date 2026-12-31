"""The limit in the API's response headers reaches every place that uses or shows one."""

import json
import re
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest

import database as db
import xbox_api
from sync.orchestrator import _unified_sync_inner


@pytest.fixture(autouse=True)
async def default_limit():
    yield
    await db.sync_rate_limit_from_headers({"x-ratelimit-spent": "0", "x-ratelimit-limit": "150"}, "/reset", 200)


async def _respond(spent, limit):
    headers = {"x-ratelimit-spent": str(spent), "x-ratelimit-limit": str(limit)}
    await db.sync_rate_limit_from_headers(headers, "/x", 200)


async def test_rate_limit_route_and_badge_show_the_live_limit(client):
    await _respond(spent=20, limit=300)
    assert client.get("/api/rate-limit").json() == {"used": 20, "limit": 300, "remaining": 280}
    badge = re.search(r'<span class="rate-limit-badge".*?</span>', client.get("/library").text, re.S)
    assert badge
    assert 'data-limit="300"' in badge[0]
    assert "20/300" in badge[0]


async def test_a_page_says_the_count_of_now(client):
    """It was kept with other page data for 30 s, and every page change put the old one back."""
    for spent in (20, 25):
        await _respond(spent=spent, limit=150)
        assert f"{spent}/150" in client.get("/library").text
    nav, toast = (Path(f"static/js/src/{n}.js").read_text(encoding="utf-8") for n in ("nav", "toast"))
    meta = nav.split("function _processSPAMeta(main) {")[1].split("\n}\n")[0]
    assert "refreshRateBadge();" in meta and "updateRateBadge" not in meta, "a page loaded ahead says an old one"
    assert "setInterval(refreshRateBadge, 30_000)" in toast


def test_badge_script_reads_the_limit_from_the_badge():
    js = Path("static/js/src/toast.js").read_text(encoding="utf-8")
    assert "/150" not in js
    assert "badge.dataset.limit" in js


async def test_blocked_request_names_the_live_limit():
    await _respond(spent=295, limit=300)
    with patch("xbox_api._client", object()), pytest.raises(xbox_api.RateLimitExceeded, match="295/300"):
        await xbox_api._get("/account")


async def test_unified_sync_uses_the_live_budget():
    await _respond(spent=200, limit=500)
    with patch("sync.orchestrator.get_all_games", new_callable=AsyncMock, side_effect=RuntimeError("reached")):
        events = [json.loads(e) async for e in _unified_sync_inner()]
    assert "reached" in events[-1]["message"]


async def test_scheduled_detail_sync_uses_the_live_budget(monkeypatch):
    import scheduler

    monkeypatch.setattr(scheduler, "in_use", lambda: True)

    await _respond(spent=200, limit=500)
    with patch("xbox_api.get_all_games", new_callable=AsyncMock, return_value=[]) as scan:
        await scheduler.scheduled_detail_sync()
    scan.assert_awaited_once()
