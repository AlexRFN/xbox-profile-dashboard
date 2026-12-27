"""The profile charts' geometry, and the twelve months they show."""

import re
from datetime import date

import pytest

from charts import nice_scale, smooth_line
from database.stats import _year_chart


@pytest.mark.parametrize(
    ("top", "ticks"),
    [(0, [0, 1]), (1, [0, 1]), (7, [0, 5, 10]), (232, [0, 100, 200, 300]), (7030, [0, 2500, 5000, 7500])],
)
def test_scale_is_round_and_reaches_the_top(top, ticks):
    assert nice_scale(top) == ticks


def test_scale_always_covers_the_value():
    for top in range(1, 40_000, 37):
        ticks = nice_scale(top)
        assert ticks[-1] >= top and 2 <= len(ticks) <= 5


def test_line_stays_between_the_points_it_joins():
    # A plain spline dips below zero beside a steep month.
    values = [0, 7030, 0, 0, 1535, 1500, 0]
    path = smooth_line(values, 7500)
    ys = [float(y) for y in re.findall(r",(-?[\d.]+)", path)]
    assert min(ys) >= 100 - 7030 / 7500 * 100 - 0.01 and max(ys) <= 100.01


def test_a_year_is_twelve_whole_months_with_the_empty_ones():
    # The old window began 365 days ago, so the first month was only its last few days.
    rows = [
        {"month": "2025-12", "gamerscore_earned": 180, "achievement_count": 11},
        {"month": "2026-05", "gamerscore_earned": 7030, "achievement_count": 232},
        {"month": "2026-12", "gamerscore_earned": 185, "achievement_count": 5},
    ]
    year = _year_chart(rows, date(2026, 12, 27))
    assert year is not None
    assert [m["label"] for m in year["months"]] == [
        "Jan",
        "Feb",
        "Mar",
        "Apr",
        "May",
        "Jun",
        "Jul",
        "Aug",
        "Sep",
        "Oct",
        "Nov",
        "Dec",
    ]
    assert year["gs"] == 7215 and year["n"] == 237 and year["best"] == 4
    assert year["months"][-1]["long"] == "December 2026 so far" and year["months"][1]["gs"] == 0


def test_a_year_across_new_year_and_one_with_nothing():
    year = _year_chart([{"month": "2025-04", "gamerscore_earned": 50, "achievement_count": 1}], date(2026, 3, 1))
    assert year is not None and year["months"][0]["long"] == "April 2025" and year["best"] == 0
    assert _year_chart([], date(2026, 3, 1)) is None
