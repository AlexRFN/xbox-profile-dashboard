"""The timeline's filters always have a list to fill, and an empty one says why."""

import pytest

import database as db

_NO_MATCH = "No events match your filters."
_EMPTY = "Your timeline is empty."
_URLS = ("/timeline", "/api/timeline/events")


async def _seed():
    await db.upsert_games_bulk([{"title_id": "TF1", "name": "Filter Game", "last_played": "2024-06-01T12:00:00Z"}])
    await db.upsert_achievements(
        "TF1",
        [
            {
                "achievement_id": "1",
                "name": "Ach",
                "gamerscore": 10,
                "progress_state": "Achieved",
                "time_unlocked": "2024-06-15T10:00:00Z",
                "rarity_category": "Common",
                "rarity_percentage": 80.0,
            }
        ],
    )
    await db.get_timeline_events()  # build the table now: a page's parallel queries may still read the old one


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "query", ["date_from=2020-01-01&date_to=2020-01-02", "event_type=completion", "game_search=nothing"]
)
async def test_filters_without_a_match_keep_the_list_and_say_so(client, query):
    await _seed()
    page = client.get(f"/timeline?{query}").text
    # Every filter swaps into #timeline: without it htmx drops the request and nothing works.
    assert page.count('id="timeline"') == 1
    for url in _URLS:
        html = client.get(f"{url}?page=1&{query}").text
        assert _NO_MATCH in html and _EMPTY not in html, url
        assert "timeline-month" not in html, url


def test_an_empty_library_asks_for_a_sync(client):
    for url in _URLS:
        html = client.get(f"{url}?page=1").text
        assert _EMPTY in html and _NO_MATCH not in html, url
    assert 'id="timeline"' in client.get("/timeline").text


@pytest.mark.asyncio
async def test_no_empty_state_beside_events_or_on_an_append(client):
    await _seed()
    for url in ("/timeline", "/api/timeline/events?page=1", "/api/timeline/events?page=2"):
        assert 'class="empty-state' not in client.get(url).text, url
    html = client.get("/api/timeline/events?page=1").text
    assert html.count("timeline-event-card") == 1 and 'datetime="2024-06-15"' in html, (
        "started and one unlock: one card"
    )


@pytest.mark.asyncio
async def test_a_picture_that_has_to_be_downloaded_waits_its_turn(client, tmp_path, monkeypatch):
    """Xbox sends icons of up to 4 MB: a screenful of them held every connection, and the list waited behind."""
    from routers import img

    monkeypatch.setattr(img, "CACHE_DIR", tmp_path)
    await db.upsert_games_bulk([{"title_id": "TF1", "name": "Filter Game", "last_played": "2024-06-01T12:00:00Z"}])
    url = "https://images-eds-ssl.xboxlive.com/image?url=abc"
    ach = {"achievement_id": "1", "name": "Ach", "gamerscore": 10, "progress_state": "Achieved"}
    ach |= {"time_unlocked": "2024-06-15T10:00:00Z", "media_assets": [{"url": url}]}
    await db.upsert_achievements("TF1", [ach])
    await db.get_timeline_events()
    assert '<img data-late="/img?u=' in client.get("/api/timeline/events?page=1").text
    (tmp_path / f"{img._cache_key(url, 96)}.webp").write_bytes(b"x")
    assert "data-late" not in client.get("/api/timeline/events?page=1").text


@pytest.mark.asyncio
async def test_the_months_card_comes_with_the_page(client):
    await _seed()
    page = client.get("/timeline").text
    assert 'id="month-summary" data-month="2024-06"' in page and page.count("Top game") == 2, "shown, and in its month"
