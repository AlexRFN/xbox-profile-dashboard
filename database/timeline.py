"""Timeline events, served from a materialized table.

The source data (achievements + games) only changes when a sync writes, but
the timeline used to recompute a three-branch UNION ALL over every
achievement — plus a full sort — on every request: each timeline view, each
"Load More" page, and the dashboard preview. The union is now materialized
into the `timeline_events` table: writers call invalidate_timeline(), and the
next read rebuilds the table once (a single DELETE + INSERT...SELECT
transaction on the write connection) while any other reader waits for it.
Every page, filter, and stats query is then a plain indexed query against the
table.

Event semantics (unchanged from the original union):
  1. achievement  — every individual unlock (one row per achievement)
  2. completion   — one row per finished (Mythic) game, dated by its latest
                    unlock (closest approximation to "finished the game"),
                    falling back to finished_date, then last_played
  3. first_played — MIN(time_unlocked) per game as a proxy for "started
                    playing", since the API provides no actual start date

All branches filter locked-achievement timestamps with valid_ts_sql() to
exclude Xbox's sentinel value '0001-01-01T...' for unearned achievements.

Two derived columns make the hot queries indexable:
  event_day  — DATE(event_date, 'localtime'); date filters become a plain
               equality/range instead of a per-row strftime, and month stats
               group on substr(event_day, 1, 7).
  type_rank  — completion=0 / achievement=1 / other=2, so the "completions
               surface above achievements on equal timestamps" ordering is
               served by the (event_day, event_date, type_rank) index with no sort.
"""

import asyncio

from config import TIMELINE_PAGE_SIZE, CacheKey

from .cache import _cache_get, _cache_invalidate_prefix, _cache_set
from .connection import get_connection, get_read_connection
from .validators import valid_ts_sql

# The unfiltered first page (dashboard preview + default timeline view) and
# unfiltered stats are additionally cached in memory; filtered variants are
# not, because game_search is free text and would grow the cache without
# bound. Writers invalidate via invalidate_timeline().
_TIMELINE_TTL = 86_400  # who writes clears it (invalidate_timeline): five minutes only made it slow again and again

# _version counts the writes to data the materialized table derives from; _built is the
# version the table holds, so it is out of date whenever the two differ. They differ at
# process start: the table on disk may predate this process.
_version = 1
_built = 0
_rebuild: asyncio.Task | None = None  # the rebuild in flight, shared by every reader that needs it


def mark_timeline_dirty() -> None:
    global _version
    _version += 1


# Debounced background rebuild: a tracking edit (or any write burst) would
# otherwise make the NEXT page view pay the ~150-400ms materialization on the
# request path. Rebuilding ~1.5s after the LAST invalidation moves that cost
# off the user's next click; sync bursts keep pushing the deadline back so the
# whole burst costs one rebuild. Best-effort — with no running loop (CLI
# scripts, teardown) the read path still rebuilds lazily.
_REBUILD_DEBOUNCE_S = 1.5
_rebuild_handle = None


async def warm_timeline() -> None:
    """Build the table and what the first look at the Timeline reads."""
    await get_timeline_events(1, TIMELINE_PAGE_SIZE)
    await get_timeline_stats_and_months()
    await get_month_summaries()


def _schedule_background_rebuild() -> None:
    global _rebuild_handle
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    if _rebuild_handle is not None:
        _rebuild_handle.cancel()

    def _fire() -> None:
        global _rebuild_handle
        _rebuild_handle = None
        task = loop.create_task(warm_timeline())
        # Retrieve the exception so a failed background rebuild doesn't log
        # "exception was never retrieved" — the table stays out of date on
        # failure, so the next read retries on the request path.
        task.add_done_callback(lambda t: None if t.cancelled() else t.exception())

    _rebuild_handle = loop.call_later(_REBUILD_DEBOUNCE_S, _fire)


def invalidate_timeline() -> None:
    """Single entry point for writers: flush the timeline caches, schedule a
    debounced background rebuild, and keep the lazy read-path rebuild as the
    fallback for anything the background task misses."""
    _cache_invalidate_prefix(CacheKey.TIMELINE_PREFIX)
    mark_timeline_dirty()
    _schedule_background_rebuild()


_ORDER = "ORDER BY event_day DESC, event_date DESC, type_rank"

_EVENT_COLUMNS = """event_type, event_date, event_day, event_title, event_detail, event_value,
                    rarity, rarity_pct, title_id, game_name, game_image,
                    game_blurhash, achievement_media"""

_REBUILD_SQL = f"""
    INSERT OR ROLLBACK INTO timeline_events (
        event_type, event_date, event_day, type_rank, event_title, event_detail,
        event_value, rarity, rarity_pct, title_id, game_name, game_image,
        game_blurhash, achievement_media
    )
    SELECT event_type, event_date, DATE(event_date, 'localtime'),
           CASE event_type WHEN 'completion' THEN 0 WHEN 'achievement' THEN 1 ELSE 2 END,
           event_title, event_detail, event_value, rarity, rarity_pct,
           title_id, game_name, game_image, game_blurhash, achievement_media
    FROM (
        WITH max_unlock AS (
            SELECT title_id, MAX(time_unlocked) as last_unlock
            FROM achievements
            WHERE progress_state = 'Achieved'
              AND {valid_ts_sql()}
            GROUP BY title_id
        )
        SELECT
            'achievement' as event_type,
            a.time_unlocked as event_date,
            a.name as event_title,
            a.description as event_detail,
            a.gamerscore as event_value,
            a.rarity_category as rarity,
            a.rarity_percentage as rarity_pct,
            g.title_id,
            g.name as game_name,
            g.display_image as game_image,
            g.blurhash as game_blurhash,
            a.media_assets as achievement_media
        FROM achievements a
        JOIN games g ON a.title_id = g.title_id
        WHERE a.progress_state = 'Achieved'
          AND {valid_ts_sql("a")}

        UNION ALL

        SELECT
            'completion' as event_type,
            COALESCE(
                mu.last_unlock,
                CASE WHEN DATE(g2.finished_date) IS NOT NULL THEN g2.finished_date END,
                g2.last_played
            ) as event_date,
            g2.name as event_title,
            CAST(g2.current_gamerscore AS TEXT) || '/' || CAST(g2.total_gamerscore AS TEXT) || ' G' as event_detail,
            g2.current_gamerscore as event_value,
            NULL as rarity,
            NULL as rarity_pct,
            g2.title_id,
            g2.name as game_name,
            g2.display_image as game_image,
            g2.blurhash as game_blurhash,
            NULL as achievement_media
        FROM games g2
        LEFT JOIN max_unlock mu ON mu.title_id = g2.title_id
        WHERE g2.is_mythic = 1

        UNION ALL

        SELECT
            'first_played' as event_type,
            MIN(a3.time_unlocked) as event_date,
            g3.name as event_title,
            'Started playing' as event_detail,
            NULL as event_value,
            NULL as rarity,
            NULL as rarity_pct,
            g3.title_id,
            g3.name as game_name,
            g3.display_image as game_image,
            g3.blurhash as game_blurhash,
            NULL as achievement_media
        FROM achievements a3
        JOIN games g3 ON a3.title_id = g3.title_id
        WHERE a3.progress_state = 'Achieved'
          AND {valid_ts_sql("a3")}
        GROUP BY g3.title_id
    )
    WHERE DATE(event_date, 'localtime') IS NOT NULL
"""


async def _rebuild_table() -> None:
    global _built
    version = _version  # taken first: a write landing mid-rebuild leaves the table out of date
    conn = await get_connection()  # rebuild writes — must use the write connection
    try:
        # One script is one job for the connection's thread, so no other coroutine's commit
        # can land between the DELETE and the INSERT and publish an empty table.
        await conn.executescript(f"BEGIN; DELETE FROM timeline_events; {_REBUILD_SQL}; COMMIT;")
    except Exception:
        if conn.in_transaction:  # OR ROLLBACK covers bad rows, not a full disk
            await conn.rollback()
        raise
    _built = version


async def _ensure_materialized() -> int:
    """Return once timeline_events holds every write made before the call.

    Returns the version it holds: a reader may only cache what it then reads if
    _version is still the same afterwards, or it would put back a page the
    write in between has just invalidated.
    """
    global _rebuild
    wanted = _version
    loop = asyncio.get_running_loop()
    while _built < wanted:
        # A task of another loop can't be awaited here (tests change loops).
        if _rebuild is None or _rebuild.done() or _rebuild.get_loop() is not loop:
            _rebuild = loop.create_task(_rebuild_table())
        await asyncio.shield(_rebuild)  # a reader that goes away must not cancel it for the rest
    return _built


def _build_timeline_where(event_type: str, game_search: str, date_from: str, date_to: str) -> tuple[str, list]:
    conditions = []
    params: list = []
    if event_type:
        conditions.append("event_type = ?")
        params.append(event_type)
    if game_search:
        conditions.append("game_name LIKE ?")
        params.append(f"%{game_search}%")
    if date_from and date_to and date_from != date_to:
        conditions.append("event_day BETWEEN ? AND ?")
        params.extend([date_from, date_to])
    elif date_from:
        conditions.append("event_day = ?")
        params.append(date_from)
    where = ("WHERE " + " AND ".join(conditions)) if conditions else ""
    return where, params


async def get_timeline_events(
    page: int = 1,
    per_page: int = 50,
    event_type: str = "",
    game_search: str = "",
    date_from: str = "",
    date_to: str = "",
    until: str = "",
) -> tuple[list[dict], bool]:
    """One page of events, newest first. `until`: the list starts at that day instead of at the newest."""
    cache_key = None
    if page == 1 and not (event_type or game_search or date_from or date_to or until):
        cache_key = CacheKey.timeline_events(per_page)
        cached = _cache_get(cache_key, ttl=_TIMELINE_TTL)
        if cached is not None:
            events, has_more = cached
            return list(events), has_more  # shallow copy: callers slice/extend the list

    version = await _ensure_materialized()
    conn = await get_read_connection()
    where_sql, params = _build_timeline_where(event_type, game_search, date_from, date_to)
    if until:
        where_sql += f"{' AND' if where_sql else 'WHERE'} event_day <= ?"
        params.append(until)
    # A page is whole days, or a day's card would be cut in two: each day goes to the page its first event
    # falls on. `prev` is the day the page before ended with, `last` the one this page ends with.
    nth = f"(SELECT event_day FROM timeline_events {where_sql} {_ORDER} LIMIT 1 OFFSET ?)"
    row = await (
        await conn.execute(
            f"SELECT {nth} AS prev, {nth} AS last",
            [*params, max((page - 1) * per_page - 1, 0), *params, page * per_page - 1],
        )
    ).fetchone()
    prev, last = (row["prev"] if page > 1 else "9999"), row["last"]
    days = f"{where_sql} {'AND' if where_sql else 'WHERE'} event_day"
    events, has_more = [], False
    if prev:
        rows = await conn.execute(
            f"SELECT {_EVENT_COLUMNS} FROM timeline_events {days} < ? AND event_day >= ? {_ORDER}",
            [*params, prev, last or ""],
        )
        events = [dict(r) for r in await rows.fetchall()]
    if last:
        more = await conn.execute(f"SELECT 1 FROM timeline_events {days} < ? LIMIT 1", [*params, last])
        has_more = await more.fetchone() is not None
    if cache_key and version == _version:
        _cache_set(cache_key, (events, has_more))
        # Same shallow copy as the hit path, so the cached list itself is never
        # handed to a caller. Event dicts inside are shared and read-only by
        # convention (the codebase never mutates rows it didn't build).
        return list(events), has_more
    return events, has_more


async def get_timeline_stats_and_months(
    event_type: str = "", game_search: str = "", date_from: str = "", date_to: str = ""
) -> tuple[dict, dict[str, dict]]:
    cache_key = None
    if not (event_type or game_search or date_from or date_to):
        cache_key = CacheKey.TIMELINE_STATS
        cached = _cache_get(cache_key, ttl=_TIMELINE_TTL)
        if cached is not None:
            stats, months = cached
            # Shallow top-level copies; per-month dicts are shared and
            # read-only by convention.
            return dict(stats), dict(months)

    version = await _ensure_materialized()
    conn = await get_read_connection()
    where_sql, params = _build_timeline_where(event_type, game_search, date_from, date_to)

    cursor = await conn.execute(
        f"""
        SELECT
            substr(event_day, 1, 7) as month_key,
            event_type,
            COUNT(*) as cnt,
            SUM(COALESCE(event_value, 0)) as gs
        FROM timeline_events
        {where_sql}
        GROUP BY month_key, event_type
        ORDER BY month_key DESC
    """,
        params,
    )
    rows = await cursor.fetchall()

    stats = {
        "achievement_count": 0,
        "completion_count": 0,
        "first_played_count": 0,
        "total_gamerscore": 0,
        "total_events": 0,
    }
    months: dict[str, dict] = {}

    for r in rows:
        mk = r["month_key"]
        et = r["event_type"]
        cnt = r["cnt"]
        gs = r["gs"] or 0

        stats["total_events"] += cnt
        if et == "achievement":
            stats["achievement_count"] += cnt
            stats["total_gamerscore"] += gs
        elif et == "completion":
            stats["completion_count"] += cnt
        elif et == "first_played":
            stats["first_played_count"] += cnt

        if mk not in months:
            months[mk] = {
                "event_count": 0,
                "achievement_count": 0,
                "completion_count": 0,
                "first_played_count": 0,
                "gamerscore": 0,
            }
        m = months[mk]
        m["event_count"] += cnt
        if et == "achievement":
            m["achievement_count"] += cnt
            m["gamerscore"] += gs
        elif et == "completion":
            m["completion_count"] += cnt
        elif et == "first_played":
            m["first_played_count"] += cnt

    if cache_key and version == _version:
        _cache_set(cache_key, (stats, months))
        return dict(stats), dict(months)
    return stats, months


async def get_month_summaries() -> dict[str, dict]:
    """What each month was about, for the card beside the timeline: {"2026-11": {gamerscore, before, top,
    rarest}}. `before` is the calendar month before's gamerscore (None: nothing was played earlier), `top`
    the game with the most achievements, `rarest` the achievement fewest players have (or None)."""
    cached = _cache_get(CacheKey.TIMELINE_MONTHS, ttl=_TIMELINE_TTL)
    if cached is not None:
        return cached
    version = await _ensure_materialized()
    conn = await get_read_connection()
    month = "substr(event_day, 1, 7)"
    tops = await conn.execute(f"""
        SELECT * FROM (
            SELECT {month} AS month, title_id, game_name, game_image, game_blurhash,
                   COUNT(*) AS achievements, COUNT(DISTINCT event_day) AS days,
                   SUM(SUM(COALESCE(event_value, 0))) OVER (PARTITION BY {month}) AS gamerscore,
                   ROW_NUMBER() OVER (
                       PARTITION BY {month} ORDER BY COUNT(*) DESC, SUM(event_value) DESC, title_id
                   ) AS place
            FROM timeline_events WHERE event_type = 'achievement' GROUP BY month, title_id
        ) WHERE place = 1 ORDER BY month
    """)
    months: dict[str, dict] = {}
    for r in await tops.fetchall():
        year, mon = int(r["month"][:4]), int(r["month"][5:])
        prev = months.get(f"{year - (mon == 1)}-{(mon - 2) % 12 + 1:02}")
        before = prev["gamerscore"] if prev else 0 if months else None
        months[r["month"]] = {"gamerscore": r["gamerscore"], "before": before, "top": dict(r), "rarest": None}
    rare = await conn.execute(f"""
        SELECT * FROM (
            SELECT {month} AS month, {_EVENT_COLUMNS},
                   ROW_NUMBER() OVER (PARTITION BY {month} ORDER BY rarity_pct, event_date) AS place
            FROM timeline_events WHERE event_type = 'achievement' AND rarity_pct > 0
        ) WHERE place = 1
    """)
    for r in await rare.fetchall():
        months[r["month"]]["rarest"] = dict(r)
    if version == _version:
        _cache_set(CacheKey.TIMELINE_MONTHS, months)
    return months
