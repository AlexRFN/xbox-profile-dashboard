"""Integration tests for page routes (HTML responses via TestClient).

These tests verify that each page renders without crashing given a clean or
seeded database. They check status codes and basic HTML structure, not the
visual output.
"""

import re

import pytest

import database as db

# ---------------------------------------------------------------------------
# Shared game/achievement seed data
# ---------------------------------------------------------------------------

_GAME = {
    "title_id": "PG001",
    "name": "Page Test Game",
    "display_image": "https://example.com/img.png",
    "current_gamerscore": 100,
    "total_gamerscore": 1000,
    "progress_percentage": 10,
    "current_achievements": 2,
    "total_achievements": 20,
    "last_played": "2024-06-01T12:00:00Z",
    "is_gamepass": True,
}

_ACH = {
    "achievement_id": "PA1",
    "title_id": "PG001",
    "name": "Page Ach",
    "description": "A description",
    "locked_description": "???",
    "gamerscore": 10,
    "progress_state": "Achieved",
    "time_unlocked": "2024-06-15T10:00:00Z",
    "rarity_category": "Common",
    "rarity_percentage": 80.0,
    "media_assets": None,
    "is_secret": False,
}


# ---------------------------------------------------------------------------
# / — Profile/dashboard page
# ---------------------------------------------------------------------------


def test_dashboard_empty_db(client):
    resp = client.get("/")
    assert resp.status_code == 200
    assert "text/html" in resp.headers["content-type"]


@pytest.mark.asyncio
async def test_dashboard_with_data(client):
    await db.upsert_games_bulk([_GAME])
    await db.upsert_achievements("PG001", [_ACH])
    resp = client.get("/")
    assert resp.status_code == 200


# ---------------------------------------------------------------------------
# /library
# ---------------------------------------------------------------------------


def test_library_empty(client):
    resp = client.get("/library")
    assert resp.status_code == 200


@pytest.mark.asyncio
async def test_library_with_games(client):
    await db.upsert_games_bulk([_GAME])
    resp = client.get("/library")
    assert resp.status_code == 200


def test_library_with_filters(client):
    resp = client.get("/library?q=halo&status=playing&sort_by=name&sort_dir=asc")
    assert resp.status_code == 200


def _filter_row(html: str, row_id: str) -> tuple[str, dict[str, str]]:
    """The row's opening tag and {select name: select opening tag} for a filter row."""
    m = re.search(rf'(<div[^>]*id="{row_id}"[^>]*>)(.*?)\n\s*</div>\s*\n', html, re.S)
    assert m, f"#{row_id} not rendered"
    selects = {s.group(1): s.group(0) for s in re.finditer(r'<select\s+name="(\w+)"[^>]*>', m.group(0))}
    return m.group(1), selects


def test_library_filter_row_declares_chip_roles(client):
    """The chip row (filterbar.js) is driven by data-fb* roles on the native selects,
    which must keep rendering with the restored value selected."""
    resp = client.get("/library?status=playing&sort_by=name&sort_dir=asc")
    assert resp.status_code == 200
    row, sel = _filter_row(resp.text, "filters")
    assert "data-filterbar" in row
    for name, label in (
        ("status", "Status"),
        ("completion", "Completion"),
        ("platform", "Platform"),
        ("gamepass", "Game Pass"),
    ):
        assert 'data-fb="filter"' in sel[name], name
        assert f'data-fb-label="{label}"' in sel[name], name
    assert 'data-fb="sort"' in sel["sort_by"]
    assert 'data-fb-dir="sort_dir"' in sel["sort_by"]
    assert 'data-fb-asc="name"' in sel["sort_by"]
    assert 'data-fb="dir"' in sel["sort_dir"]
    assert 'value="playing" selected' in resp.text


# ---------------------------------------------------------------------------
# /game/{title_id}
# ---------------------------------------------------------------------------


def test_game_detail_404_for_unknown(client):
    resp = client.get("/game/UNKNOWN_TITLE_99999")
    assert resp.status_code == 404


@pytest.mark.asyncio
async def test_game_detail_with_seeded_game(client):
    await db.upsert_games_bulk([_GAME])
    resp = client.get("/game/PG001")
    assert resp.status_code == 200


# ---------------------------------------------------------------------------
# /timeline
# ---------------------------------------------------------------------------


def test_timeline_empty(client):
    resp = client.get("/timeline")
    assert resp.status_code == 200


@pytest.mark.asyncio
async def test_timeline_with_events(client):
    await db.upsert_games_bulk([_GAME])
    await db.upsert_achievements("PG001", [_ACH])
    resp = client.get("/timeline")
    assert resp.status_code == 200


def test_timeline_with_filters(client):
    resp = client.get("/timeline?event_type=achievement&game_search=Halo")
    assert resp.status_code == 200


def test_timeline_filter_row_declares_chip_roles(client):
    """Events is a filter chip; the date pill + Clear button are gone (the Date chip and
    Clear all are built by filterbar.js/timeline.js), the calendar stays."""
    resp = client.get("/timeline?event_type=achievement&date_from=2024-05-01&date_to=2024-05-09")
    assert resp.status_code == 200
    row, sel = _filter_row(resp.text, "timeline-filters")
    assert "data-filterbar" in row
    assert 'data-fb="filter"' in sel["event_type"] and 'data-fb-label="Events"' in sel["event_type"]
    assert 'class="filter-pill' not in resp.text
    assert "clearTimelineFilters()" not in resp.text
    assert 'id="timeline-date-from" value="2024-05-01"' in resp.text
    assert 'id="calendar-dropdown"' in resp.text


def test_timeline_date_param_compat(client):
    """Single ?date= param should be converted to date_from/date_to."""
    resp = client.get("/timeline?date=2024-05-15")
    assert resp.status_code == 200


# ---------------------------------------------------------------------------
# /achievements
# ---------------------------------------------------------------------------


def test_achievements_empty(client):
    resp = client.get("/achievements")
    assert resp.status_code == 200


@pytest.mark.asyncio
async def test_achievements_with_data(client):
    await db.upsert_games_bulk([_GAME])
    await db.upsert_achievements("PG001", [_ACH])
    resp = client.get("/achievements")
    assert resp.status_code == 200


def test_achievements_with_filters(client):
    resp = client.get("/achievements?q=kill&rarity=Common&sort=date_desc")
    assert resp.status_code == 200


@pytest.mark.asyncio
async def test_almost_there_shows_remaining_from_stored_achievements(client):
    """Xbox can report totalAchievements=0: 'Almost There' showed '-46 left'."""
    await db.upsert_games_bulk(
        [
            {
                "title_id": "NCP",
                "name": "Zero Total",
                "progress_percentage": 94,
                "current_achievements": 2,
                "total_achievements": 0,
            }
        ]
    )
    await db.upsert_achievements(
        "NCP",
        [
            {"achievement_id": f"x{i}", "name": f"X{i}", "progress_state": "Achieved" if i < 2 else "NotStarted"}
            for i in range(3)
        ],
    )
    resp = client.get("/achievements")
    assert resp.status_code == 200
    left = re.findall(r'lib-grid-left">\s*(-?\d+) left', resp.text)
    assert left == ["1"] and "Next: X2<" in resp.text


@pytest.mark.asyncio
async def test_achievements_filter_row_declares_chip_roles(client):
    """Rarity/Status/Game are filter chips (Game's menu searchable), Group a display
    chip, Sort a plain sort chip (its options already carry their direction)."""
    await db.upsert_games_bulk([_GAME])
    await db.upsert_achievements("PG001", [_ACH])
    resp = client.get("/achievements?game=PG001")
    assert resp.status_code == 200
    row, sel = _filter_row(resp.text, "ach-filters")
    assert "data-filterbar" in row
    for name, label in (("rarity", "Rarity"), ("status", "Status"), ("game", "Game")):
        assert 'data-fb="filter"' in sel[name], name
        assert f'data-fb-label="{label}"' in sel[name], name
    assert "data-fb-search" in sel["game"]
    assert 'data-fb="display"' in sel["group"] and 'data-fb-label="Group"' in sel["group"]
    assert 'data-fb="sort"' in sel["sort"] and "data-fb-dir" not in sel["sort"]
    assert 'value="PG001" selected' in resp.text


# ---------------------------------------------------------------------------
# /captures
# ---------------------------------------------------------------------------


def test_captures_empty(client):
    resp = client.get("/captures")
    assert resp.status_code == 200


# ---------------------------------------------------------------------------
# /friends
# ---------------------------------------------------------------------------


def test_friends_empty_triggers_auto_fetch(client):
    resp = client.get("/friends")
    assert resp.status_code == 200


@pytest.mark.asyncio
async def test_friends_with_data(client, monkeypatch):
    monkeypatch.setattr("xbox_api.GAMERTAG", None)  # Xbox hasn't said yet who this is
    await db.upsert_friends(
        [
            {
                "xuid": "9876543210",
                "gamertag": "TestFriend",
                "displayPicRaw": "",
                "gamerScore": 1000,
                "presenceState": "Online",
                "presenceText": "Playing",
                "isFavorite": False,
            },
            {
                "xuid": "2",
                "gamertag": "InMyGame",
                "gamerScore": 5,
                "presenceState": "Online",
                "presenceDetails": [{"IsGame": True, "TitleId": "77", "PresenceText": "Halo"}],
            },
            {"xuid": "3", "gamertag": "WasInIt", "gamerScore": 4, "presenceText": "Last seen 3d ago: halo"},
        ]
    )
    await db.upsert_games_bulk(
        [{"title_id": "77", "name": "Halo", "display_image": "https://store-images.s-microsoft.com/image/h"}]
    )
    resp = client.get("/friends")
    assert resp.status_code == 200
    # The card and the row both lead to the game, and carry its cover for the way there (dive.js).
    card = resp.text.split('class="friend-card', 1)[0].rsplit("<a ", 1)[1]
    assert 'hx-get="/game/77"' in card
    row = resp.text.split('class="friend-did"', 1)[1].split("</a>", 1)[0]
    assert 'hx-get="/game/77"' in row and "<img" in row and "halo" in row
    assert 'class="friend-avatar friend-initial" aria-hidden="true">T<' in resp.text, "no picture: the initial"


# ---------------------------------------------------------------------------
# htmx partial routes
# ---------------------------------------------------------------------------


def test_library_table_partial(client):
    resp = client.get("/api/library/table")
    assert resp.status_code == 200


def test_library_grid_partial(client):
    resp = client.get("/api/library/grid")
    assert resp.status_code == 200


def test_achievements_grid_partial(client):
    resp = client.get("/api/achievements/grid")
    assert resp.status_code == 200


def test_timeline_events_partial(client):
    resp = client.get("/api/timeline/events")
    assert resp.status_code == 200


def test_heatmap_partial_rolling(client):
    resp = client.get("/api/heatmap?year=rolling")
    assert resp.status_code == 200


def test_heatmap_partial_invalid_year(client):
    resp = client.get("/api/heatmap?year=badvalue")
    assert resp.status_code == 400


def test_captures_grid_partial(client):
    resp = client.get("/api/captures/grid")
    assert resp.status_code == 200


def test_captures_by_game_partial(client):
    resp = client.get("/api/captures/by-game")
    assert resp.status_code == 200


async def test_by_game_reuses_only_current_html(client, monkeypatch):
    import database as db
    from helpers import templates

    monkeypatch.setattr(templates.env, "auto_reload", False)
    real = db.get_screenshots_by_game
    reads = []

    async def counted():
        groups = await real()
        reads.append(len(groups))
        return groups

    monkeypatch.setattr(db, "get_screenshots_by_game", counted)
    url = "/api/captures/by-game"
    game = {"title_id": "P", "name": "Preview", "display_image": "https://example.com/first.png"}
    await db.upsert_games_bulk([game])
    assert "No captures yet" in client.get(url).text
    shot = {"screenshotId": "one", "titleId": "P", "titleName": "Preview", "dateTaken": "2026-03-01T10:00:00Z"}
    await db.upsert_screenshots([shot])
    first = client.get(url)
    assert 'data-content-id="one"' in first.text and "first.png" in first.text
    warm = client.get(url, headers={"Accept-Encoding": "identity"})
    assert warm.content == first.content and "no-store" in warm.headers["cache-control"]
    assert reads == [0, 1]

    await db.upsert_games_bulk([{**game, "display_image": "https://example.com/next.png"}])
    assert "next.png" in client.get(url).text
    await db.upsert_screenshots([{**shot, "screenshotId": "two"}])
    assert 'data-content-id="two"' in client.get(url).text
    monkeypatch.setattr(templates.env, "auto_reload", True)
    client.get(url)
    assert reads == [0, 1, 1, 1, 1]


async def test_by_game_sync_during_a_read_does_not_restore_stale_html(client, monkeypatch):
    import database as db
    from helpers import templates

    monkeypatch.setattr(templates.env, "auto_reload", False)
    real = db.get_screenshots_by_game
    await db.upsert_games_bulk([{"title_id": "P", "name": "Preview"}])

    async def while_reading():
        groups = await real()
        await db.upsert_screenshots([{"screenshotId": "new", "titleId": "P", "titleName": "Preview"}])
        return groups

    monkeypatch.setattr(db, "get_screenshots_by_game", while_reading)
    assert "No captures yet" in client.get("/api/captures/by-game").text
    monkeypatch.setattr(db, "get_screenshots_by_game", real)
    assert 'data-content-id="new"' in client.get("/api/captures/by-game").text


def test_captures_game_expand_partial(client):
    resp = client.get("/api/captures/game/PG001")
    assert resp.status_code == 200


async def test_captures_of_a_game_come_in_pages_without_gaps(client):
    import database as db

    conn = await db.get_connection()
    await conn.execute("INSERT INTO games (title_id, name) VALUES ('SHOTS', 'Shots')")
    # Same second for all: the order must still be the same on every request.
    await conn.executemany(
        "INSERT INTO screenshots (content_id, title_id, title_name, capture_date, thumbnail_large_uri)"
        " VALUES (?, 'SHOTS', 'Shots', '2026-01-01T00:00:00Z', 'https://example.com/a.png')",
        [(f"s{i:02}",) for i in range(20)],
    )
    await conn.commit()

    def ids(html):
        return re.findall(r'data-content-id="(s\d\d)"', html)

    closed = ids(client.get("/api/captures/by-game").text)
    pages = [ids(client.get(f"/api/captures/game/SHOTS?offset={o}&limit=7").text) for o in (6, 13)]
    assert closed + pages[0] + pages[1] == [f"s{i:02}" for i in range(20)]


# ---------------------------------------------------------------------------
# Export routes
# ---------------------------------------------------------------------------


def test_export_csv_empty(client):
    resp = client.get("/api/export/csv")
    assert resp.status_code == 200
    assert "text/csv" in resp.headers["content-type"]


@pytest.mark.asyncio
async def test_export_csv_with_data(client):
    await db.upsert_games_bulk([_GAME])
    resp = client.get("/api/export/csv")
    assert resp.status_code == 200
    text = resp.text
    assert "Page Test Game" in text


def test_export_json_empty(client):
    resp = client.get("/api/export/json")
    assert resp.status_code == 200
    assert resp.json() == []


@pytest.mark.asyncio
async def test_export_json_with_data(client):
    await db.upsert_games_bulk([_GAME])
    resp = client.get("/api/export/json")
    assert resp.status_code == 200
    data = resp.json()
    assert any(g["name"] == "Page Test Game" for g in data)


# ---------------------------------------------------------------------------
# Stats / misc API routes
# ---------------------------------------------------------------------------


def test_monthly_activity_api(client):
    resp = client.get("/api/activity/month?year=2024&month=6")
    assert resp.status_code == 200


def test_games_index_api(client):
    resp = client.get("/api/games/index")
    assert resp.status_code == 200
    assert isinstance(resp.json(), list)


def test_random_backlog_no_games(client):
    resp = client.get("/api/random-backlog")
    assert resp.status_code == 200
    assert resp.json()["found"] is False


@pytest.mark.asyncio
async def test_random_backlog_with_backlog_game(client):
    game = dict(_GAME, title_id="BL001", name="Backlog Game")
    await db.upsert_games_bulk([game])
    await db.update_tracking("BL001", status="backlog")
    resp = client.get("/api/random-backlog")
    assert resp.status_code == 200
    body = resp.json()
    assert body["found"] is True
    assert body["title_id"] == "BL001"


# ---------------------------------------------------------------------------
# Capture download SSRF guard
# ---------------------------------------------------------------------------


def test_capture_download_rejects_non_xbox_domain(client):
    resp = client.get("/api/captures/download?url=https://evil.com/file.png&filename=test.png")
    assert resp.status_code == 403


def test_capture_download_rejects_non_https(client):
    resp = client.get("/api/captures/download?url=ftp://gameclips.xboxlive.com/file.png")
    assert resp.status_code == 403


def test_capture_download_rejects_userinfo_ssrf(client):
    resp = client.get("/api/captures/download?url=https://evil.com@gameclips.xboxlive.com/f.png")
    assert resp.status_code == 403


@pytest.mark.asyncio
async def test_game_page_uses_the_shared_achievement_grid(client):
    """One game's achievements come in pages, through the Achievements page's own grid."""
    from config import ACHIEVEMENTS_PAGE_SIZE

    n = ACHIEVEMENTS_PAGE_SIZE + 5
    await db.upsert_games_bulk([{"title_id": "GPX1", "name": "Paged Game"}])
    await db.upsert_achievements(
        "GPX1",
        [
            {
                "achievement_id": str(i),
                "name": f"Ach {i}",
                "description": "",
                "gamerscore": 5,
                "progress_state": "Achieved" if i < 3 else "NotStarted",
                "time_unlocked": "2024-01-01T00:00:00Z" if i < 3 else "0001-01-01T00:00:00Z",
            }
            for i in range(n)
        ],
    )
    assert await db.get_achievement_counts("GPX1") == (3, n)
    assert await db.get_achievement_counts("NOPE") == (0, 0)

    html = client.get("/game/GPX1").text
    assert html.count('class="entry ach-row') == ACHIEVEMENTS_PAGE_SIZE
    # Two panes, not one for each achievement.
    assert re.findall(r'class="ach-group [^>]*data-key="(\w+)"', html) == ["unlocked", "locked"]
    assert f"3<small>/{n}</small>" in html
    assert 'id="ach-sentinel"' in html, "the rest loads on scroll"
    assert 'id="lightbox"' in html, "captures on this page open the viewer"
    assert 'id="track-card"' in html and "Save Tracking" not in html
    # The date comes from the app's own glass calendar, not the browser's.
    assert 'type="date"' not in html and "DatePicker.toggle(this)" in html

    # On its own page a card is not a link to that page; in the browse grid it is.
    more = client.get("/api/achievements/grid?game=GPX1&in_game=1&page=2").text
    assert more.count('class="entry ach-row') == 5 and '<a href="/game/GPX1"' not in more
    assert '<a href="/game/GPX1"' in client.get("/api/achievements/grid?game=GPX1").text


async def _seed_rarities():
    await db.upsert_games_bulk([{"title_id": t, "name": n} for t, n in (("R1", "Zelda"), ("R2", "Alpha"))])

    def ach(i, pct, day, state="Achieved", **more):
        when = f"2026-01-{day:02}T12:00:00Z" if state == "Achieved" else "0001-01-01T00:00:00Z"
        return {"achievement_id": str(i), "name": f"A{i}", "progress_state": state, "gamerscore": 10,
                "rarity_category": "Rare", "rarity_percentage": pct, "time_unlocked": when, **more}  # fmt: skip

    await db.upsert_achievements("R1", [ach(1, 0.4, 9), ach(2, 3, 8), ach(3, 12.5, 4)])
    await db.upsert_achievements("R2", [ach(4, 7, 6), ach(5, 60, 0, "NotStarted"), ach(6, None, 5)])


@pytest.mark.asyncio
async def test_rarity_goes_by_the_share_of_players(client):
    # Xbox says Common or Rare and nothing else: two of the four choices never found anything.
    await _seed_rarities()
    names = lambda html: re.findall(r"<b>(A\d)</b>", html)  # noqa: E731
    found = {
        r: names(client.get(f"/api/achievements/grid?rarity={r}").text) for r in ("legendary", "epic", "rare", "common")
    }
    assert found == {"legendary": ["A1"], "epic": ["A2"], "rare": ["A4"], "common": ["A6", "A3", "A5"]}
    page = client.get("/achievements").text
    assert re.findall(r"rarity-bar-(\w+)\" style=\"flex-grow: (\d)", page) == [
        ("legendary", "1"), ("epic", "1"), ("rare", "1"), ("common", "2"),
    ]  # fmt: skip


@pytest.mark.asyncio
async def test_a_run_of_one_game_is_one_pane(client):
    await _seed_rarities()
    html = client.get("/api/achievements/grid").text
    # Zelda, Alpha, Zelda again, and what is still locked at the end.
    assert re.findall(r'class="ach-group [^>]*data-key="(\w+)"', html) == ["R1", "R2", "R1", "R2"]
    assert html.count('class="entry ach-row"') == 5 and html.count('class="entry ach-row is-locked"') == 1
    assert "ach-grid-card" not in html, "no pane for each achievement"
    # In any other order every achievement stands for itself; on a game's own page it is unlocked or not.
    assert "ach-group" not in client.get("/api/achievements/grid?sort=gs_desc").text
    own = client.get("/api/achievements/grid?game=R2&in_game=1").text
    assert re.findall(r'data-key="(\w+)"', own) == ["unlocked", "locked"]


@pytest.mark.asyncio
async def test_a_games_page_says_what_is_easiest_next(client):
    def ach(i, pct, state="NotStarted", **more):
        return {"achievement_id": i, "name": i, "progress_state": state, "gamerscore": 10, "rarity_percentage": pct,
                "time_unlocked": "2026-01-02T12:00:00Z" if state == "Achieved" else "", **more}  # fmt: skip

    await db.upsert_games_bulk([{"title_id": "N1", "name": "Next"}, {"title_id": "N2", "name": "Done"}])
    await db.upsert_achievements(
        "N1", [ach("Got", 90, "Achieved"), ach("Hard", 1.5), ach("Easy", 40), ach("Hidden", 20, is_secret=True)]
    )
    await db.upsert_achievements("N2", [ach("All", 90, "Achieved")])
    page = client.get("/game/N1").text
    side = page.split('class="sidebar-widget ach-next', 1)[1].split("</aside>", 1)[0]
    assert re.findall(r"<b>([^<]+)</b>", side) == ["Easy", "Secret achievement", "Hard"] and "3 left" in side
    # The list has them in that order as well, after what is unlocked.
    rows = page.split('id="ach-grid-wrap"', 1)[1].split("<aside", 1)[0]
    assert re.findall(r"<b>([^<]+)</b>", rows) == ["Got", "Easy", "Secret achievement", "Hard"]
    assert "ach-next" not in client.get("/game/N2").text, "nothing is left"


@pytest.mark.asyncio
async def test_what_is_empty_takes_no_room_on_a_games_page(client):
    await db.upsert_games_bulk([{"title_id": "T1", "name": "Mine"}])
    hidden = 'id="track-when" style="display:none"'
    card = lambda: client.get("/game/T1").text.split("<!-- Yours", 1)[1].split("</textarea>", 1)[0]  # noqa: E731
    assert hidden in card() and "has-notes" not in card()
    await db.update_tracking("T1", status="finished", notes="Good one")
    assert hidden not in card() and "track-card tracking-form has-notes" in card()
    # A day that is set stays in sight, whatever the status.
    await db.update_tracking("T1", status="playing", finished_date="2026-01-02")
    assert hidden not in card()


async def _seed_captures(rows):
    """[(id, title_id, "2026-06-03T12:00")] with their games."""
    await db.upsert_games_bulk([{"title_id": t, "name": f"Game {t}"} for t in {r[1] for r in rows}])
    await db.upsert_screenshots(
        [
            {
                "screenshotId": i,
                "titleId": t,
                "titleName": f"Game {t}",
                "dateTaken": f"{when}:00Z",
                "screenshotUris": [{"uriType": 2, "uri": f"https://x.media.xboxlive.com/{i}.png"}],
            }
            for i, t, when in rows
        ]
    )


@pytest.mark.asyncio
async def test_captures_come_by_month_and_in_it_by_game(client):
    await _seed_captures(
        [
            ("a", "1", "2026-06-20T12:00"),
            ("b", "2", "2026-06-12T12:00"),
            ("c", "1", "2026-06-03T12:00"),
            ("d", "2", "2026-05-09T12:00"),
        ]
    )

    def shown(html):
        return re.findall(r'(?:data-month|data-run|data-content-id)="([^"]+)"', html)

    page = client.get("/captures").text
    # A game's tile, then its pictures of that month: "c" is older than "b", and stands with "a".
    assert shown(page) == ["2026-06", "1", "a", "c", "2", "b", "2026-05", "2", "d"]
    assert (
        "<span>Jun 3 to 20</span><span>2 captures</span>" in page
        and "<span>3 captures</span>" in page
        and "<span>2 games</span>" in page
    )
    assert '<option value="2026-05">May 2026 (1)</option>' in page
    grid = "/api/captures/grid?"
    assert shown(client.get(grid + "sort=date_asc").text) == ["2026-05", "2", "d", "2026-06", "1", "c", "a", "2", "b"]
    assert shown(client.get(grid + "game=2").text) == ["2026-06", "2", "b", "2026-05", "2", "d"]
    assert shown(client.get(grid + "month=2026-05").text) == ["2026-05", "2", "d"]
    assert "No captures match" in client.get(grid + "game=2&month=2026-01").text
    # The cover grows under the pointer: .reveal-item cut its corners off.
    assert 'class="captures-run anim-pop"' in page
    # The game page leads here: its captures only, the choice shown in the filter, all months still to choose.
    own = client.get("/captures?game=2").text
    assert shown(own) == ["2026-06", "2", "b", "2026-05", "2", "d"] and "4 screenshots" in own
    assert '<option value="2" selected>' in own and '<option value="2026-06">June 2026 (3)</option>' in own


@pytest.mark.asyncio
async def test_the_profile_says_nothing_twice(client):
    await _seed_captures([(f"c{n}", "1", f"2026-06-{n + 1:02}T12:00") for n in range(7)])
    await db.upsert_games_bulk(
        [{"title_id": "1", "name": "Game 1", "current_gamerscore": 500, "last_played": "2026-06-07"}]
    )
    await db.upsert_friends(
        [{"xuid": str(n), "gamertag": f"F{n}", "gamerScore": s} for n, s in enumerate((900, 501, 20))]
    )
    page = client.get("/").text
    # Its five newest captures with the viewer for them, and the place among friends.
    assert re.findall(r'data-content-id="(c\d)"', page) == ["c6", "c5", "c4", "c3", "c2"] and 'id="lightbox"' in page
    assert re.search(r'"v">#3</div>\s*<div class="l">Among 3 friends', page)
    assert "profile-kpi" not in page and "perfectionist" not in page


async def test_a_long_list_waits_in_a_template(client):
    """The browser keeps what is in one without styling or drawing it: with 1,000 friends all of them were (infinite.js)."""
    await db.upsert_friends([{"xuid": str(i), "gamertag": f"Friend {i}", "gamerScore": i} for i in range(150)])
    before, rest = client.get("/friends").text.split('<template data-rest="40">', 1)
    rest, after = rest.split("</template>", 1)
    assert (before.count('<li class="entry"'), rest.count('<li class="entry"')) == (40, 110)
    assert "<template data-rest" not in after


async def test_a_game_many_friends_play_names_four_of_them(client):
    """With ten in it the card was as tall as the window, and those beside it empty."""
    playing = {"PresenceText": "Halo", "IsGame": True, "IsPrimary": True, "TitleId": "9"}
    await db.upsert_friends(
        [
            {
                "xuid": str(i),
                "gamertag": f"Friend{i}",
                "gamerScore": 100 - i,
                "presenceState": "Online",
                "presenceDetails": [playing],
            }
            for i in range(10)
        ]
    )
    page = client.get("/friends").text
    assert page.count('class="friend-who"') == 4 and "+6 more" in page
    assert 'title="Friend4, Friend5, Friend6, Friend7, Friend8, Friend9"' in page
