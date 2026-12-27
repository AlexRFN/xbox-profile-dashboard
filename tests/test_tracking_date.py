"""finished_date takes real dates only, as the text the database keeps."""

import pytest

import database as db


@pytest.fixture
async def game():
    await db.upsert_games_bulk([{"title_id": "TD1", "name": "Dated"}])


def _put(client, value):
    return client.put("/api/game/TD1/tracking", json={"finished_date": value})


@pytest.mark.parametrize("bad", ["2026-99-99", "2026-02-30", "0000-01-01", "20260101", "2026-01-01T00:00:00", ""])
async def test_impossible_date_is_refused(client, game, bad):
    assert _put(client, bad).status_code == 422
    assert (await db.get_game("TD1"))["finished_date"] is None


async def test_real_date_is_stored_as_text_and_null_clears_it(client, game):
    assert _put(client, "2024-02-29").status_code == 200
    assert (await db.get_game("TD1"))["finished_date"] == "2024-02-29"
    assert _put(client, None).status_code == 200
    assert (await db.get_game("TD1"))["finished_date"] is None
