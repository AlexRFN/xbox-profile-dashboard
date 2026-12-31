import json
import logging

from database import recalc_game_from_achievements, upsert_achievements
from xbox_api import get_player_achievements, get_title_achievements, get_x360_achievements

log = logging.getLogger("xbox.sync")


def _check_x360(devices) -> bool:
    if isinstance(devices, str):
        try:
            devices = json.loads(devices)
        except (json.JSONDecodeError, TypeError):
            return False
    return devices == ["Xbox360"]


def _real_time(ts: str | None) -> str | None:
    """None for what Xbox sends when it doesn't know: the year 0001, or 1753."""
    return ts if ts and ts >= "2005" else None


def _parse_player_achievement(pa: dict) -> dict:
    pa_id = str(pa.get("id", ""))
    progress = pa.get("progressState", "NotStarted")
    progression = pa.get("progression") or {}

    rewards = pa.get("rewards", [])
    gs = next((int(r.get("value", 0)) for r in rewards if r.get("type") == "Gamerscore"), 0)

    return {
        "achievement_id": pa_id,
        "progress_state": progress,
        "time_unlocked": _real_time(progression.get("timeUnlocked")),
        "gamerscore": gs,
    }


async def _save_achievements(title_id: str, data: list[dict]) -> int:
    count = await upsert_achievements(title_id, data)
    await recalc_game_from_achievements(title_id)
    return count


async def _merge_modern_achievements(title_id: str) -> tuple[int, int]:
    # Modern Xbox achievements require two API calls: title achievements (definitions + rarity)
    # and player achievements (progress state + unlock time). Neither endpoint provides both.
    title_achs, title_api_calls = await get_title_achievements(title_id)
    player_achs = await get_player_achievements(title_id)
    log.debug("Merging achievements for %s: %d title, %d player", title_id, len(title_achs), len(player_achs))

    title_lookup = {str(ta.get("id", "")): ta for ta in title_achs}

    merged = []
    for pa in player_achs:
        parsed = _parse_player_achievement(pa)
        ta = title_lookup.get(parsed["achievement_id"], {})
        rarity = ta.get("rarity", {})

        merged.append(
            {
                **parsed,
                "name": pa.get("name", ""),
                "description": pa.get("description", ""),
                "locked_description": pa.get("lockedDescription", ""),
                "is_secret": pa.get("isSecret", False),
                "rarity_category": rarity.get("currentCategory"),
                "rarity_percentage": rarity.get("currentPercentage"),
                "media_assets": pa.get("mediaAssets", []),
            }
        )

    ach_count = await _save_achievements(title_id, merged)
    return ach_count, title_api_calls + 1


async def _merge_x360_achievements(title_id: str) -> tuple[int, int]:
    achs = await get_x360_achievements(title_id)

    merged = []
    for a in achs:
        a_id = str(a.get("id", ""))
        rarity = a.get("rarity", {})

        merged.append(
            {
                "achievement_id": a_id,
                "name": a.get("name", ""),
                "description": a.get("description", ""),
                "locked_description": a.get("lockedDescription", ""),
                "gamerscore": a.get("gamerscore", 0),
                "progress_state": "Achieved" if a.get("unlocked") else "NotStarted",
                "time_unlocked": _real_time(a.get("timeUnlocked")),
                "is_secret": a.get("isSecret", False),
                "rarity_category": rarity.get("currentCategory"),
                "rarity_percentage": rarity.get("currentPercentage"),
                "media_assets": [],
            }
        )

    ach_count = await _save_achievements(title_id, merged)
    return ach_count, 1
