import logging

from config import CacheKey
from json_text import dumps

from .cache import _UNSET, _cache_invalidate
from .connection import get_connection, get_read_connection
from .timeline import invalidate_timeline

log = logging.getLogger("xbox.db")


async def upsert_games_bulk(games: list[dict]) -> int:
    conn = await get_connection()
    rows = []
    for game in games:
        image = game.get("display_image", "")
        if image and image.startswith("http://"):  # Xbox CDN sends http, rewrite
            image = "https://" + image[7:]
        rows.append(
            (
                game["title_id"],
                game["name"],
                image,
                dumps(game.get("devices", [])),
                game.get("current_gamerscore") or 0,
                game.get("total_gamerscore") or 0,
                game.get("progress_percentage", 0),
                game.get("current_achievements") or 0,
                game.get("total_achievements") or 0,
                game.get("last_played"),
                game.get("xbox_live_tier"),
                game.get("pfn"),
                1 if game.get("is_gamepass") else 0,
                1 if game.get("is_mythic") else 0,
                game.get("current_gamerscore") or 0,
                game.get("current_achievements") or 0,
            )
        )

    cursor = await conn.executemany(
        """
        INSERT INTO games (
            title_id, name, display_image, devices,
            current_gamerscore, total_gamerscore, progress_percentage,
            current_achievements, total_achievements, last_played,
            xbox_live_tier, pfn, is_gamepass, is_mythic, api_gamerscore, api_achievements
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(title_id) DO UPDATE SET
            -- New numbers: the details are out of date until a fetch succeeds. Once stored,
            -- these numbers no longer show up as a change. Same fields as detect_changed_games.
            stats_last_fetched = CASE
                WHEN excluded.api_gamerscore IS NOT COALESCE(games.api_gamerscore, games.current_gamerscore)
                  OR excluded.api_achievements IS NOT COALESCE(games.api_achievements, games.current_achievements)
                  OR excluded.total_gamerscore IS NOT games.total_gamerscore
                  OR (excluded.total_achievements > 0
                      AND excluded.total_achievements IS NOT games.total_achievements)
                THEN NULL
                ELSE games.stats_last_fetched
            END,
            name = excluded.name,
            display_image = excluded.display_image,
            devices = excluded.devices,
            -- recalc_game_from_achievements may have counted better numbers; keep them until Xbox's change.
            current_gamerscore = CASE
                WHEN excluded.api_gamerscore = games.api_gamerscore THEN games.current_gamerscore
                ELSE excluded.current_gamerscore
            END,
            total_gamerscore = excluded.total_gamerscore,
            progress_percentage = excluded.progress_percentage,
            current_achievements = CASE
                WHEN excluded.api_achievements = games.api_achievements THEN games.current_achievements
                ELSE excluded.current_achievements
            END,
            -- API quirk: totalAchievements can be 0 even when achievements exist.
            -- Keep the highest known value rather than overwriting with 0.
            total_achievements = CASE
                WHEN excluded.total_achievements > 0 THEN excluded.total_achievements
                ELSE MAX(games.total_achievements, excluded.total_achievements)
            END,
            last_played = excluded.last_played,
            xbox_live_tier = excluded.xbox_live_tier,
            pfn = excluded.pfn,
            is_gamepass = excluded.is_gamepass,
            is_mythic = excluded.is_mythic,
            api_gamerscore = excluded.api_gamerscore,
            api_achievements = excluded.api_achievements,
            updated_at = datetime('now')
            -- status, notes, finished_date, rating intentionally omitted — never overwritten by sync
        -- Every half hour nearly all of them are as they were: nothing to write, no timeline to build anew.
        WHERE (
               games.name, games.display_image, games.devices, games.total_gamerscore,
               games.progress_percentage, games.last_played, games.xbox_live_tier, games.pfn,
               games.is_gamepass, games.is_mythic, games.api_gamerscore, games.api_achievements
        ) IS NOT (
               excluded.name, excluded.display_image, excluded.devices, excluded.total_gamerscore,
               excluded.progress_percentage, excluded.last_played, excluded.xbox_live_tier, excluded.pfn,
               excluded.is_gamepass, excluded.is_mythic, excluded.api_gamerscore, excluded.api_achievements
        ) OR (excluded.total_achievements > 0 AND excluded.total_achievements IS NOT games.total_achievements)
    """,
        rows,
    )
    await conn.commit()
    if cursor.rowcount <= 0:
        log.info("%d games as they were", len(rows))
        return len(rows)
    _cache_invalidate(
        CacheKey.DASHBOARD_STATS, CacheKey.ACHIEVEMENT_STATS, CacheKey.PAGE_CONTEXT, CacheKey.CAPTURES_BY_GAME
    )
    # Timeline completion events embed game name/image/progress, so a library
    # upsert can change them without touching the achievements table.
    invalidate_timeline()
    log.info("Upserted %d games, %d changed", len(rows), cursor.rowcount)
    return len(rows)


async def get_all_games(
    q: str = "",
    status: str = "",
    completion: str = "",
    platform: str = "",
    gamepass: str = "",
    sort_by: str = "last_played",
    sort_dir: str = "desc",
    page: int = 1,
    per_page: int = 50,
) -> tuple[list[dict], int]:
    conn = await get_read_connection()
    where_clauses = []
    params = []

    if q:
        where_clauses.append("name LIKE ?")
        params.append(f"%{q}%")

    if status:
        where_clauses.append("status = ?")
        params.append(status)

    if completion == "0":
        where_clauses.append("progress_percentage = 0")
    elif completion == "1-50":
        where_clauses.append("progress_percentage > 0 AND progress_percentage <= 50")
    elif completion == "51-99":
        where_clauses.append("progress_percentage > 50 AND progress_percentage < 100")
    elif completion == "100":
        where_clauses.append("is_mythic = 1")

    if platform:
        where_clauses.append("EXISTS (SELECT 1 FROM json_each(devices) WHERE value = ?)")
        params.append(platform)

    if gamepass == "yes":
        where_clauses.append("is_gamepass = 1")
    elif gamepass == "leaving":
        where_clauses.append("leaves_gamepass = 1")
    elif gamepass == "no":
        where_clauses.append("is_gamepass = 0")

    where_sql = ""
    if where_clauses:
        where_sql = "WHERE " + " AND ".join(where_clauses)

    allowed_sorts = {
        "name": "name",
        "gamerscore": "current_gamerscore",
        "completion": "progress_percentage",
        "last_played": "last_played",
        "playtime": "minutes_played",
        "status": "status",
    }
    sort_col = allowed_sorts.get(sort_by, "last_played")
    direction = "ASC" if sort_dir == "asc" else "DESC"

    # SQLite sorts NULLs first on ASC and last on DESC. We want unplayed games at the
    # bottom either way, so DESC is already correct and ASC needs explicit NULLS LAST.
    # (Dropping the CASE-prefix sort lets idx_games_last_played / idx_games_name /
    # idx_games_status_last_played serve the ORDER BY directly — no temp b-tree.)
    order_sql = f"{sort_col} ASC NULLS LAST" if direction == "ASC" else f"{sort_col} DESC"

    cursor = await conn.execute(f"SELECT COUNT(*) as cnt FROM games {where_sql}", params)
    count_row = await cursor.fetchone()
    total = count_row["cnt"]

    offset = (page - 1) * per_page
    cursor = await conn.execute(
        f"""SELECT title_id, name, display_image, blurhash, devices,
                   current_gamerscore, total_gamerscore, progress_percentage,
                   status, last_played, minutes_played, is_gamepass, leaves_gamepass, is_mythic,
                   stats_last_fetched, notes, rating
            FROM games {where_sql}
            ORDER BY {order_sql}
            LIMIT ? OFFSET ?""",
        [*params, per_page, offset],
    )
    rows = await cursor.fetchall()

    return [dict(row) for row in rows], total


async def get_game(title_id: str) -> dict | None:
    conn = await get_read_connection()
    cursor = await conn.execute("SELECT * FROM games WHERE title_id = ?", (title_id,))
    row = await cursor.fetchone()
    return dict(row) if row else None


async def update_playtimes(minutes: dict[str, int]):
    conn = await get_connection()
    cursor = await conn.executemany(
        "UPDATE games SET minutes_played = ?, updated_at = datetime('now') WHERE title_id = ? AND minutes_played IS NOT ?",
        [(m, title_id, m) for title_id, m in minutes.items() if m > 0],
    )
    await conn.commit()
    if cursor.rowcount > 0:
        _cache_invalidate(CacheKey.DASHBOARD_STATS)


async def set_game_numbers(numbers: dict[str, list[dict]]):
    conn = await get_connection()
    await conn.executemany(
        "UPDATE games SET numbers = ? WHERE title_id = ?", [(dumps(found), t) for t, found in numbers.items() if found]
    )
    await conn.commit()


async def set_store_details(title_id: str, details: dict):
    conn = await get_connection()
    await conn.execute("UPDATE games SET store = ? WHERE title_id = ?", (dumps(details), title_id))
    await conn.commit()


async def set_leaving_gamepass(title_ids: list[str]):
    conn = await get_connection()
    await conn.execute(
        "UPDATE games SET leaves_gamepass = title_id IN (SELECT value FROM json_each(?))", (dumps(title_ids),)
    )
    await conn.commit()


async def mark_game_fetched(title_id: str):
    """Call only when everything the sync set out to fetch has arrived: this ends the game's turn."""
    conn = await get_connection()
    await conn.execute("UPDATE games SET stats_last_fetched = datetime('now') WHERE title_id = ?", (title_id,))
    await conn.commit()


async def recalc_game_from_achievements(title_id: str):
    conn = await get_connection()
    cursor = await conn.execute(
        """
        SELECT SUM(CASE WHEN progress_state = 'Achieved' THEN 1 ELSE 0 END) as current_ach,
               SUM(CASE WHEN progress_state = 'Achieved' THEN gamerscore ELSE 0 END) as current_gs,
               MAX(CASE WHEN progress_state = 'Achieved' AND time_unlocked IS NOT NULL
                        THEN time_unlocked END) as latest_unlock
        FROM achievements WHERE title_id = ?
    """,
        (title_id,),
    )
    row = await cursor.fetchone()
    if not row or row["current_ach"] is None:
        return
    await conn.execute(
        """
        UPDATE games SET
            current_achievements = ?, current_gamerscore = ?,
            last_achievement_unlock = COALESCE(?, last_achievement_unlock),
            updated_at = datetime('now')
        WHERE title_id = ?
    """,
        (row["current_ach"], row["current_gs"] or 0, row["latest_unlock"], title_id),
    )
    await conn.commit()
    _cache_invalidate(CacheKey.DASHBOARD_STATS)
    invalidate_timeline()  # completion events show current_gamerscore


async def get_games_for_change_detection() -> dict:
    # The current numbers as Xbox last gave them, not as recalculated from the achievements:
    # where the two never agree, comparing with ours would find a change on every sync.
    conn = await get_connection()
    cursor = await conn.execute("""
        SELECT title_id, last_played, total_gamerscore,
               COALESCE(api_gamerscore, current_gamerscore) AS current_gamerscore,
               COALESCE(api_achievements, current_achievements) AS current_achievements,
               total_achievements, progress_percentage,
               stats_last_fetched, last_achievement_unlock, minutes_played, is_mythic
        FROM games
    """)
    rows = await cursor.fetchall()
    return {row["title_id"]: dict(row) for row in rows}


async def update_tracking(title_id: str, status=_UNSET, notes=_UNSET, finished_date=_UNSET, rating=_UNSET):
    # _UNSET sentinel (not None) lets callers explicitly pass None to clear a field
    # while still omitting fields they don't want to touch.
    conn = await get_connection()
    updates = []
    params = []
    if status is not _UNSET:
        updates.append("status = ?")
        params.append(status)
    if notes is not _UNSET:
        updates.append("notes = ?")
        params.append(notes)
    if finished_date is not _UNSET:
        updates.append("finished_date = ?")
        params.append(finished_date)
    if rating is not _UNSET:
        updates.append("rating = ?")
        params.append(rating)
    if updates:
        updates.append("updated_at = datetime('now')")
        params.append(title_id)
        await conn.execute(f"UPDATE games SET {', '.join(updates)} WHERE title_id = ?", params)
        await conn.commit()
        _cache_invalidate(CacheKey.DASHBOARD_STATS)
        if finished_date is not _UNSET:  # it can date a completion event; nothing else here is in the timeline
            invalidate_timeline()


async def get_game_index() -> list[dict]:
    conn = await get_read_connection()
    cursor = await conn.execute(
        """SELECT title_id, name, display_image, progress_percentage, status
           FROM games ORDER BY name COLLATE NOCASE"""
    )
    rows = await cursor.fetchall()
    return [dict(r) for r in rows]


async def get_games_with_art() -> list[dict]:
    """All games that have art, with blurhash status — feeds the sync-time
    image warmer, which decides per game whether anything is missing."""
    conn = await get_read_connection()
    cursor = await conn.execute(
        """SELECT title_id, display_image, blurhash FROM games
           WHERE display_image != '' AND display_image IS NOT NULL"""
    )
    rows = await cursor.fetchall()
    return [dict(r) for r in rows]


async def update_game_blurhash(title_id: str, bh: str):
    conn = await get_connection()
    await conn.execute("UPDATE games SET blurhash = ? WHERE title_id = ?", (bh, title_id))
    await conn.commit()


async def get_random_backlog_game() -> dict | None:
    conn = await get_read_connection()
    cursor = await conn.execute(
        """SELECT title_id, name, display_image
           FROM games WHERE status = 'backlog'
           ORDER BY RANDOM() LIMIT 1"""
    )
    row = await cursor.fetchone()
    return dict(row) if row else None
