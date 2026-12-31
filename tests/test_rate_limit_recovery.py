"""The rate limiter lets go again at the full hour."""

import time

import pytest

import database as db
import database.rate_limit as rl
from database.connection import get_connection


@pytest.fixture(autouse=True)
async def fresh_limiter():
    await rl._init_rate_limit_from_db()
    yield
    await db.sync_rate_limit_from_headers({"x-ratelimit-spent": "0", "x-ratelimit-limit": "150"}, "/reset", 200)


HOUR = 1_800_000_000  # a full one


@pytest.fixture
def at(monkeypatch):
    """Set the clock to so many minutes after a full hour."""
    return lambda minutes: monkeypatch.setattr(time, "time", lambda: HOUR + minutes * 60)


async def _respond(spent=None):
    headers = {"x-ratelimit-spent": str(spent)} if spent is not None else {}
    await db.sync_rate_limit_from_headers(headers, "/x", 200)


async def test_full_budget_frees_up_at_the_full_hour(at):
    at(50)
    await _respond(spent=145)
    at(59)
    assert not db.can_make_requests()
    at(61)
    assert db.can_make_requests()
    assert db.get_api_calls_last_hour() == 0


async def test_restart_counts_the_calls_of_this_hour(at):
    conn = await get_connection()
    for minutes, calls in ((-5, 100), (5, 45)):
        await conn.executemany(
            "INSERT INTO rate_limit_log (timestamp, endpoint) VALUES (datetime(?, 'unixepoch'), '/x')",
            [(HOUR + minutes * 60,)] * calls,
        )
    await conn.commit()
    at(10)
    await rl._init_rate_limit_from_db()
    assert db.get_api_calls_last_hour() == 45
    at(61)
    assert db.get_api_calls_last_hour() == 0


@pytest.mark.parametrize("header", [None, "not a number"])
async def test_response_without_a_usable_count_still_counts(header):
    await _respond(spent=10)
    await _respond(spent=header)
    assert db.get_api_calls_last_hour() == 11
