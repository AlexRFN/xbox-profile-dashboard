import logging

from config import CacheKey

from .cache import _cache_invalidate
from .connection import get_connection, get_read_connection

log = logging.getLogger("xbox.db")


async def upsert_screenshots(screenshots: list[dict]) -> int:
    conn = await get_connection()
    rows = []
    for s in screenshots:
        download_uri = ""
        download_hdr_uri = ""
        thumb_small = ""
        thumb_large = ""
        file_size = 0
        # Xbox API URI type constants (undocumented): 2 = standard SDR download, 3 = HDR download
        for su in s.get("screenshotUris", []):
            uri = su.get("uri", "")
            if su.get("uriType") == 2:
                download_uri = uri
                file_size = su.get("fileSize") or 0
            elif su.get("uriType") == 3:
                download_hdr_uri = uri
        # Thumbnail type constants: 1 = small preview, 2 = large preview
        for th in s.get("thumbnails", []):
            uri = th.get("uri", "")
            if th.get("thumbnailType") == 1:
                thumb_small = uri
            elif th.get("thumbnailType") == 2:
                thumb_large = uri

        rows.append(
            (
                s.get("screenshotId", ""),
                str(s.get("titleId", "")),
                s.get("titleName", ""),
                s.get("dateTaken", ""),
                s.get("resolutionWidth", 0),
                s.get("resolutionHeight", 0),
                download_uri,
                download_hdr_uri,
                thumb_small,
                thumb_large,
                file_size,
                0,
                s.get("views") or 0,
                "",
                s.get("deviceType") or "",
            )
        )

    await conn.executemany(
        """
        INSERT INTO screenshots (
            content_id, title_id, title_name, capture_date,
            resolution_width, resolution_height,
            download_uri, download_hdr_uri, thumbnail_small_uri, thumbnail_large_uri,
            file_size, like_count, view_count, creation_type, device_type
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(content_id) DO UPDATE SET
            title_name = excluded.title_name,
            capture_date = excluded.capture_date,
            resolution_width = excluded.resolution_width,
            resolution_height = excluded.resolution_height,
            download_uri = excluded.download_uri,
            download_hdr_uri = excluded.download_hdr_uri,
            thumbnail_small_uri = excluded.thumbnail_small_uri,
            thumbnail_large_uri = excluded.thumbnail_large_uri,
            file_size = excluded.file_size,
            like_count = excluded.like_count,
            view_count = excluded.view_count,
            creation_type = excluded.creation_type,
            device_type = excluded.device_type
    """,
        rows,
    )
    await conn.commit()
    log.info("Upserted %d screenshots", len(rows))
    _cache_invalidate(CacheKey.DASHBOARD_STATS)
    return len(rows)


async def get_existing_screenshot_ids() -> set[str]:
    conn = await get_connection()
    cursor = await conn.execute("SELECT content_id FROM screenshots")
    rows = await cursor.fetchall()
    return {r["content_id"] for r in rows}


# The day it was here, as the timeline counts days.
_DAY = "DATE(s.capture_date, 'localtime')"


async def get_all_screenshots(
    page: int = 1, per_page: int = 50, game: str = "", month: str = "", sort: str = "date_desc"
) -> tuple[list[dict], int, bool]:
    """(a page of captures, how many there are, whether more follow). `month`: "2026-06".

    Month by month, and in a month game by game, the one with the last capture first. Each knows its `day`, and
    how many its game has in that month (`of_game`) from which day (`first_day`) to which (`last_day`)."""
    conn = await get_read_connection()
    where, params = "1=1", []
    if game:
        where += " AND s.title_id = ?"
        params.append(game)
    if month:
        where += f" AND substr({_DAY}, 1, 7) = ?"
        params.append(month)
    cursor = await conn.execute(f"SELECT COUNT(*) as cnt FROM screenshots s WHERE {where}", params)
    total = (await cursor.fetchone())["cnt"]
    way, edge = ("ASC", "first_day") if sort == "date_asc" else ("DESC", "last_day")
    cursor = await conn.execute(
        f"""
        -- Counted and put in order by the few columns that takes; the page's rows are read whole after that.
        WITH shots AS (
            SELECT content_id, title_id, capture_date, {_DAY} as day FROM screenshots s WHERE {where}
        ), placed AS (
            SELECT content_id, day, substr(day, 1, 7) as month, COUNT(*) OVER game as of_game,
                   MIN(day) OVER game as first_day, MAX(day) OVER game as last_day
            FROM shots WINDOW game AS (PARTITION BY substr(day, 1, 7), title_id)
            ORDER BY month {way}, {edge} {way}, title_id, capture_date {way}, content_id
            LIMIT ? OFFSET ?
        )
        SELECT s.*, p.*, g.display_image as game_image
        FROM placed p
        JOIN screenshots s ON s.content_id = p.content_id
        LEFT JOIN games g ON s.title_id = g.title_id
        ORDER BY p.month {way}, p.{edge} {way}, s.title_id, s.capture_date {way}, s.content_id
    """,
        [*params, per_page + 1, (page - 1) * per_page],
    )
    rows = await cursor.fetchall()
    return [dict(r) for r in rows[:per_page]], total, len(rows) > per_page


async def get_capture_months(game: str = "") -> list[dict]:
    """[{month, count, games}], the newest first: a page of captures may hold only a part of a month."""
    conn = await get_read_connection()
    cursor = await conn.execute(
        f"""
        SELECT substr({_DAY}, 1, 7) as month, COUNT(*) as count, COUNT(DISTINCT title_id) as games
        FROM screenshots s WHERE ? IN ('', title_id) GROUP BY month ORDER BY month DESC
    """,
        (game,),
    )
    return [dict(r) for r in await cursor.fetchall()]


async def get_capture_games() -> list[dict]:
    """[{title_id, name, count}] for the filter."""
    conn = await get_read_connection()
    cursor = await conn.execute("""
        SELECT title_id, MAX(title_name) as name, COUNT(*) as count
        FROM screenshots GROUP BY title_id ORDER BY name COLLATE NOCASE
    """)
    return [dict(r) for r in await cursor.fetchall()]


async def get_screenshots_by_game() -> list[dict]:
    conn = await get_read_connection()
    cursor = await conn.execute("""
        SELECT s.title_id, s.title_name, g.display_image as game_image,
               COUNT(*) as count, MAX(s.capture_date) as latest_date
        FROM screenshots s
        LEFT JOIN games g ON s.title_id = g.title_id
        GROUP BY s.title_id
        ORDER BY latest_date DESC
    """)
    groups = await cursor.fetchall()

    if not groups:
        return []

    title_ids = [g["title_id"] for g in groups]
    preview_rows = []
    # SQLite has a 999-parameter limit; chunk to stay safely under it
    for i in range(0, len(title_ids), 500):
        chunk = title_ids[i : i + 500]
        placeholders = ",".join("?" * len(chunk))
        # Window function: select the 6 most recent screenshots per game in one query
        cursor = await conn.execute(
            f"""
            SELECT * FROM (
                SELECT s.*,
                       ROW_NUMBER() OVER (
                           PARTITION BY s.title_id ORDER BY s.capture_date DESC, s.content_id
                       ) as rn
                FROM screenshots s
                WHERE s.title_id IN ({placeholders})
            ) WHERE rn <= 6
        """,
            chunk,
        )
        rows = await cursor.fetchall()
        preview_rows.extend(rows)

    previews_by_game: dict[str, list[dict]] = {}
    for row in preview_rows:
        rd = dict(row)
        previews_by_game.setdefault(rd["title_id"], []).append(rd)

    result = []
    for grp in groups:
        grp_dict = dict(grp)
        grp_dict["previews"] = previews_by_game.get(grp_dict["title_id"], [])
        result.append(grp_dict)
    return result


async def get_screenshots_for_game(title_id: str, limit: int = 0, offset: int = 0) -> list[dict]:
    conn = await get_read_connection()
    sql = "SELECT * FROM screenshots WHERE title_id = ? ORDER BY capture_date DESC, content_id"
    params: list = [title_id]
    if limit > 0 or offset > 0:
        sql += " LIMIT ? OFFSET ?"
        params += [limit if limit > 0 else -1, offset]
    cursor = await conn.execute(sql, params)
    rows = await cursor.fetchall()
    return [dict(r) for r in rows]


async def get_capture_thumb_urls() -> list[str]:
    """The image each capture card shows, newest first (same pick as macros.html capture_card)."""
    conn = await get_read_connection()
    cursor = await conn.execute("""
        SELECT COALESCE(NULLIF(thumbnail_large_uri, ''), NULLIF(thumbnail_small_uri, ''), download_uri) AS url
        FROM screenshots ORDER BY capture_date DESC
    """)
    return [r["url"] for r in await cursor.fetchall() if r["url"]]


async def get_newest_captures(limit: int) -> list[dict]:
    conn = await get_read_connection()
    cursor = await conn.execute("SELECT * FROM screenshots ORDER BY capture_date DESC, content_id LIMIT ?", (limit,))
    return [dict(r) for r in await cursor.fetchall()]


async def get_newest_capture_urls(limit: int) -> list[str]:
    """The originals of the newest captures."""
    conn = await get_read_connection()
    cursor = await conn.execute(
        "SELECT download_uri FROM screenshots WHERE download_uri != '' ORDER BY capture_date DESC LIMIT ?", (limit,)
    )
    return [r["download_uri"] for r in await cursor.fetchall()]


async def get_screenshot_count(title_id: str | None = None) -> int:
    conn = await get_read_connection()
    if title_id:
        cursor = await conn.execute("SELECT COUNT(*) as cnt FROM screenshots WHERE title_id = ?", (title_id,))
        row = await cursor.fetchone()
    else:
        cursor = await conn.execute("SELECT COUNT(*) as cnt FROM screenshots")
        row = await cursor.fetchone()
    return row["cnt"]
