import hashlib
import json
import logging
import os
from urllib.parse import urlencode

import httpx
from dotenv import load_dotenv

from config import API_LANGUAGE
from database import (
    can_make_requests,
    get_api_calls_last_hour,
    get_rate_limit,
    get_setting,
    set_setting,
    sync_rate_limit_from_headers,
)
from json_text import dumps

load_dotenv()

log = logging.getLogger("xbox.api")

API_KEY = os.getenv("OPENXBL_API_KEY")
XUID = os.getenv("XBOX_XUID")
GAMERTAG = os.getenv("XBOX_GAMERTAG")
BASE_URL = "https://xbl.io/api/v2"
HEADERS: dict[str, str] = {"Accept": "application/json", "Accept-Language": API_LANGUAGE}
if API_KEY:
    HEADERS["X-Authorization"] = API_KEY

_client: httpx.AsyncClient | None = None


class RateLimitExceeded(Exception):
    pass


class XboxRefused(RuntimeError):
    """Xbox's own no, inside an answer OpenXBL calls a success."""


def init_client():
    global _client
    if _client is not None:
        log.warning("HTTP client already initialized — skipping")
        return
    _client = httpx.AsyncClient(headers=HEADERS, timeout=30)


async def close_client():
    global _client
    if _client:
        await _client.aclose()
        _client = None


async def _get(endpoint: str) -> dict:
    return await _request("GET", endpoint)


async def _request(method: str, endpoint: str, body: dict | None = None) -> dict:
    if _client is None:
        raise RuntimeError("HTTP client not initialized — call init_client() first")
    if not can_make_requests():
        log.warning("Rate limit budget exhausted — blocking request to %s", endpoint)
        raise RateLimitExceeded(
            f"Rate limit budget exhausted ({get_api_calls_last_hour()}/{get_rate_limit()}). Try again later."
        )
    url = f"{BASE_URL}{endpoint}"
    log.debug("%s %s", method, url)
    resp = await _client.request(method, url, json=body)
    # Update rate limit from API headers (authoritative source)
    await sync_rate_limit_from_headers(resp.headers, endpoint, resp.status_code)
    if resp.status_code != 200:
        log.error("API %s returned %d: %s", endpoint, resp.status_code, resp.text[:200])
    resp.raise_for_status()
    data = resp.json()
    # Xbox's own answer to OpenXBL is in the envelope: a refused request comes as 200 with "code": 400 in it.
    if isinstance(data, dict) and isinstance(data.get("code"), int) and data["code"] >= 400:
        log.error("API %s: Xbox says %d: %s", endpoint, data["code"], str(data.get("content"))[:200])
        raise XboxRefused(f"Xbox refused the request ({data['code']})")
    # API wraps all responses in {"content": {...}, "code": ...} envelope
    if isinstance(data, dict) and "content" in data and isinstance(data["content"], dict):
        return data["content"]
    return data


async def get_profile() -> dict:
    return await _get("/account")


def _key_mark() -> str:
    """Tells whether the key is still the same, without keeping it."""
    return hashlib.sha256((API_KEY or "").encode()).hexdigest()[:12]


async def remember_identity(account: dict) -> bool:
    """Whose key this is, from an answer of /account: kept, so that no start of the app has to ask."""
    global XUID, GAMERTAG
    user = (account.get("profileUsers") or [{}])[0]
    if not user.get("id"):
        return False
    tag = next((s.get("value") for s in user.get("settings", []) if s.get("id") == "Gamertag"), None)
    XUID, GAMERTAG = str(user["id"]), tag or GAMERTAG
    await set_setting("identity", dumps({"key": _key_mark(), "xuid": XUID, "gamertag": GAMERTAG}))
    return True


async def resolve_identity() -> tuple[str, str]:
    """Set XUID and GAMERTAG where .env doesn't. Asks /account once for a key. Returns (xuid, gamertag)."""
    global XUID, GAMERTAG
    known = json.loads(await get_setting("identity") or "{}")
    if known.get("key") == _key_mark():
        XUID, GAMERTAG = known["xuid"], known["gamertag"]
    elif not await remember_identity(await get_profile()):
        raise ValueError("No account in the /account response")
    log.info("Identity resolved: gamertag=%s xuid=%s", GAMERTAG, XUID)
    return XUID, GAMERTAG  # type: ignore[return-value]


async def get_all_games() -> list[dict]:
    data = await _get(f"/titles/{XUID}")
    titles = data.get("titles", [])
    log.info("Title history returned %d titles (pre-filter)", len(titles))
    games = []
    for t in titles:
        devices = t.get("devices", [])
        # Skip PC-only titles (Win32 with no Xbox device) — they appear in title history
        # but have no Xbox achievements and no meaningful gamerscore data.
        if devices == ["Win32"]:
            continue
        ach = t.get("achievement", {})
        hist = t.get("titleHistory", {})
        gp = t.get("gamePass", {})
        games.append(
            {
                "title_id": str(t["titleId"]),
                "name": t["name"],
                "display_image": t.get("displayImage", ""),
                "devices": t.get("devices", []),
                "current_gamerscore": ach.get("currentGamerscore", 0),
                "total_gamerscore": ach.get("totalGamerscore", 0),
                "progress_percentage": ach.get("progressPercentage", 0),
                "current_achievements": ach.get("currentAchievements", 0),
                "total_achievements": ach.get("totalAchievements", 0),
                "last_played": hist.get("lastTimePlayed"),
                "xbox_live_tier": t.get("xboxLiveTier"),
                "pfn": t.get("pfn"),
                "is_gamepass": gp.get("isGamePass", False),
                # Every achievement the game came with; add-ons don't count. A game at 100% always is one.
                "is_mythic": ach.get("isMythic", ach.get("progressPercentage", 0) >= 100),
            }
        )
    log.info("Returning %d games (Win32-only filtered out)", len(games))
    return games


def _numbers(of_one: dict) -> list[dict]:
    """What a game counts for one player, without what is empty: {name, value, format}."""
    found = []
    for stat in of_one.get("stats", []):
        shown = stat.get("groupproperties") or {}
        if stat["name"] == "MinutesPlayed" or stat.get("value") in (None, "", "0"):
            continue
        name = (shown.get("DisplayName") or stat["name"]).strip().rstrip(".")
        found.append({"name": name, "value": stat["value"], "format": shown.get("DisplayFormat")})
    return found


async def get_playtimes(title_ids: list[str], numbers: bool = False) -> tuple[dict[str, int], dict[str, list[dict]]]:
    """One call: the minutes played, and with `numbers` what the games themselves count (kills, wins, distance).

    At most PLAYTIME_BATCH games, NUMBERS_BATCH with their numbers. Left out: games Xbox has nothing of.
    """
    data = await _request(
        "POST",
        "/player/stats",
        {
            "xuids": [str(XUID)],
            "groups": [{"name": "Hero", "titleId": t} for t in title_ids] if numbers else [],
            "stats": [{"name": "MinutesPlayed", "titleId": t} for t in title_ids],
        },
    )
    minutes = {
        str(stat["titleid"]): int(stat["value"])
        for stat_list in data.get("statlistscollection", [])
        for stat in stat_list.get("stats", [])
        if stat.get("name") == "MinutesPlayed" and stat.get("value")
    }
    counted: dict[str, list[dict]] = {}
    for group in data.get("groups", []):
        if found := [n for of_one in group.get("statlistscollection", []) for n in _numbers(of_one)]:
            counted[str(group["titleid"])] = found
    return minutes, counted


async def get_player_achievements(title_id: str) -> tuple[list[dict], int]:
    """A game's achievements with the player's progress and how rare they are. Returns (achievements, api_calls).

    /achievements/title/{id} gives the very same list: nothing in it is worth a second call.
    """
    all_achs = []
    api_calls = 0
    continuation = None

    while True:
        url = f"/achievements/player/{XUID}/{title_id}"
        if continuation:
            url += "?" + urlencode({"continuationToken": continuation})
        data = await _get(url)
        api_calls += 1
        all_achs.extend(data.get("achievements", []))

        paging = data.get("pagingInfo", {})
        continuation = paging.get("continuationToken")
        if not continuation:
            break

        log.debug("Player achs %s: paginating (%d so far)", title_id, len(all_achs))

    return all_achs, api_calls


async def get_x360_achievements(title_id: str) -> list[dict]:
    """Fetch Xbox 360 achievements (uses legacy endpoint). Returns only unlocked achievements."""
    data = await _get(f"/achievements/x360/{XUID}/title/{title_id}")
    achs = data.get("achievements", [])
    log.info("X360 achievements for %s: %d returned (unlocked only)", title_id, len(achs))
    return achs


async def get_titles_leaving_gamepass() -> list[str]:
    """Title ids. Two calls: the list itself holds only store ids."""
    data = await _get("/gamepass/leaving")
    store_ids = [entry["id"] for entry in data["content"] if "id" in entry]  # a list keeps its envelope in _request()
    if not store_ids:
        return []
    products = (await _request("POST", "/gamepass/products", {"productIds": store_ids}))["Products"]
    return [str(p["XboxTitleId"]) for p in products.values() if p.get("XboxTitleId")]


async def get_friends() -> list[dict]:
    data = await _get("/friends")
    return data.get("people", [])


async def get_game_among_friends(title_id: str, xuids: list[str]) -> tuple[dict[str, int], list[dict], dict]:
    """One call, however many friends: the minutes of those who have any, what the game counts for the player, and
    which place that is among all who have some: {name: [place, players]}."""
    data = await _request(
        "POST",
        "/player/stats",
        {
            "xuids": [str(XUID), *xuids],
            "groups": [{"name": "Hero", "titleId": title_id}],
            "stats": [{"name": "MinutesPlayed", "titleId": title_id}],
        },
    )
    minutes = {
        str(of_one["arrangebyfieldid"]): int(stat["value"])
        for of_one in data["statlistscollection"]
        for stat in of_one.get("stats", [])
        if stat.get("value") not in (None, "", "0")
    }
    minutes.pop(str(XUID), None)
    lists = [of_one for group in data.get("groups", []) for of_one in group.get("statlistscollection", [])]
    mine = [n for of_one in lists if str(of_one["arrangebyfieldid"]) == str(XUID) for n in _numbers(of_one)]
    # Fewer deaths are better: the game says which way round.
    upwards = {
        (s["groupproperties"].get("DisplayName") or s["name"]).strip().rstrip(".")
        for of_one in lists
        for s in of_one.get("stats", [])
        if (s.get("groupproperties") or {}).get("SortOrder") == "Ascending"
    }
    places = {}
    for number in mine:
        try:
            own = float(number["value"])
            all_have = [float(n["value"]) for of_one in lists for n in _numbers(of_one) if n["name"] == number["name"]]
        except ValueError:  # "$100,250"
            continue
        ahead = sum(v < own if number["name"] in upwards else v > own for v in all_have)
        if len(all_have) > 1:
            places[number["name"]] = [ahead + 1, len(all_have)]
    return minutes, mine, places


async def get_friends_unlocks() -> list[dict]:
    """The achievements among the last fifty things friends did, the newest first."""
    data = await _get("/activity/feed")
    return [
        {
            "xuid": str(item["userXuid"]),
            "name": item["achievementName"],
            "secret": str(item.get("isSecret")).lower() == "true",
            "rarity": float(item.get("rarityPercentage") or 0),
            "title_id": str(item["titleId"]),
            "game": item.get("contentTitle") or "",
            "at": item["date"],
        }
        for item in data["activityItems"]
        if item.get("activityItemType") == "Achievement"
    ]


async def get_store_details(title_id: str) -> dict:
    """Genre and who made it. Empty for what the store doesn't have (any more)."""
    try:
        products = (await _get(f"/marketplace/title/{title_id}")).get("Products") or []
    except XboxRefused:
        return {}
    except httpx.HTTPStatusError as e:
        if e.response.status_code == 404:
            return {}
        raise
    if not products:
        return {}
    text = (products[0].get("LocalizedProperties") or [{}])[0]
    # No release date: a new edition replaces it. Cyberpunk 2077 was from October 2026.
    details = {
        "genre": (products[0].get("Properties") or {}).get("Category"),
        "developer": text.get("DeveloperName") or text.get("PublisherName"),
    }
    return {k: v for k, v in details.items() if v}


async def get_screenshots(continuation_token: str | None = None) -> tuple[list[dict], str | None]:
    """Fetch one page of DVR screenshots (100/page). Returns (screenshots, next_token)."""
    endpoint = "/dvr/screenshots"
    if continuation_token:
        endpoint += "?" + urlencode({"continuationToken": continuation_token})
    data = await _get(endpoint)
    values = data.get("screenshots", data.get("values", []))
    next_token = data.get("continuationToken") or data.get("pagingInfo", {}).get("continuationToken")
    log.info("Screenshots page: %d items, has_next=%s", len(values), bool(next_token))
    return values, next_token
