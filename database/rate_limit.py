import logging
import math
import time

from config import RATE_LIMIT_BUFFER, RATE_LIMIT_WINDOW
from config import RATE_LIMIT_MAX as _DEFAULT_RATE_LIMIT_MAX

from .connection import get_connection

log = logging.getLogger("xbox.db")

# Authoritative rate limit counter — only accessed from the event loop thread,
# so no lock is needed after the aiosqlite migration.
_rate_spent: int = 0
# When the count above stops being true. Only a response moves the count, and at the
# budget no request goes out to get one, so without an end it would block forever.
_rate_expires: float = math.inf

# Dynamic rate limit — updated from X-RateLimit-Limit headers on each API call.
# Falls back to config default until the first response comes in.
# Read them through get_rate_limit() / get_rate_limit_budget(): an import copies the value.
RATE_LIMIT_MAX: int = _DEFAULT_RATE_LIMIT_MAX
RATE_LIMIT_BUDGET: int = _DEFAULT_RATE_LIMIT_MAX - RATE_LIMIT_BUFFER


def _next_reset() -> int:
    """OpenXBL counts from full hour to full hour (seen on 2026-12-31: 50 calls before 17:00, 15 just after it)."""
    return (int(time.time()) // RATE_LIMIT_WINDOW + 1) * RATE_LIMIT_WINDOW


async def _init_rate_limit_from_db() -> None:
    """Warm in-memory rate counter from DB at startup."""
    global _rate_spent, _rate_expires
    _rate_expires = _next_reset()
    conn = await get_connection()
    cursor = await conn.execute(
        "SELECT COUNT(*) AS c FROM rate_limit_log WHERE timestamp >= datetime(?, 'unixepoch')",
        (_rate_expires - RATE_LIMIT_WINDOW,),
    )
    row = await cursor.fetchone()
    _rate_spent = row["c"] if row else 0
    log.info("Rate limit initialized from DB: %d calls in this hour", _rate_spent)


async def sync_rate_limit_from_headers(headers, endpoint: str, status_code: int) -> None:
    """Update rate counter from API response headers and log the call.

    X-RateLimit-Spent is the authoritative source — it reflects the server's actual
    count, which may differ from our local row count if calls were made outside this
    process (e.g., another client using the same key). A response without it still
    counts as one call.
    """
    global _rate_spent, _rate_expires, RATE_LIMIT_MAX, RATE_LIMIT_BUDGET
    limit = headers.get("x-ratelimit-limit")
    if limit is not None:
        try:
            new_max = int(limit)
            if new_max != RATE_LIMIT_MAX:
                log.info("Rate limit updated from API headers: %d → %d calls/hour", RATE_LIMIT_MAX, new_max)
            RATE_LIMIT_MAX = new_max
            RATE_LIMIT_BUDGET = new_max - RATE_LIMIT_BUFFER
        except (ValueError, TypeError):
            log.warning("Unexpected X-RateLimit-Limit header value: %r", limit)
    _rate_spent = get_api_calls_last_hour() + 1
    _rate_expires = _next_reset()
    spent = headers.get("x-ratelimit-spent")
    if spent is not None:
        try:
            _rate_spent = int(spent)
        except (ValueError, TypeError):
            log.warning("Unexpected X-RateLimit-Spent header value: %r", spent)
    conn = await get_connection()
    await conn.execute("INSERT INTO rate_limit_log (endpoint, status_code) VALUES (?, ?)", (endpoint, status_code))
    await conn.commit()
    log.debug("API call logged: %s -> %d (spent: %s)", endpoint, status_code, spent)


def get_api_calls_last_hour() -> int:
    return _rate_spent if time.time() < _rate_expires else 0


def get_rate_limit() -> int:
    return RATE_LIMIT_MAX


def get_rate_limit_budget() -> int:
    return RATE_LIMIT_BUDGET


def can_make_requests(count: int = 1) -> bool:
    return (get_api_calls_last_hour() + count) <= RATE_LIMIT_BUDGET
