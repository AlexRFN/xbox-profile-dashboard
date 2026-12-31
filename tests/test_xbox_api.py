"""
Tests for xbox_api.py using pytest-httpx to fake HTTP responses.

Strategy:
- Reset the module-level _client before each test so init_client() creates a
  fresh AsyncClient that pytest-httpx can intercept.
- Patch can_make_requests() → True and sync_rate_limit_from_headers() → no-op
  so tests never touch the real database.
"""

import json
from unittest.mock import AsyncMock, patch

import httpx
import pytest

import xbox_api
from xbox_api import RateLimitExceeded

BASE = "https://xbl.io/api/v2"
XUID = xbox_api.XUID

# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
async def fresh_client(httpx_mock):
    """Reset the global client before each test and patch DB helpers."""
    xbox_api._client = None
    xbox_api.init_client()
    with (
        patch("xbox_api.can_make_requests", return_value=True),
        patch("xbox_api.sync_rate_limit_from_headers", new_callable=AsyncMock),
    ):
        yield
    await xbox_api.close_client()


# ---------------------------------------------------------------------------
# _get — envelope unwrapping
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_unwraps_content_envelope(httpx_mock):
    """API responses wrapped in {"content": {...}} are unwrapped transparently."""
    httpx_mock.add_response(
        url=f"{BASE}/account",
        json={"content": {"gamertag": "TestGamertag"}, "code": 200},
    )
    result = await xbox_api._get("/account")
    assert result == {"gamertag": "TestGamertag"}


@pytest.mark.asyncio
async def test_get_returns_raw_when_no_envelope(httpx_mock):
    """Responses without a content envelope are returned as-is."""
    httpx_mock.add_response(
        url=f"{BASE}/friends",
        json={"people": [{"gamertag": "FriendA"}]},
    )
    result = await xbox_api._get("/friends")
    assert result == {"people": [{"gamertag": "FriendA"}]}


@pytest.mark.asyncio
async def test_get_raises_on_http_error(httpx_mock):
    """Non-200 responses raise httpx.HTTPStatusError."""
    httpx_mock.add_response(url=f"{BASE}/account", status_code=429)
    with pytest.raises(httpx.HTTPStatusError):
        await xbox_api._get("/account")


@pytest.mark.asyncio
async def test_get_raises_rate_limit_exceeded_when_budget_exhausted(httpx_mock):
    """When can_make_requests() is False no HTTP call is made and RateLimitExceeded is raised."""
    with patch("xbox_api.can_make_requests", return_value=False):
        with pytest.raises(RateLimitExceeded):
            await xbox_api._get("/account")
    # No HTTP request should have been made
    assert httpx_mock.get_requests() == []


# ---------------------------------------------------------------------------
# get_all_games — field mapping and Win32 filter
# ---------------------------------------------------------------------------


def _make_title(title_id, name, devices, ach=None, gp=False):
    return {
        "titleId": title_id,
        "name": name,
        "displayImage": f"http://example.com/{title_id}.png",
        "devices": devices,
        "xboxLiveTier": "Full",
        "pfn": None,
        "achievement": ach
        or {
            "currentGamerscore": 100,
            "totalGamerscore": 1000,
            "progressPercentage": 10,
            "currentAchievements": 5,
            "totalAchievements": 50,
        },
        "titleHistory": {"lastTimePlayed": "2024-06-01T12:00:00Z"},
        "gamePass": {"isGamePass": gp},
    }


@pytest.mark.asyncio
async def test_get_all_games_filters_win32_only(httpx_mock):
    """Titles with devices==["Win32"] are excluded; Xbox titles are kept."""
    httpx_mock.add_response(
        url=f"{BASE}/titles/{XUID}",
        json={
            "titles": [
                _make_title("111", "Xbox Game", ["XboxSeries", "Win32"]),
                _make_title("222", "PC Only", ["Win32"]),
            ]
        },
    )
    games = await xbox_api.get_all_games()
    assert len(games) == 1
    assert games[0]["title_id"] == "111"


@pytest.mark.asyncio
async def test_mythic_is_what_xbox_says_and_100_percent_if_it_says_nothing(httpx_mock):
    titles = [
        _make_title("1", "Not its add-ons", ["XboxSeries"], ach={"progressPercentage": 94, "isMythic": True}),
        _make_title("2", "Under way", ["XboxSeries"], ach={"progressPercentage": 94, "isMythic": False}),
        _make_title("3", "Full, no word", ["XboxSeries"], ach={"progressPercentage": 100}),
    ]
    httpx_mock.add_response(url=f"{BASE}/titles/{XUID}", json={"titles": titles})
    assert [g["is_mythic"] for g in await xbox_api.get_all_games()] == [True, False, True]


@pytest.mark.asyncio
async def test_get_all_games_maps_fields(httpx_mock):
    """All expected fields are present and correctly mapped."""
    httpx_mock.add_response(
        url=f"{BASE}/titles/{XUID}",
        json={"titles": [_make_title("999", "Halo", ["XboxSeries"], gp=True)]},
    )
    games = await xbox_api.get_all_games()
    g = games[0]
    assert g["title_id"] == "999"
    assert g["name"] == "Halo"
    assert g["is_gamepass"] is True
    assert g["current_gamerscore"] == 100
    assert g["total_gamerscore"] == 1000
    assert g["last_played"] == "2024-06-01T12:00:00Z"


# ---------------------------------------------------------------------------
# get_playtimes — many games in one call
# ---------------------------------------------------------------------------


async def test_playtimes_of_many_games_are_one_call(httpx_mock):
    stat = {"name": "MinutesPlayed", "titleid": "1", "value": "450"}
    without = {"name": "MinutesPlayed", "titleid": "2"}
    httpx_mock.add_response(
        method="POST",
        url=f"{BASE}/player/stats",
        json={"content": {"groups": [], "statlistscollection": [{"stats": [stat, without]}]}, "code": 200},
    )
    assert await xbox_api.get_playtimes(["1", "2"]) == ({"1": 450}, {})
    asked = json.loads(httpx_mock.get_requests()[0].content)["stats"]
    assert asked == [{"name": "MinutesPlayed", "titleId": "1"}, {"name": "MinutesPlayed", "titleId": "2"}]


# ---------------------------------------------------------------------------
# get_player_achievements — pagination
# ---------------------------------------------------------------------------


async def test_player_achievements_are_read_to_the_last_page(httpx_mock):
    url = f"{BASE}/achievements/player/{XUID}/ABC"
    httpx_mock.add_response(url=url, json={"achievements": [{"id": "1"}], "pagingInfo": {"continuationToken": "tok1"}})
    httpx_mock.add_response(
        url=f"{url}?continuationToken=tok1",
        json={"achievements": [{"id": "2"}], "pagingInfo": {"continuationToken": None}},
    )
    assert await xbox_api.get_player_achievements("ABC") == ([{"id": "1"}, {"id": "2"}], 2)


# ---------------------------------------------------------------------------
# get_screenshots — continuation token and response shape
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_screenshots_returns_items_and_next_token(httpx_mock):
    httpx_mock.add_response(
        url=f"{BASE}/dvr/screenshots",
        json={"screenshots": [{"contentId": "s1"}, {"contentId": "s2"}], "continuationToken": "next123"},
    )
    items, next_token = await xbox_api.get_screenshots()
    assert len(items) == 2
    assert next_token == "next123"


@pytest.mark.asyncio
async def test_get_screenshots_passes_continuation_token_in_url(httpx_mock):
    httpx_mock.add_response(
        url=f"{BASE}/dvr/screenshots?continuationToken=tok99",
        json={"screenshots": [], "continuationToken": None},
    )
    items, next_token = await xbox_api.get_screenshots("tok99")
    assert items == []
    assert next_token is None


async def test_every_request_asks_for_english(httpx_mock):
    httpx_mock.add_response(json={"content": {}})
    await xbox_api._get("/friends")
    assert httpx_mock.get_requests()[0].headers["accept-language"] == "en-US"


async def test_an_error_inside_the_envelope_is_an_error(httpx_mock):
    """Passed on as an empty answer it read as "no playtime", "no friends" or "no achievements"."""
    content = {"Description": "Invalid Request", "ErrorType": "InvalidRequestError"}
    httpx_mock.add_response(json={"content": content, "code": 400})
    with pytest.raises(RuntimeError, match="400"):
        await xbox_api.get_playtimes(["1"])


async def test_titles_leaving_gamepass(httpx_mock):
    leaving = [{"siglId": "x", "title": "Leaving soon"}, {"id": "9A"}, {"id": "9B"}]
    products = {"9A": {"XboxTitleId": "123"}, "9B": {"XboxTitleId": None}}
    httpx_mock.add_response(url=f"{BASE}/gamepass/leaving", json={"content": leaving, "code": 200})
    httpx_mock.add_response(
        method="POST", url=f"{BASE}/gamepass/products", json={"content": {"Products": products}, "code": 200}
    )
    assert await xbox_api.get_titles_leaving_gamepass() == ["123"]
    assert json.loads(httpx_mock.get_requests()[1].content) == {"productIds": ["9A", "9B"]}


async def test_game_numbers_leave_out_what_has_no_value(httpx_mock):
    def stat(name, value, **shown):
        return {"name": name, "value": value, "groupproperties": shown}

    stats = [
        stat("Kills", "3559", DisplayName="Total Kills.", DisplayFormat="Integer"),
        stat("Wins", "0", DisplayName="Wins"),
        {"name": "Rank"},
        stat("MinutesPlayed", "90"),
    ]
    groups = [{"name": "Hero", "titleid": "1", "statlistscollection": [{"stats": stats}]}]
    httpx_mock.add_response(json={"content": {"groups": groups, "statlistscollection": []}, "code": 200})
    kills = {"name": "Total Kills", "value": "3559", "format": "Integer"}
    assert await xbox_api.get_playtimes(["1", "2"], True) == ({}, {"1": [kills]})
    asked = json.loads(httpx_mock.get_requests()[0].content)
    assert [g["titleId"] for g in asked["groups"]] == [s["titleId"] for s in asked["stats"]] == ["1", "2"]


async def test_a_game_among_friends_is_one_call(httpx_mock, monkeypatch):
    monkeypatch.setattr(xbox_api, "XUID", "me")

    def stat(name, value, order="Descending"):
        return {"name": name, "value": value, "groupproperties": {"DisplayName": name, "SortOrder": order}}

    def of(xuid, *stats):
        return {"arrangebyfield": "xuid", "arrangebyfieldid": xuid, "stats": list(stats)}

    lists = [of(x, {"name": "MinutesPlayed", "value": m}) for x, m in (("me", "50"), ("1", "90"), ("2", "0"))]
    mine = of("me", stat("Kills", "20"), stat("Deaths", "3", "Ascending"), stat("Cash", "$1,000"), stat("Alone", "5"))
    one = of("1", stat("Kills", "30"), stat("Deaths", "9", "Ascending"), stat("Cash", "$2,000"))
    two = of("2", stat("Kills", "0"), stat("Deaths", "2", "Ascending"))
    groups = [{"name": "Hero", "titleid": "77", "statlistscollection": [mine, one, two]}]
    httpx_mock.add_response(json={"content": {"groups": groups, "statlistscollection": lists}, "code": 200})
    minutes, numbers, places = await xbox_api.get_game_among_friends("77", ["1", "2"])
    assert minutes == {"1": 90}
    assert [n["name"] for n in numbers] == ["Kills", "Deaths", "Cash", "Alone"]
    # Fewer deaths are better; who has none doesn't count, nor a number nobody else has.
    assert places == {"Kills": [2, 2], "Deaths": [2, 3]}
    assert json.loads(httpx_mock.get_requests()[0].content)["xuids"] == ["me", "1", "2"]


async def test_friends_unlocks_are_the_achievements_in_the_feed(httpx_mock):
    unlock = {
        "activityItemType": "Achievement",
        "userXuid": "1",
        "achievementName": "Human After All",
        "isSecret": "False",
        "rarityPercentage": "16",
        "titleId": "77",
        "contentTitle": "Directive 8020",
        "date": "2026-12-31T14:48:41Z",
    }
    feed = [{"activityItemType": "Screenshot", "userXuid": "1"}, unlock]
    httpx_mock.add_response(json={"content": {"activityItems": feed}, "code": 200})
    [got] = await xbox_api.get_friends_unlocks()
    assert (got["xuid"], got["name"], got["rarity"], got["secret"]) == ("1", "Human After All", 16.0, False)


@pytest.mark.parametrize(
    ("answer", "details"),
    [
        (
            {
                "Products": [
                    {
                        "LocalizedProperties": [{"DeveloperName": "", "PublisherName": "Bethesda"}],
                        "Properties": {"Category": "Role playing"},
                    }
                ]
            },
            {"genre": "Role playing", "developer": "Bethesda"},
        ),
        ({"Products": [{}]}, {}),
        ({"Products": []}, {}),
    ],
)
async def test_store_details(httpx_mock, answer, details):
    httpx_mock.add_response(json={"content": answer, "code": 200})
    assert await xbox_api.get_store_details("77") == details


@pytest.mark.parametrize("no", [{"status_code": 404}, {"json": {"content": {}, "code": 404}}])
async def test_a_game_the_store_does_not_have_is_not_an_error(httpx_mock, no):
    httpx_mock.add_response(**no)
    assert await xbox_api.get_store_details("77") == {}
