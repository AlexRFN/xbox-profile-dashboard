"""The rate limiter lets go again an hour after the last response."""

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


@pytest.fixture
def later(monkeypatch):
    """Move the clock forward by some seconds."""
    real = time.time

    def _later(seconds):
        monkeypatch.setattr(time, "time", lambda: real() + seconds)

    return _later


async def _respond(spent=None):
    headers = {"x-ratelimit-spent": str(spent)} if spent is not None else {}
    await db.sync_rate_limit_from_headers(headers, "/x", 200)


async def test_full_budget_frees_up_an_hour_after_the_last_response(later):
    await _respond(spent=145)
    later(59 * 60)
    assert not db.can_make_requests()
    later(61 * 60)
    assert db.can_make_requests()
    assert db.get_api_calls_last_hour() == 0


async def test_restart_counts_from_when_the_calls_were_made(later):
    conn = await get_connection()
    await conn.executemany(
        "INSERT INTO rate_limit_log (timestamp, endpoint) VALUES (datetime('now', '-50 minutes'), ?)",
        [("/x",)] * 145,
    )
    await conn.commit()
    await rl._init_rate_limit_from_db()
    assert not db.can_make_requests()
    later(11 * 60)
    assert db.can_make_requests()


@pytest.mark.parametrize("header", [None, "not a number"])
async def test_response_without_a_usable_count_still_counts(header):
    await _respond(spent=10)
    await _respond(spent=header)
    assert db.get_api_calls_last_hour() == 11
