import asyncio
from collections import Counter
from datetime import date, timedelta

from charts import nice_scale, smooth_line
from config import CacheKey

from .cache import _cache_get, _cache_set
from .connection import get_read_connection
from .rate_limit import get_api_calls_last_hour
from .validators import valid_ts_sql

# Logarithmic-ish tiers so the hero's milestone bar always feels reachable but
# aspirational regardless of player size: 1k / 5k / 10k / 25k / 50k / 100k / 250k / 500k / 1M / 2.5M.
_MILESTONE_TIERS = (
    1_000,
    5_000,
    10_000,
    25_000,
    50_000,
    100_000,
    250_000,
    500_000,
    1_000_000,
    2_500_000,
)


def _milestone_window(gamerscore: int) -> tuple[int, int]:
    """Return (floor, ceiling) bracketing the player's gamerscore."""
    prev = 0
    for tier in _MILESTONE_TIERS:
        if gamerscore < tier:
            return prev, tier
        prev = tier
    # Past the top tier: round to the next million.
    floor = (gamerscore // 1_000_000) * 1_000_000
    return floor, floor + 1_000_000


def _fill_daily_spark(rows: list[dict], days: int = 7) -> list[dict]:
    by_day = {r["day"]: int(r["gs"] or 0) for r in rows}
    today = date.today()
    out: list[dict] = []
    for i in range(days - 1, -1, -1):
        d = today - timedelta(days=i)
        out.append({"day": d.isoformat(), "gs": by_day.get(d.isoformat(), 0)})
    return out


async def _fetch_one(sql: str, params: tuple = ()) -> dict | None:
    """Run a single-row query on a pooled read connection (for gather)."""
    conn = await get_read_connection()
    cursor = await conn.execute(sql, params)
    row = await cursor.fetchone()
    return dict(row) if row else None


async def _fetch_all(sql: str, params: tuple = ()) -> list[dict]:
    """Run a multi-row query on a pooled read connection (for gather)."""
    conn = await get_read_connection()
    cursor = await conn.execute(sql, params)
    return [dict(r) for r in await cursor.fetchall()]


def _year_chart(monthly: list[dict], today: date) -> dict | None:
    """The twelve calendar months up to this one, those with nothing in them included, ready to
    draw. None when there is nothing to show."""
    got = {m["month"]: m for m in monthly}
    months = []
    for back in range(11, -1, -1):
        year, month = divmod(today.year * 12 + today.month - 1 - back, 12)
        first = date(year, month + 1, 1)
        row = got.get(f"{first:%Y-%m}", {})
        months.append(
            {
                "label": f"{first:%b}",
                "long": f"{first:%B %Y}" + (" so far" if back == 0 else ""),
                "gs": row.get("gamerscore_earned") or 0,
                "n": row.get("achievement_count") or 0,
            }
        )
    most = max(m["gs"] for m in months)
    if most <= 0:
        return None
    ticks = nice_scale(most)
    for m in months:
        m["y"] = round(m["gs"] / ticks[-1], 4)
    return {
        "months": months,
        "best": max(range(12), key=lambda i: months[i]["gs"]),
        "ticks": ticks,
        "path": smooth_line([m["gs"] for m in months], ticks[-1]),
        "gs": sum(m["gs"] for m in months),
        "n": sum(m["n"] for m in months),
    }


async def get_dashboard_stats() -> dict:
    cached = _cache_get(CacheKey.DASHBOARD_STATS, ttl=60)
    if cached is not None:
        return cached

    # All nine queries are independent — gather them across the read pool so a
    # cache-miss dashboard render pays the slowest query, not the sum of all.
    (
        agg,
        cap_row,
        recently_played,
        most_played,
        completed_list,
        monthly_stats,
        playing_list,
        wk,
        spark_rows,
        rarest_unlocked,
        last_unlock,
    ) = await asyncio.gather(
        _fetch_one("""
            SELECT
                COUNT(*) as total_games,
                SUM(current_gamerscore) as total_gamerscore,
                COUNT(CASE WHEN progress_percentage = 100 THEN 1 END) as completed_games,
                COUNT(CASE WHEN progress_percentage = 0 THEN 1 END) as zero_progress,
                COUNT(CASE WHEN progress_percentage > 0 AND progress_percentage <= 50 THEN 1 END) as low_progress,
                COUNT(CASE WHEN progress_percentage > 50 AND progress_percentage < 100 THEN 1 END) as high_progress,
                COUNT(CASE WHEN status = 'playing' THEN 1 END) as playing_count,
                COUNT(CASE WHEN status = 'finished' THEN 1 END) as finished_count,
                COUNT(CASE WHEN status = 'backlog' THEN 1 END) as backlog_count,
                COUNT(CASE WHEN status = 'dropped' THEN 1 END) as dropped_count,
                COUNT(CASE WHEN status = 'unset' THEN 1 END) as unset_count,
                SUM(COALESCE(minutes_played, 0)) as total_minutes,
                COUNT(CASE WHEN is_gamepass = 1 THEN 1 END) as gamepass_count
            FROM games
        """),
        _fetch_one("SELECT COUNT(*) as cnt FROM screenshots"),
        _fetch_all(
            """SELECT title_id, name, display_image, blurhash, progress_percentage,
                      current_gamerscore, total_gamerscore, last_played, status
               FROM games WHERE last_played IS NOT NULL
               ORDER BY last_played DESC LIMIT 10"""
        ),
        _fetch_all(
            """SELECT title_id, name, display_image, blurhash, minutes_played
               FROM games WHERE minutes_played IS NOT NULL AND minutes_played > 0
               ORDER BY minutes_played DESC LIMIT 10"""
        ),
        # The trophy wall: every finished game, by the day its last achievement came
        _fetch_all(
            """SELECT title_id, name, display_image, blurhash, current_gamerscore, minutes_played,
                      CASE WHEN last_achievement_unlock > '0002'
                           THEN date(last_achievement_unlock, 'localtime') END AS done_on
               FROM games WHERE progress_percentage = 100
               ORDER BY done_on IS NULL, last_achievement_unlock DESC"""
        ),
        # 'localtime' groups achievements by the local calendar month, not UTC
        _fetch_all(f"""
            SELECT
                strftime('%Y-%m', time_unlocked, 'localtime') as month,
                COUNT(*) as achievement_count,
                SUM(gamerscore) as gamerscore_earned
            FROM achievements
            WHERE progress_state = 'Achieved'
              AND {valid_ts_sql()}
              AND date(time_unlocked, 'localtime') >= date('now', 'localtime', 'start of month', '-11 months')
            GROUP BY month
            ORDER BY month ASC
        """),
        _fetch_all(
            """SELECT title_id, name, display_image, blurhash, progress_percentage,
                      current_gamerscore, total_gamerscore, last_played, minutes_played
               FROM games WHERE status = 'playing'
               ORDER BY last_played DESC"""
        ),
        # This-week vs last-week unlocks (delta sparkline). A week is seven local calendar days,
        # today included, the same seven the sparkline draws. The UTC range is only for the index,
        # a day wider than the local days it must hold.
        _fetch_one(f"""
            SELECT
                COUNT(CASE WHEN day >= date('now', 'localtime', '-6 days') THEN 1 END) as week_count,
                SUM(CASE WHEN day >= date('now', 'localtime', '-6 days') THEN gamerscore ELSE 0 END) as week_gs,
                COUNT(CASE WHEN day >= date('now', 'localtime', '-13 days')
                           AND day <  date('now', 'localtime', '-6 days') THEN 1 END) as prev_count,
                SUM(CASE WHEN day >= date('now', 'localtime', '-13 days')
                         AND day <  date('now', 'localtime', '-6 days') THEN gamerscore ELSE 0 END) as prev_gs,
                COUNT(CASE WHEN day = date('now', 'localtime') THEN 1 END) as today_count,
                COUNT(DISTINCT CASE WHEN day >= date('now', 'localtime', '-6 days') THEN title_id END) as week_games
            FROM (
                SELECT date(time_unlocked, 'localtime') as day, gamerscore, title_id
                FROM achievements
                WHERE progress_state = 'Achieved' AND {valid_ts_sql()}
                  AND time_unlocked >= date('now', '-15 days')
            )
        """),
        # 7-day gamerscore sparkline (gap-filled in Python)
        _fetch_all(f"""
            SELECT date(time_unlocked, 'localtime') as day, SUM(gamerscore) as gs
            FROM achievements
            WHERE progress_state = 'Achieved' AND {valid_ts_sql()}
              AND time_unlocked >= date('now', '-8 days')
              AND date(time_unlocked, 'localtime') >= date('now', 'localtime', '-6 days')
            GROUP BY day ORDER BY day ASC
        """),
        # Rarest unlocks for the dashboard "Now" row (top 3)
        _fetch_all("""
            SELECT a.achievement_id, a.title_id, a.name, a.gamerscore,
                   a.rarity_percentage, a.rarity_category, a.media_assets,
                   g.name as game_name, g.display_image as game_image
            FROM achievements a
            JOIN games g ON a.title_id = g.title_id
            WHERE a.progress_state = 'Achieved'
              AND a.rarity_percentage IS NOT NULL AND a.rarity_percentage > 0
            ORDER BY a.rarity_percentage ASC
            LIMIT 3
        """),
        # What "This week" shows while the week is empty
        _fetch_one(f"""
            SELECT a.title_id, a.name, a.gamerscore, a.time_unlocked,
                   g.name as game_name, g.display_image as game_image
            FROM achievements a
            JOIN games g ON a.title_id = g.title_id
            WHERE a.progress_state = 'Achieved' AND {valid_ts_sql("a")}
            ORDER BY a.time_unlocked DESC
            LIMIT 1
        """),
    )

    stats = dict(agg) if agg else {}
    stats["total_captures"] = cap_row["cnt"] if cap_row else 0
    stats["recently_played"] = recently_played
    stats["most_played"] = most_played
    completed_list = completed_list or []
    for game in completed_list:
        game["done_year"] = (game["done_on"] or "")[:4]
    stats["completed_list"] = completed_list
    stats["completed_years"] = Counter(g["done_year"] for g in completed_list)
    stats["completed_hours"] = sum(g["minutes_played"] or 0 for g in completed_list) // 60
    stats["completed_gamerscore"] = sum(g["current_gamerscore"] or 0 for g in completed_list)
    stats["monthly_stats"] = monthly_stats
    stats["year_chart"] = _year_chart(monthly_stats or [], date.today())
    stats["playing_list"] = playing_list

    week_gs = int(wk["week_gs"] or 0) if wk else 0
    prev_gs = int(wk["prev_gs"] or 0) if wk else 0
    delta_pct: int | None
    delta_pct = round((week_gs - prev_gs) / prev_gs * 100) if prev_gs > 0 else None
    stats["week_unlocks"] = int(wk["week_count"] or 0) if wk else 0
    stats["week_gamerscore"] = week_gs
    stats["week_games"] = int(wk["week_games"] or 0) if wk else 0
    stats["week_delta_pct"] = delta_pct
    stats["today_unlocks"] = int(wk["today_count"] or 0) if wk else 0
    stats["week_spark"] = _fill_daily_spark(spark_rows, days=7)
    stats["rarest_unlocked"] = rarest_unlocked
    stats["last_unlock"] = dict(last_unlock) if last_unlock else None

    # Hero anchors — all derived from real data, no fake "level" or "percentile"
    total_gs = int(stats.get("total_gamerscore") or 0)
    total_games = int(stats.get("total_games") or 0)
    completed = int(stats.get("completed_games") or 0)

    floor_gs, ceiling_gs = _milestone_window(total_gs)
    span = ceiling_gs - floor_gs
    stats["milestone_floor"] = floor_gs
    stats["milestone_ceiling"] = ceiling_gs
    stats["milestone_pct"] = round((total_gs - floor_gs) / span * 100, 1) if span > 0 else 0.0
    stats["milestone_remaining"] = max(0, ceiling_gs - total_gs)

    stats["avg_gamerscore_per_game"] = round(total_gs / total_games) if total_games > 0 else 0
    stats["completion_rate_pct"] = round(completed / total_games * 100, 1) if total_games > 0 else 0.0
    # Clamp to 12 — the rolling 12-month SQL window can straddle 13 calendar months.
    stats["active_months_12mo"] = min(
        12, sum(1 for m in stats.get("monthly_stats", []) if (m.get("achievement_count") or 0) > 0)
    )

    _cache_set(CacheKey.DASHBOARD_STATS, stats)
    return stats


async def get_status_counts() -> dict:
    conn = await get_read_connection()
    cursor = await conn.execute("SELECT status, COUNT(*) as cnt FROM games GROUP BY status")
    rows = await cursor.fetchall()
    return {r["status"]: r["cnt"] for r in rows}


async def get_achievement_stats() -> dict:
    cached = _cache_get(CacheKey.ACHIEVEMENT_STATS, ttl=60)
    if cached is not None:
        return cached
    conn = await get_read_connection()
    cursor = await conn.execute("""
        SELECT
            COUNT(*) as total_achievements,
            COUNT(CASE WHEN progress_state = 'Achieved' THEN 1 END) as unlocked,
            COUNT(CASE WHEN progress_state != 'Achieved' THEN 1 END) as locked,
            SUM(CASE WHEN progress_state = 'Achieved' THEN gamerscore ELSE 0 END) as unlocked_gamerscore,
            SUM(gamerscore) as total_gamerscore
        FROM achievements
    """)
    row = await cursor.fetchone()
    stats = dict(row)

    # The remaining four queries are independent — gather across the read pool.
    rarity_breakdown, rarest_unlocked, recent_unlocks, highest_gamerscore = await asyncio.gather(
        _fetch_all("""
            SELECT
                COALESCE(rarity_category, 'Unknown') as category,
                COUNT(*) as count,
                SUM(gamerscore) as gamerscore
            FROM achievements
            WHERE progress_state = 'Achieved'
            GROUP BY rarity_category
            -- Manual CASE sort: SQLite has no enum type, so rarity order must be explicit
            ORDER BY CASE rarity_category
                WHEN 'Common' THEN 1
                WHEN 'Rare' THEN 2
                WHEN 'Epic' THEN 3
                WHEN 'Legendary' THEN 4
                ELSE 5
            END
        """),
        _fetch_all("""
            SELECT a.*, g.name as game_name, g.display_image as game_image, g.title_id
            FROM achievements a
            JOIN games g ON a.title_id = g.title_id
            WHERE a.progress_state = 'Achieved'
              AND a.rarity_percentage IS NOT NULL
              AND a.rarity_percentage > 0
            ORDER BY a.rarity_percentage ASC
            LIMIT 20
        """),
        _fetch_all(f"""
            SELECT a.*, g.name as game_name, g.display_image as game_image, g.title_id
            FROM achievements a
            JOIN games g ON a.title_id = g.title_id
            WHERE a.progress_state = 'Achieved'
              AND {valid_ts_sql("a")}
            ORDER BY a.time_unlocked DESC
            LIMIT 20
        """),
        _fetch_all("""
            SELECT a.*, g.name as game_name, g.display_image as game_image, g.title_id
            FROM achievements a
            JOIN games g ON a.title_id = g.title_id
            WHERE a.progress_state = 'Achieved'
              AND a.gamerscore > 0
            ORDER BY a.gamerscore DESC
            LIMIT 10
        """),
    )
    stats["rarity_breakdown"] = rarity_breakdown
    stats["rarest_unlocked"] = rarest_unlocked
    stats["recent_unlocks"] = recent_unlocks
    stats["highest_gamerscore"] = highest_gamerscore

    stats["showcase_rarest"] = stats["rarest_unlocked"][0] if stats["rarest_unlocked"] else None
    stats["showcase_highest_gs"] = stats["highest_gamerscore"][0] if stats["highest_gamerscore"] else None
    stats["showcase_latest"] = stats["recent_unlocks"][0] if stats["recent_unlocks"] else None

    rarity_total = sum(r["count"] for r in stats["rarity_breakdown"])
    for r in stats["rarity_breakdown"]:
        r["percentage"] = round(r["count"] / rarity_total * 100, 1) if rarity_total else 0

    _cache_set(CacheKey.ACHIEVEMENT_STATS, stats)
    return stats


async def get_page_context_data() -> dict:
    # Return a shallow copy: callers mutate the returned dict (adding request,
    # gamertag, route-specific keys) and Starlette's TemplateResponse injects
    # `request` via setdefault. If we returned the cached instance, the first
    # request's `request` object would persist inside the cache and every
    # subsequent render within the TTL would see a stale URL path.
    cached = _cache_get(CacheKey.PAGE_CONTEXT, ttl=30)
    if cached is not None:
        return dict(cached)
    conn = await get_read_connection()
    cursor = await conn.execute(
        """SELECT * FROM sync_log WHERE sync_type IN ('full_library', 'smart_sync', 'unified_sync')
           ORDER BY started_at DESC LIMIT 1"""
    )
    sync_row = await cursor.fetchone()
    cursor = await conn.execute("SELECT value FROM settings WHERE key = 'gamerpic'")
    pic_row = await cursor.fetchone()
    # The page background takes its colours from the last played game's cover.
    cursor = await conn.execute(
        """SELECT display_image FROM games
           WHERE last_played IS NOT NULL AND COALESCE(display_image, '') != ''
           ORDER BY last_played DESC LIMIT 1"""
    )
    art_row = await cursor.fetchone()
    result = {
        "rate_used": get_api_calls_last_hour(),
        "last_sync": dict(sync_row) if sync_row else None,
        "gamerpic": pic_row["value"] if pic_row else None,
        "flow_art": art_row["display_image"] if art_row else None,
    }
    _cache_set(CacheKey.PAGE_CONTEXT, result)
    return dict(result)
