"""The timeline table's rebuild: who waits for it, what a write in the middle does, what a failure leaves."""

import asyncio

import pytest

import database as db
from database import timeline
from database.connection import get_connection, get_read_connection

_N = 5000  # enough that a rebuild takes long enough for something else to land in the middle


def _ach(i: int, name: str = "") -> dict:
    return {
        "achievement_id": f"R{i}",
        "name": name or f"Unlock {i}",
        "gamerscore": 5,
        "progress_state": "Achieved",
        "time_unlocked": f"2024-05-{i % 28 + 1:02d}T10:00:00Z",
    }


async def _seed(n: int = _N):
    await db.upsert_games_bulk([{"title_id": "RB1", "name": "Rebuilt"}])
    await db.upsert_achievements("RB1", [_ach(i) for i in range(n)])


async def _count() -> int:
    cursor = await (await get_read_connection()).execute("SELECT COUNT(*) FROM timeline_events")
    return (await cursor.fetchone())[0]


async def test_reader_arriving_during_a_rebuild_waits_for_it():
    await _seed()
    first, second = await asyncio.gather(
        db.get_timeline_events(event_type="achievement", per_page=1), db.get_timeline_events()
    )
    assert first[0] and second[0]
    events, _ = await db.get_timeline_events()  # what the cache was left with
    assert events


async def test_concurrent_readers_share_one_rebuild(monkeypatch):
    await _seed(10)
    runs = []
    real = timeline._rebuild_table

    async def counted():
        runs.append(1)
        await real()

    monkeypatch.setattr(timeline, "_rebuild_table", counted)
    await asyncio.gather(*(db.get_timeline_events(page=p) for p in range(1, 6)), db.get_timeline_stats_and_months())
    assert len(runs) == 1


async def test_cancelled_reader_does_not_take_the_rebuild_with_it():
    await _seed()
    leaver = asyncio.create_task(db.get_timeline_events(page=2))
    stayer = asyncio.create_task(db.get_timeline_events())
    await asyncio.sleep(0)
    leaver.cancel()
    events, _ = await stayer
    assert events
    assert leaver.cancelled()


async def test_write_during_a_rebuild_is_picked_up():
    await _seed()
    reader = asyncio.create_task(db.get_timeline_events())
    await asyncio.sleep(0)
    await db.upsert_achievements("RB1", [_ach(_N, "Landed midway")])
    await reader
    events, _ = await db.get_timeline_events(event_type="achievement", per_page=_N + 1)
    assert any(e["event_title"] == "Landed midway" for e in events)


@pytest.mark.parametrize(
    ("read", "updated"),
    [(db.get_timeline_events, "Newer"), (db.get_timeline_stats_and_months, "'achievement_count': 4")],
)
async def test_page_read_before_a_write_is_not_cached_after_it(monkeypatch, read, updated):
    """The write empties the cache; a read already under way must not put its old page back."""
    await _seed(3)

    async def write_lands_first():
        monkeypatch.undo()
        await db.upsert_achievements("RB1", [_ach(99, "Newer")])
        return await get_read_connection()

    await db.get_timeline_events(page=2)  # brings the table up to date, caches nothing
    monkeypatch.setattr(timeline, "get_read_connection", write_lands_first)
    await read()
    await db.get_timeline_events(page=2)  # a rebuild after the write clears the "out of date" state
    assert updated in str(await read())


async def test_someone_elses_commit_never_shows_an_empty_table():
    await _seed()
    await db.get_timeline_events()
    full = await _count()
    conn = await get_connection()

    db.mark_timeline_dirty()
    rebuild = asyncio.create_task(db.get_timeline_events(page=2))
    await asyncio.sleep(0)
    seen = []
    while not rebuild.done():
        await conn.commit()
        seen.append(await _count())
    await rebuild
    assert set(seen) == {full}


async def test_failed_rebuild_keeps_the_old_table_and_is_tried_again(monkeypatch):
    await _seed(10)
    await db.get_timeline_events()
    before = await _count()
    conn = await get_connection()

    broken = timeline._REBUILD_SQL.replace("DATE(event_date, 'localtime'),", "NULL,", 1)
    assert broken != timeline._REBUILD_SQL
    await db.upsert_achievements("RB1", [_ach(10)])
    with monkeypatch.context() as m:
        m.setattr(timeline, "_REBUILD_SQL", broken)
        with pytest.raises(Exception, match="NOT NULL"):
            await db.get_timeline_events()
    assert not conn.in_transaction
    await conn.commit()
    assert await _count() == before

    await db.get_timeline_events()
    assert await _count() == before + 1


async def test_rebuild_left_behind_by_a_closed_loop_is_not_waited_for():
    await _seed(3)
    other = asyncio.new_event_loop()
    stuck = other.create_future()  # never done: its loop is not running
    timeline._rebuild = stuck
    try:
        events, _ = await db.get_timeline_events()
        assert events
    finally:
        other.close()


@pytest.mark.parametrize("bad", ["2026-99-99", ""])
async def test_impossible_finished_date_already_stored_does_not_break_the_timeline(bad):
    await db.upsert_games_bulk(
        [
            {"title_id": "BAD", "name": "Bad Date", "progress_percentage": 100, "last_played": "2024-06-01T12:00:00Z"},
            {"title_id": "NIL", "name": "No Date", "progress_percentage": 100, "last_played": ""},
        ]
    )
    await db.update_tracking("BAD", finished_date=bad)
    events, _ = await db.get_timeline_events()
    assert [(e["game_name"], e["event_date"]) for e in events] == [("Bad Date", "2024-06-01T12:00:00Z")]
