"""What changed nothing costs nothing: no Timeline built anew, and the owner's entries stay."""

import database as db
from database import timeline
from database.connection import get_connection

GAME = {
    "title_id": "Q1",
    "name": "Quiet",
    "current_gamerscore": 100,
    "total_gamerscore": 1000,
    "current_achievements": 5,
    "total_achievements": 10,
    "progress_percentage": 10,
    "last_played": "2024-05-01T10:00:00Z",
}


async def _row():
    cursor = await (await get_connection()).execute("SELECT * FROM games WHERE title_id = 'Q1'")
    return dict(await cursor.fetchone())


async def test_a_library_that_is_as_it_was_leaves_the_timeline_alone():
    await db.upsert_games_bulk([GAME])
    await db.update_tracking("Q1", status="playing", notes="mine", rating=4, finished_date="2024-05-02")
    before, version = await _row(), timeline._version
    assert await db.upsert_games_bulk([dict(GAME)]) == 1
    assert await db.upsert_games_bulk([GAME | {"total_achievements": 0}]) == 1, "0 means Xbox didn't say"
    assert timeline._version == version and await _row() == before

    for change in ({"name": "Louder"}, {"current_gamerscore": 150}, {"total_achievements": 12}, {"last_played": None}):
        version = timeline._version
        await db.upsert_games_bulk([GAME | change])
        assert timeline._version > version, change
        await db.upsert_games_bulk([GAME])
    after = await _row()
    assert [after[k] for k in ("status", "notes", "rating", "finished_date")] == ["playing", "mine", 4, "2024-05-02"]


async def test_only_the_finished_date_is_in_the_timeline():
    await db.upsert_games_bulk([GAME])
    version = timeline._version
    await db.update_tracking("Q1", status="backlog", notes="later", rating=3)
    assert timeline._version == version
    await db.update_tracking("Q1", finished_date="2024-06-01")
    assert timeline._version > version
