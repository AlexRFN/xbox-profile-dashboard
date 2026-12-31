"""Days and years as the owner's clock has them, everywhere alike."""

import sqlite3
import sys
import time

import pytest

import helpers
from database.validators import valid_ts_sql
from sync.achievements import _parse_player_achievement


@pytest.mark.parametrize("ts", ["2026-07-20T21:30:00.0000000Z", "2026-01-20T22:30:00.0000000Z", "2017-03-26T21:59:59Z"])
def test_a_day_is_the_same_in_the_page_and_in_the_database(ts, monkeypatch):
    # Python took the offset of the day the app was started for every date: 437 unlocks of summer evenings were a day early.
    tzset = getattr(time, "tzset", lambda: None)  # not on Windows
    if not sys.platform.startswith("win"):  # GitHub's clock is UTC, where nothing could go wrong
        monkeypatch.setenv("TZ", "Europe/Athens")
        tzset()
    helpers._parse_iso.cache_clear()
    try:
        day = sqlite3.connect(":memory:").execute("SELECT DATE(?, 'localtime')", (ts,)).fetchone()[0]
        shown = helpers._parse_iso(ts)
        assert shown and shown.date().isoformat() == day
    finally:
        monkeypatch.undo()
        helpers._parse_iso.cache_clear()
        tzset()


def test_a_date_too_old_for_windows_is_no_crash():
    assert helpers.format_date("1753-01-01T00:00:00Z")


@pytest.mark.parametrize(
    "never", ["0001-01-01T00:00:00Z", "0001-01-01T00:00:00.0000000Z", "1753-01-01T00:00:00.0000000Z", "", None]
)
def test_what_xbox_does_not_know_is_no_date(never):
    # Five games were "started" in 1753, at the end of the timeline.
    got = _parse_player_achievement({"id": 1, "progressState": "Achieved", "progression": {"timeUnlocked": never}})
    assert got["time_unlocked"] is None
    row = sqlite3.connect(":memory:").execute(f"SELECT {valid_ts_sql()} FROM (SELECT ? AS time_unlocked)", (never,))
    assert not row.fetchone()[0]
