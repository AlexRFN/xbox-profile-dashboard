"""Xbox is asked as seldom as things can change (sync/extras.py, scheduler.py)."""

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, patch

import pytest

import database as db
import helpers
import xbox_api
from helpers import friends_unlocks_view, ranking
from sync import fetch_friends_playtimes, fetch_store_details, sync_friends, sync_leaving_gamepass, sync_profile


@pytest.fixture
async def game():
    await db.upsert_friends([{"xuid": "1", "gamertag": "One"}, {"xuid": "2", "gamertag": "Two"}])
    await db.upsert_games_bulk([{"title_id": "A", "name": "A"}])
    await db.update_playtimes({"A": 60})
    await db.upsert_achievements("A", [{"achievement_id": "1", "name": "First", "progress_state": "Achieved"}])


def _xbox(**answers):
    """Xbox with these answers, a key, and calls to spare."""
    mocks = {
        n: AsyncMock(side_effect=a if isinstance(a, Exception | list) else None, return_value=a)
        for n, a in answers.items()
    }
    return patch.multiple("xbox_api", API_KEY="key", **mocks)


async def _open_twice():
    for _ in range(2):
        game = await db.get_game("A")
        await fetch_friends_playtimes(game)
        await fetch_store_details(game)


_WINS = {"name": "Wins", "value": "9", "format": "Integer"}


@pytest.mark.parametrize(
    "answer", [(({"1": 30}, [_WINS], {"Wins": [2, 5]}), {"genre": "Racing"}), (xbox_api.XboxRefused("400"), {})]
)
async def test_an_opened_game_asks_once(game, answer):
    """Also where Xbox has nothing: that is an answer."""
    with _xbox(get_game_among_friends=answer[0], get_store_details=answer[1]):
        await _open_twice()
        xbox_api.get_game_among_friends.assert_awaited_once_with("A", ["1", "2"])
        xbox_api.get_store_details.assert_awaited_once_with("A")
    came = isinstance(answer[0], tuple)
    assert await db.get_friends_playtimes("A") == ({"1": 30} if came else {})
    game = await db.get_game("A")
    assert game["places"] == ('{"Wins":[2,5]}' if came else "{}") and bool(game["numbers"]) is came


async def test_an_opened_game_asks_again_after_a_failure(game):
    with _xbox(get_game_among_friends=ConnectionError("down"), get_store_details=ConnectionError("down")):
        await _open_twice()
        assert xbox_api.get_game_among_friends.await_count == xbox_api.get_store_details.await_count == 2


async def test_an_opened_game_leaves_the_last_calls_for_sync(game):
    with (
        _xbox(get_game_among_friends=({}, [], {}), get_store_details={}),
        patch("sync.extras.can_make_requests", side_effect=lambda n: n <= 20),
    ):
        await _open_twice()
        assert not xbox_api.get_game_among_friends.called and not xbox_api.get_store_details.called


async def test_without_a_key_nothing_is_asked(game):
    with _xbox(get_game_among_friends=({}, [], {}), get_store_details={}), patch("xbox_api.API_KEY", None):
        await _open_twice()
        assert not xbox_api.get_game_among_friends.called and not xbox_api.get_store_details.called


async def test_the_page_of_a_game_asks_only_for_what_is_missing(client, game):
    """Not when it is rendered: pointing at a link loads the page ahead."""
    with _xbox(
        get_game_among_friends=({"1": 90}, [_WINS], {"Wins": [1, 5]}),
        get_store_details={"genre": "Racing", "developer": "Studio"},
    ):
        page = client.get("/game/A").text
        assert "/api/game/A/players" in page and "/api/game/A/store" in page
        assert not xbox_api.get_game_among_friends.called and not xbox_api.get_store_details.called
        assert 'id="game-numbers-A"' in page and "Wins" not in page
        players = client.get("/api/game/A/players").text
        assert "31m to pass One" in players
        # And the numbers come along, for their place above: they were seen on the next visit only.
        # Under the game's own name: another game's page can be open by then, and showed them for a moment.
        assert (
            'id="game-numbers-A" class="game-numbers-place" hx-swap-oob="true"' in players
            and "Wins" in players
            and 'class="v" data-countup>9<' in players
        )
        assert "Racing · Studio" in client.get("/api/game/A/store").text
        page = client.get("/game/A").text
        assert (
            "#1 of 5" in page and "/api/game/A/" not in page and "Racing · Studio" in page and "31m to pass One" in page
        )
        assert client.get("/api/game/NONE/players").status_code == 404


@pytest.mark.parametrize(("devices", "asks"), [(["XboxOne", "XboxSeries"], 1), (["Xbox360", "XboxOne"], 0)])
async def test_a_game_without_a_playtime_is_asked_for_its_numbers(client, game, devices, asks):
    await db.upsert_games_bulk([{"title_id": "B", "name": "B", "devices": devices}])
    with _xbox(get_game_among_friends=({}, [_WINS], {}), get_store_details={}):
        assert client.get("/game/B").text.count("/api/game/B/players") == asks
        client.get("/api/game/B/players")
        assert xbox_api.get_game_among_friends.await_count == asks
        page = client.get("/game/B").text
        assert ("Wins" in page) == bool(asks) and "/api/game/B/players" not in page


async def test_the_feed_is_asked_for_only_when_a_friend_has_more_gamerscore():
    def friends(score):
        return [{"xuid": "1", "gamertag": "One", "gamerScore": score}]

    feed = AsyncMock(side_effect=[[{"name": "x"}], ConnectionError("down")])
    answers = AsyncMock(side_effect=[friends(100), friends(100), friends(150)])
    with patch("sync.profile.api_get_friends", answers), patch("xbox_api.get_friends_unlocks", feed):
        asked = []
        for _ in range(3):
            assert await sync_friends() == 1
            asked.append(feed.await_count)
    assert asked == [1, 1, 2]
    assert await db.get_setting("friends_unlocks") == '[{"name":"x"}]'  # a failure keeps the last


async def test_the_feed_is_asked_for_when_it_never_was():
    """The friends were stored by a version that had no feed: it stayed away until one of them unlocked something."""
    friends = [{"xuid": "1", "gamertag": "One", "gamerScore": 100}]
    await db.upsert_friends(friends)
    feed = AsyncMock(return_value=[])
    with (
        patch("sync.profile.api_get_friends", AsyncMock(return_value=friends)),
        patch("xbox_api.get_friends_unlocks", feed),
    ):
        await sync_friends()
        await sync_friends()
    assert feed.await_count == 1


async def test_the_profile_is_asked_for_once_a_day():
    account = {"profileUsers": [{"id": "7", "settings": [{"id": "Gamertag", "value": "Me"}]}]}
    with patch("sync.profile.get_profile", AsyncMock(side_effect=[ConnectionError(), account])) as ask:
        with patch.multiple("xbox_api", XUID=None, GAMERTAG=None):
            assert [await sync_profile() for _ in range(3)] == [None, 1, 0]
    assert ask.await_count == 2


async def test_gamepass_is_asked_every_few_days():
    with _xbox(get_titles_leaving_gamepass=["A"]):
        await sync_leaving_gamepass()
        await sync_leaving_gamepass()
        assert xbox_api.get_titles_leaving_gamepass.await_count == 1
        await db.set_setting("gamepass_checked", str(datetime.now().date() - timedelta(days=3)))
        await sync_leaving_gamepass()
        assert xbox_api.get_titles_leaving_gamepass.await_count == 2


async def test_who_the_key_belongs_to_is_asked_once_for_a_key():
    account = {"profileUsers": [{"id": "7", "settings": [{"id": "Gamertag", "value": "Me"}]}]}
    with _xbox(get_profile=account), patch.multiple("xbox_api", XUID=None, GAMERTAG=None):
        for _ in range(2):
            assert await xbox_api.resolve_identity() == ("7", "Me")
        assert xbox_api.get_profile.await_count == 1
        with patch("xbox_api.API_KEY", "another"):
            await xbox_api.resolve_identity()
        assert xbox_api.get_profile.await_count == 2


@pytest.mark.parametrize("used", [True, False])
async def test_the_scheduler_asks_nothing_while_nobody_uses_the_app(used, monkeypatch):
    import scheduler

    monkeypatch.setattr(scheduler, "in_use", lambda: used)
    library, friends = AsyncMock(side_effect=ConnectionError()), AsyncMock(side_effect=ConnectionError())
    with patch("xbox_api.get_all_games", library), patch("sync.sync_friends", friends):
        await scheduler.scheduled_detail_sync()
        await scheduler.scheduled_friends_sync()
    assert (library.await_count, friends.await_count) == (int(used), int(used))


def test_the_app_is_in_use_for_a_while_after_a_page(client, monkeypatch):
    now = 1_000_000.0
    monkeypatch.setattr(helpers.time, "monotonic", lambda: now)
    client.get("/friends")
    assert helpers.in_use()
    now += 31 * 60
    assert not helpers.in_use()


@pytest.mark.parametrize(
    ("played", "looked", "asked"),
    [
        (1, None, True),  # never looked
        (12, 20, True),  # in the evening, and the app is opened in the morning
        (4, 2, True),  # a capture can come up to three hours later
        (6, 2, False),
        (12, 1, False),
    ],
)
async def test_captures_are_looked_for_when_one_played_since(played, looked, asked, monkeypatch):
    import scheduler

    def ago(hours):
        return datetime.now(UTC) - timedelta(hours=hours)

    monkeypatch.setattr(scheduler, "in_use", lambda: True)
    if looked:
        await db.set_setting("captures_looked_at", ago(looked).isoformat())
    game = {"title_id": "A", "name": "A", "last_played": f"{ago(played):%Y-%m-%dT%H:%M:%S}.000Z"}
    pages = AsyncMock(return_value=([], None))
    with (
        patch("xbox_api.get_all_games", AsyncMock(return_value=[game])),
        patch("sync.screenshots.get_screenshots", pages),
        patch("sync.screenshots.warm_capture_thumbs", AsyncMock()),
        patch.multiple("sync", sync_leaving_gamepass=AsyncMock(), backfill_game_art=AsyncMock()),
        patch("sync.sync_playtimes", AsyncMock(return_value=(set(), 0))),
        patch("sync.sync_game_selective", AsyncMock()),
    ):
        await scheduler.scheduled_detail_sync()
    assert pages.called is asked
    if asked:
        assert datetime.fromisoformat(await db.get_setting("captures_looked_at") or "") > ago(0.1)


def test_ranking_shows_the_first_three_and_who_is_around_you():
    people = [{"n": 100 - i, "me": i == 20} for i in range(30)]
    r = ranking(people, "n")
    assert [x["rank"] for x in r["ranks"]] == [1, 2, 3, 19, 20, 21, 22, 23]
    assert (r["my_rank"], r["ranked"], r["to_pass"], r["ahead"]["n"]) == (21, 30, 2, 81)


def _unlock(name, secret=False, title_id="A", xuid="1", rarity=3.0):
    return {
        "xuid": xuid,
        "name": name,
        "rarity": rarity,
        "secret": secret,
        "title_id": title_id,
        "game": "A",
        "at": "x",
    }


@pytest.mark.parametrize(
    ("unlocks", "what"),
    [
        ([_unlock("Winner")], "Winner"),
        ([_unlock("He dies", secret=True)], "a secret achievement"),
        ([_unlock("He dies", secret=True), _unlock("She too", secret=True)], "2 secret achievements"),
        ([_unlock("He dies", secret=True), _unlock("Winner"), _unlock("Second")], "Winner and 2 more"),
    ],
)
def test_a_friends_unlocks_in_a_game_are_one_line_and_secret_ones_stay_secret(unlocks, what):
    [line] = friends_unlocks_view(unlocks, [{"xuid": "1"}], [{"title_id": "A", "name": "A"}])
    assert line["what"] == what


def test_unlocks_of_several_games_and_of_somebody_who_is_no_friend_any_more():
    unlocks = [_unlock("a", rarity=9.0), _unlock("b", title_id="B"), _unlock("c", rarity=2.0), _unlock("d", xuid="9")]
    lines = friends_unlocks_view(unlocks, [{"xuid": "1"}], [{"title_id": "A", "name": "A"}])
    assert [(x["what"], x["rarity"], bool(x["game"])) for x in lines] == [
        ("a and 1 more", 2.0, True),
        ("b", 3.0, False),
    ]
