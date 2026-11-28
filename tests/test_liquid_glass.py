"""Liquid Glass chrome-layer guards.

Pins the structural invariants of static/js/src/liquid.js + static/css/liquid.css
that fail *silently* in a browser (glass just quietly stops refracting, or two
glass systems stack on one element). Pure-logic optics are left to the browser;
these are cheap source/markup checks in the spirit of test_perf_guards.py.
"""

from pathlib import Path

import helpers

BASE_DIR = Path(__file__).parent.parent


def _read(rel: str) -> str:
    return (BASE_DIR / rel).read_text(encoding="utf-8")


def test_liquid_sources_are_bundled():
    assert "css/liquid.css" in helpers._CSS_FILES
    assert "js/src/liquid.js" in helpers._JS_SRC_FILES
    # liquid.css overrides the acrylic nav/palette rules — it must load after them.
    assert helpers._CSS_FILES.index("css/liquid.css") > helpers._CSS_FILES.index("css/overhaul.css")
    assert helpers._CSS_FILES.index("css/liquid.css") > helpers._CSS_FILES.index("css/palette.css")


def test_first_paint_gate_is_in_head():
    head = _read("templates/_shell_head.html")
    assert "liquid-glass" in head, "inline first-paint gate missing — nav would flash bar→capsules"
    # Raw control bytes (e.g. a backspace from a bad escape) silently break the inline regex.
    assert "\x08" not in head


def test_gpu_renderers_skip_liquid_elements():
    # Without this, an element gets GPU glass *and* DOM refraction stacked.
    for rel in ("static/js/glass-webgpu.js", "static/js/glass.js"):
        src = _read(rel)
        assert "hasAttribute('data-liquid')" in src, f"{rel} no longer skips [data-liquid] elements"


def test_nav_bar_is_not_a_backdrop_root_in_liquid_mode():
    # The capsules live inside .xbox-nav. If the bar keeps a backdrop-filter it becomes
    # the Backdrop Root and the capsules refract an empty bar instead of the page.
    css = _read("static/css/liquid.css")
    block = css.split(".liquid-glass .xbox-nav.scrolled", 1)[1].split("}", 1)[0]
    assert "backdrop-filter: none" in block


def test_chrome_controls_are_marked_liquid(client):
    html = client.get("/").text
    for needle in (
        'class="nav-pill" data-liquid="capsule"',
        'id="nav-pill-track" data-liquid="lens"',
        'class="nav-search-btn" data-liquid="capsule"',
        'class="cmd-panel" data-liquid="panel"',
        'class="back-to-top" data-liquid="capsule"',
    ):
        assert needle in html, f"missing liquid hook: {needle}"
