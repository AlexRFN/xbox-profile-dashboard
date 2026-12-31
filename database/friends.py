import json
import logging

from config import CacheKey
from json_text import dumps

from .cache import _cache_get, _cache_invalidate, _cache_set
from .connection import get_connection, get_read_connection

log = logging.getLogger("xbox.db")


async def upsert_friends(friends: list[dict]) -> int:
    conn = await get_connection()
    rows = []
    for f in friends:
        xuid = str(f.get("xuid") or "").strip()
        if not xuid:
            log.warning("Skipping friend entry with missing xuid (gamertag=%r)", f.get("gamertag", ""))
            continue
        rows.append(
            (
                xuid,
                f.get("gamertag", ""),
                f.get("displayPicRaw", ""),
                int(f.get("gamerScore", 0)),
                f.get("presenceState", "Offline"),
                f.get("presenceText", ""),
                1 if f.get("isFavorite") else 0,
                dumps(f),
            )
        )

    if not rows:
        # A 200 response with an empty/malformed people list is indistinguishable from
        # a genuinely empty friends list. Keep existing rows rather than wiping the
        # table — stale data self-heals on the next 30-minute scheduled sync; a wipe
        # of real friends wouldn't until the API recovers.
        log.warning("Friends sync returned no usable entries — keeping existing friends")
        return 0

    await conn.executemany(
        """
        INSERT INTO friends (xuid, gamertag, display_pic, gamer_score,
                             presence_state, presence_text, is_favorite, raw_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(xuid) DO UPDATE SET
            gamertag = excluded.gamertag,
            display_pic = excluded.display_pic,
            gamer_score = excluded.gamer_score,
            presence_state = excluded.presence_state,
            presence_text = excluded.presence_text,
            is_favorite = excluded.is_favorite,
            raw_json = excluded.raw_json,
            updated_at = datetime('now')
    """,
        rows,
    )

    # Full replace: the API returns the complete friends list, so anyone missing from
    # this batch is no longer a friend and should be removed.
    xuids = [row[0] for row in rows]
    placeholders = ",".join("?" * len(xuids))
    await conn.execute(f"DELETE FROM friends WHERE xuid NOT IN ({placeholders})", xuids)

    await conn.commit()
    _cache_invalidate(CacheKey.FRIENDS)
    return len(rows)


async def get_friends() -> list[dict]:
    cached = _cache_get(CacheKey.FRIENDS, ttl=300)
    if cached is not None:
        return cached
    conn = await get_read_connection()
    cursor = await conn.execute("""
        SELECT xuid, gamertag, display_pic, gamer_score,
               presence_state, presence_text, is_favorite, raw_json, updated_at
        FROM friends
        ORDER BY CASE WHEN presence_state = 'Online' THEN 0 ELSE 1 END,
                 gamer_score DESC
    """)
    rows = await cursor.fetchall()
    result = []
    for r in rows:
        friend = {
            "xuid": r["xuid"],
            "gamertag": r["gamertag"],
            "displayPicRaw": r["display_pic"] or "",
            "gamerScore": r["gamer_score"] or 0,
            "presenceState": r["presence_state"] or "Offline",
            "presenceText": r["presence_text"] or "",
            "isFavorite": bool(r["is_favorite"]),
            "presenceDevice": None,
            "presenceGame": None,
            "presenceTitleId": None,
            "richPresenceText": None,
            "updatedAt": r["updated_at"],
        }
        raw = r["raw_json"]
        if raw:
            try:
                data = json.loads(raw)
                details = data.get("presenceDetails") or []
                if details:
                    # The console's Home is on the list as well, often before the game that is played.
                    primary = max(details, key=lambda d: (bool(d.get("IsGame")), bool(d.get("IsPrimary"))))
                    friend["presenceDevice"] = primary.get("Device")
                    rich = primary.get("RichPresenceText")
                    if primary.get("IsGame"):
                        # "Halo - In a match", and "In a match" once more by itself.
                        game = primary.get("PresenceText") or ""
                        friend["presenceGame"] = (game.removesuffix(rich).rstrip(" -") if rich else game) or None
                    friend["richPresenceText"] = rich
                    title_id = primary.get("TitleId") or primary.get("titleId")
                    if title_id:
                        friend["presenceTitleId"] = str(title_id)
            except Exception:
                log.debug("Failed to parse presence details for %s", r["xuid"], exc_info=True)
        result.append(friend)
    _cache_set(CacheKey.FRIENDS, result)
    return result


async def set_friends_playtimes(title_id: str, minutes: dict[str, int], places: dict):
    """`places`: which place the player's numbers in this game are, among them."""
    conn = await get_connection()
    await conn.execute("DELETE FROM friend_playtimes WHERE title_id = ?", (title_id,))
    await conn.executemany(
        "INSERT INTO friend_playtimes (title_id, xuid, minutes) VALUES (?, ?, ?)",
        [(title_id, xuid, m) for xuid, m in minutes.items()],
    )
    await conn.execute(
        "UPDATE games SET friends_checked = datetime('now'), places = ? WHERE title_id = ?", (dumps(places), title_id)
    )
    await conn.commit()


async def get_friends_playtimes(title_id: str) -> dict[str, int]:
    conn = await get_read_connection()
    cursor = await conn.execute("SELECT xuid, minutes FROM friend_playtimes WHERE title_id = ?", (title_id,))
    return {r["xuid"]: r["minutes"] for r in await cursor.fetchall()}
