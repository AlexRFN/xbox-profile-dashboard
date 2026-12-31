"""What the pages can do without. Each is asked for as seldom as it can change, and no sync fails without it."""

import logging
from datetime import UTC, date, datetime, timedelta

import xbox_api
from config import CALLS_KEPT_FOR_SYNC, FRIENDS_PLAYTIME_DAYS, GAMEPASS_DAYS
from database import (
    can_make_requests,
    get_friends,
    get_setting,
    set_friends_playtimes,
    set_game_numbers,
    set_leaving_gamepass,
    set_setting,
    set_store_details,
)
from json_text import dumps

log = logging.getLogger("xbox.sync")


async def due(what: str, days: int = 1) -> bool:
    """Whether it is so many days since done(what)."""
    return (await get_setting(f"{what}_checked") or "") <= str(date.today() - timedelta(days=days))


async def done(what: str) -> None:
    await set_setting(f"{what}_checked", str(date.today()))


def friends_playtimes_due(game: dict) -> bool:
    old = f"{datetime.now(UTC) - timedelta(days=FRIENDS_PLAYTIME_DAYS):%Y-%m-%d %H:%M:%S}"
    # `places` came later: a game asked for before it was there is asked for once more.
    # Of some early Xbox One games Xbox knows no playtime, but they count things all the same. Xbox 360 games don't.
    has_some = game["minutes_played"] or "Xbox360" not in (game["devices"] or "")
    return bool(has_some) and ((game["friends_checked"] or "") < old or game["places"] is None)


def _may_ask() -> bool:
    return bool(xbox_api.API_KEY) and can_make_requests(CALLS_KEPT_FOR_SYNC + 1)


async def fetch_friends_playtimes(game: dict) -> None:
    """How long friends have played the game somebody has opened, and what it counts for you and them (1 API call)."""
    if not friends_playtimes_due(game) or not _may_ask():
        return
    try:
        if xuids := [f["xuid"] for f in await get_friends()]:
            try:
                minutes, mine, places = await xbox_api.get_game_among_friends(game["title_id"], xuids)
            except xbox_api.XboxRefused:  # not for this game: an answer too
                minutes, mine, places = {}, [], {}
            await set_friends_playtimes(game["title_id"], minutes, places)
            await set_game_numbers({game["title_id"]: mine})
    except Exception as e:
        log.warning("Friends' playtimes of %s not fetched: %s", game["title_id"], e)


async def fetch_store_details(game: dict) -> None:
    """Genre and studio of the game somebody has opened (1 API call, once for each game)."""
    if game["store"] is not None or not _may_ask():
        return
    try:
        await set_store_details(game["title_id"], await xbox_api.get_store_details(game["title_id"]))
    except Exception as e:
        log.warning("Store details of %s not fetched: %s", game["title_id"], e)


async def sync_friends_unlocks() -> None:
    """What friends unlocked last (1 API call)."""
    try:
        await set_setting("friends_unlocks", dumps(await xbox_api.get_friends_unlocks()))
    except Exception as e:
        log.warning("Friends' achievements not fetched: %s", e)


async def sync_leaving_gamepass() -> None:
    """Which games leave Game Pass soon (2 API calls, every few days)."""
    if not await due("gamepass", GAMEPASS_DAYS):
        return
    try:
        titles = await xbox_api.get_titles_leaving_gamepass()
    except Exception as e:
        log.warning("Games leaving Game Pass: not fetched: %s", e)
        return
    await set_leaving_gamepass(titles)
    await done("gamepass")
    log.info("Games leaving Game Pass: %d", len(titles))
