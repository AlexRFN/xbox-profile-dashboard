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


def test_gpu_renderer_skips_liquid_elements():
    # Without this, an element gets GPU glass *and* DOM refraction stacked.
    src = _read("static/js/glass-webgpu.js")
    assert "el.closest('[data-liquid]')" in src, "glass-webgpu.js no longer skips [data-liquid] subtrees"


def test_nav_bar_is_not_a_backdrop_root_in_liquid_mode():
    # The capsules live inside .xbox-nav. If the bar keeps a backdrop-filter it becomes
    # the Backdrop Root and the capsules refract an empty bar instead of the page.
    css = _read("static/css/liquid.css")
    block = css.split(".liquid-glass .xbox-nav.scrolled", 1)[1].split("}", 1)[0]
    assert "backdrop-filter: none" in block


def test_chrome_controls_are_marked_liquid(client):
    html = client.get("/").text
    for needle in (
        'class="nav-pill-glass" data-liquid="capsule"',
        'id="nav-pill-track" data-liquid="lens"',
        'class="nav-search-btn" data-liquid="capsule"',
        'class="cmd-panel" data-liquid="panel"',
        'class="back-to-top" data-liquid="capsule"',
    ):
        assert needle in html, f"missing liquid hook: {needle}"


# ── Perf guards ──────────────────────────────────────────────────────────────
# Each of these was a measured regression; none shows up as a visual bug.


def test_specular_mask_shares_the_displacement_tiles():
    # Specular lives in the map's B channel. A second set of 8 feImages + merge
    # in every filter re-ran on every composited frame (~470ms/s of GPU idle time).
    src = _read("static/js/src/liquid.js")
    assert "imgs.spec" not in src
    assert "'flood-color': '#808000'" in src, "neutral map must carry B=0 (no specular)"


def test_tiles_build_off_the_main_thread():
    # First-load tile builds were a ~190ms main-thread freeze before the worker.
    src = _read("static/js/src/liquid.js")
    assert "new Worker(" in src and "convertToBlob" in src


def test_aurora_rests_when_idle():
    # A perpetually drifting aurora re-ran every liquid backdrop filter 60x/s on
    # an untouched page (~830ms/s GPU). It must ease to rest without input.
    src = _read("static/js/glass-webgpu.js")
    assert "AURORA_AWAKE_MS" in src and "_nodesMoving" in src


def test_profile_content_cards_have_no_ungated_backdrop_blur():
    # ~70 cards each re-blurring every scroll frame dropped 23/300 frames.
    css = _read("static/css/profile.css")
    for sel in (".completed-game-card {", ".playing-game-card {"):
        block = css.split("\n" + sel, 1)[1].split("}", 1)[0]
        assert "backdrop-filter" not in block, f"{sel} blurs its backdrop outside the fallback gate"


def test_segmented_controls_set_up_in_the_spa_swap():
    # preload.js cache-hit and back/forward swaps dispatch only a synthetic
    # htmx:afterSwap (no afterSettle), so a Segmented scan tied to afterSettle
    # never ran: the timeline range bar stayed a full-width GPU glass slab. It
    # must run in _reinitMain, before the GPU prewarm measures the new page.
    src = _read("static/js/src/nav.js")
    body = src.split("function _reinitMain(main)", 1)[1]
    scan = body.find("Segmented.scan(main)")
    assert scan != -1, "_reinitMain must set up segmented controls"
    assert scan < body.find("prewarmGlassPanels()"), "segmented setup must precede the GPU prewarm"


def test_nav_is_a_segmented_control():
    # One engine for every pick-one control: the nav binds into segmented.js
    # (drag, lift, keys) instead of running its own spring.
    nav = _read("static/js/src/nav.js")
    assert "Segmented.bind(pill" in nav
    assert "LiquidMotion.edgeSpring(" not in nav, "the nav must not grow a second selection engine"


def test_segment_label_copies_are_not_buttons():
    # Copies of the labels inside the thumb that reuse the segments' classes
    # matched every selector aimed at the real buttons (GPU glass panels, page
    # scripts' querySelector) — a test grabbed the copy instead of the button.
    src = _read("static/js/src/segmented.js")
    assert "document.createElement('span')" in src and "seg-ghost" in src
    assert "b.cloneNode(true)" not in src


def test_real_labels_are_cut_under_the_thumb():
    # Without the cut-out the lens bends (and a lifted drop magnifies) the
    # white label under the green copy, and the word reads twice.
    css = _read("static/css/base.css")
    assert ".seg-ctl > .seg-cut" in css and "mask-image" in css.split(".seg-ctl > .seg-cut", 1)[1].split("}", 1)[0]


def test_heatmap_mode_is_one_glass_track():
    tpl = _read("templates/heatmap_content.html")
    assert 'class="hm-seg"' in tpl and "data-seg-key" in tpl
    core = _read("static/js/glass-core.js")
    assert "'.hm-seg'" in core and "'.hm-tab'" not in core, "segments must not be separate GPU glass panels"


def test_filter_cost_stays_flat():
    # Measured: every filter primitive is a render pass re-run each frame the
    # backdrop moves (~0.05-0.08ms per element). 4x supersampling plus a
    # supersampled dispersion path took the nav to ~24ms GPU/frame (20fps).
    # Anti-aliasing now comes free from frosting *after* the displacement; the
    # lens's lifted-only paths live in a twin filter worn only while lifted.
    src = _read("static/js/src/liquid.js")
    assert "displace('SourceGraphic', 'bent')" in src and "in: 'bent', stdDeviation" in src
    for preset in ("capsule:", "lens:", "bar:", "panel:"):
        line = src.split(preset, 1)[1].splitlines()[0]
        assert "ss: 1" in line, f"{preset} must not supersample (GPU cost)"
    assert "fxRest" in src and "setLifted(on)" in src
    assert "const worn = ()" in src, "per-frame writes must touch only the filter in use"


def test_rim_fold_is_kept_but_regularised():
    # The fold (backdrop wrapping round the edge) IS the glass look — removing
    # it made the rim read as flat. What is regularised: a smooth slope clamp
    # and a cap on how hard the fold may squeeze the backdrop.
    src = _read("static/js/src/liquid.js")
    assert "function bendPhys(" in src and "SQUEEZE_MAX" in src
    assert "SLOPE_MAX * Math.tanh(" in src, "the slope clamp must stay smooth (hard min drew a line on the edge)"


def test_nav_capsules_refract_the_raw_page():
    # The scroll-edge blur/dim is cut away under each capsule, so the capsules
    # never refract a pre-blurred copy of the page.
    css = _read("static/css/liquid.css")
    assert css.count("var(--edge-holes") >= 5
    assert "function initScrollEdgeHoles()" in _read("static/js/src/liquid.js")


def test_corner_tiles_overlap_and_continue_past_the_arc():
    # Capsule ends: two corner tiles met edge to edge with no strip between,
    # and their anti-aliased borders let the neutral flood through (a seam).
    # Outside the arc the bend must be continued, not zeroed, or the
    # silhouette pixels sample half-bent positions (a noisy outline).
    src = _read("static/js/src/liquid.js")
    assert "TILE_OV" in src and "co = c + TILE_OV" in src
    assert "bend(Math.max(dc, 0))" in src


def test_nav_pill_is_not_a_backdrop_root(client):
    # The pill's glass is a layer inside it: with the backdrop-filter on the
    # pill itself, the selection drop could only refract the pill's labels
    # (its lift, extra bend and dispersion showed nothing).
    html = client.get("/").text
    assert 'class="nav-pill" data-liquid' not in html
    assert 'class="nav-pill-glass" data-liquid="capsule"' in html


def test_lifted_drop_disperses_and_bends_harder():
    # Held/dragged, the selection drop ramps chromatic dispersion and its own
    # bend (refraction ratio) past the parked maximum; at rest both are zero
    # extra. The lens preset builds the dispersion path even at ca 0.
    lq = _read("static/js/src/liquid.js")
    assert "setDispersion(ca)" in lq and "caLive: 1" in lq
    seg = _read("static/js/src/segmented.js")
    assert "lens.setDispersion(" in seg and "LIFT_BEND" in seg


def test_lifted_drop_outgrows_the_bar_and_magnifies_it():
    # Lifted, the drop inflates past the bar (uniformly, so it stays a capsule)
    # and blends to a magnifying profile whose edge offset is shallow enough
    # that the bar's own edge, a few px inside the drop, stays visible.
    seg = _read("static/js/src/segmented.js")
    assert "LIFT_OVER" in seg and "setProfileMix(" in seg and "LABEL_MAG" in seg
    lq = _read("static/js/src/liquid.js")
    assert "function bendMag(" in lq and "setProfileMix(t)" in lq and "out.alt = set()" in lq
