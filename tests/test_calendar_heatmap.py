"""Heatmap drag and calendar guards, read from the sources (the app has no JS test runner)."""

import re
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "static/js/src"


def _read(name: str) -> str:
    return (SRC / name).read_text(encoding="utf-8")


def test_heatmap_release_ends_the_drag_on_the_card_shown_now():
    # The one document listener used to hold on to the first card ever shown: after a page
    # change the release checked that one, and the new card stayed selected.
    before, init = _read("heatmap.js").split("function initHeatmapTooltip() {", 1)
    assert "document.addEventListener('mouseup', () => { if (_hmDrag) _hmFinishDrag(); });" in before
    assert "_hmFinishDrag = finishDrag;" in init
    assert "document.addEventListener" not in init, "it runs on every page change: listeners would pile up"


def test_calendar_days_are_local_days():
    # toISOString is UTC: in Greece today was a greyed-out future day until 02:00 or 03:00.
    for name in ("timeline.js", "datepicker.js"):
        assert "toISOString" not in _read(name)


def test_both_calendars_share_one_loader_that_forgets_failures_and_old_unlocks():
    js = _read("timeline.js")
    loader = re.search(r"async function _calActivity\(.*?\n}", js, re.S)
    assert loader and "catch { return {}; }" in loader[0], "a failed load is tried again, not kept as an empty month"
    assert (js + _read("datepicker.js")).count("/api/activity/month") == 1
    # A sync ends in a swap of #main.
    assert "targets.some((t) => t.id === 'main')) _cal.cache = {};" in js
