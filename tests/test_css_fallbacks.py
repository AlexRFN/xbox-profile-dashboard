"""CSS that fails silently: undefined custom properties, and the page without GPU glass."""

import re
from pathlib import Path

STATIC = Path(__file__).resolve().parent.parent / "static"
CSS = {p.name: p.read_text(encoding="utf-8") for p in STATIC.glob("css/*.css") if p.name != "bundle.css"}


def test_every_css_variable_used_is_defined_or_has_a_fallback():
    # An undefined var() throws the whole declaration away, without a word.
    sources = list(CSS.values()) + [p.read_text(encoding="utf-8") for p in STATIC.glob("js/src/*.js")]
    sources += [p.read_text(encoding="utf-8") for p in (STATIC.parent / "templates").glob("*.html")]
    known = set(re.findall(r"""(--[\w-]+)['"]?\s*[:,]""", "\n".join(sources)))
    for name, css in CSS.items():
        used = set(re.findall(r"var\((--[\w-]+)\s*\)", re.sub(r"/\*.*?\*/", "", css, flags=re.S)))
        assert not used - known, f"{name}: {used - known}"


def test_reduced_motion_uses_css_glass_with_its_background():
    # The renderer follows the page by redrawing. Without its loop the drawn glass stayed
    # behind while the cards scrolled away from it.
    js = (STATIC / "js/glass-webgpu.js").read_text(encoding="utf-8")
    bail = "if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { useCssFallback('reduced motion'); return; }"
    assert js.index(bail) < js.index("requestAdapter()"), "decided before the canvas or the GPU is touched"
    assert js.count("prefers-reduced-motion") == 1
    # .aurora is the background then: a still gradient, so nothing to hide.
    assert not re.search(r"\.aurora\s*\{[^}]*display:\s*none", CSS["base.css"])
