"""Days, weeks and years are cut in local time. Expected values come from SQLite's own 'localtime',
so the tests hold in any time zone (in UTC the two cuts are the same and they prove nothing)."""

from datetime import date, timedelta

import database as db
from database.connection import get_connection


async def _sql(expr: str, *params):
    cursor = await (await get_connection()).execute(f"SELECT {expr}", params)
    return (await cursor.fetchone())[0]


async def _unlock(*when: str, gamerscore: int = 10):
    await db.upsert_games_bulk([{"title_id": f"L{i}", "name": f"Local {i}"} for i in range(len(when))])
    for i, ts in enumerate(when):
        await db.upsert_achievements(
            f"L{i}",
            [
                {
                    "achievement_id": "1",
                    "name": "U",
                    "gamerscore": gamerscore,
                    "progress_state": "Achieved",
                    "time_unlocked": ts,
                }
            ],
        )


async def test_year_heatmap_takes_unlocks_by_local_year():
    around_new_year = [f"2023-12-31T{h:02d}:30:00Z" for h in range(9, 24)]
    around_new_year += [f"2024-01-01T{h:02d}:30:00Z" for h in range(13)]
    await _unlock(*around_new_year)

    days = [await _sql("DATE(?, 'localtime')", ts) for ts in around_new_year]
    for year in (2023, 2024):
        rows = await db.get_heatmap_data(year)
        assert {r["day"]: r["count"] for r in rows} == {d: days.count(d) for d in set(days) if d[:4] == str(year)}


async def test_week_is_seven_local_days_and_matches_its_bars():
    async def local_midnight(days_ago: int, shift: str = "+0 seconds") -> str:
        return await _sql(
            "strftime('%Y-%m-%dT%H:%M:%SZ', 'now', 'localtime', 'start of day', ?, 'utc', ?)",
            f"-{days_ago} days",
            shift,
        )

    await _unlock(
        await _sql("strftime('%Y-%m-%dT%H:%M:%SZ', 'now')"),  # today
        await local_midnight(6),  # the first moment of the week
        await local_midnight(6, "-1 seconds"),  # the last moment of the week before
        await local_midnight(7, "+1 seconds"),
        await local_midnight(13),  # its first moment
        await local_midnight(13, "-1 seconds"),  # neither
    )
    stats = await db.get_dashboard_stats()

    assert stats["week_gamerscore"] == sum(d["gs"] for d in stats["week_spark"]) == 20
    assert stats["week_unlocks"] == 2
    assert stats["week_games"] == 2
    assert stats["week_delta_pct"] == round((20 - 30) / 30 * 100)
    assert stats["week_spark"][0] == {"day": (date.today() - timedelta(days=6)).isoformat(), "gs": 10}
