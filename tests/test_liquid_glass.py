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


def test_wide_gamut_filters_run_on_srgb_numbers():
    # On a wide-gamut screen Chromium runs every filter on Display-P3 numbers:
    # saturate/tone/gamma/screen landed up to ~78 levels off their sRGB answer (hue
    # shifts, a minty wash). gamut.js wraps each colour chain P3 -> sRGB -> P3.
    assert helpers._JS_SRC_FILES.index("js/src/gamut.js") < helpers._JS_SRC_FILES.index("js/src/liquid.js")
    gamut = _read("static/js/src/gamut.js")
    assert "(color-gamut: p3)" in gamut and gamut.count("'color-interpolation-filters': 'linearRGB'") == 2
    liquid = _read("static/js/src/liquid.js")
    assert "function setGamut(" in liquid and "Gamut.onChange(" in liquid
    assert "f.insertBefore(g.toS, g.frost)" in liquid, "the colour chain must start on sRGB numbers"


def test_css_saturate_goes_through_the_gamut_hook():
    # A bare saturate() runs on P3 numbers on wide-gamut Chromium (67 levels off on
    # sRGB green at 1.5). Each one is `var(--satf-NAME, saturate(X))`, and gamut.js
    # must build a filter for every NAME used.
    import re

    names = set(re.findall(r"'([\w]+)'", _read("static/js/src/gamut.js").split("SAT_NAMES = [", 1)[1].split("]", 1)[0]))
    for rel in helpers._CSS_FILES:
        css = _read("static/" + rel)
        bare = re.sub(r"var\(--satf-[\w]+, saturate\((?:var\([^)]*\)|[^)]*)\)\)", "", css)
        assert "saturate(" not in bare, f"{rel}: saturate() outside the gamut hook"
        for name, amount in re.findall(r"var\(--satf-([\w]+), saturate\(((?:var\([^)]*\)|[^)]*))\)\)", css):
            assert name in names, f"{rel}: --satf-{name} has no filter in gamut.js SAT_NAMES"
            want = f"var(--glass-sat-{name})" if not name[0].isdigit() else name.replace("_", ".")
            assert amount == want, f"{rel}: --satf-{name} wraps saturate({amount})"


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
        'class="cmd-panel" data-liquid="sheet"',
        'class="back-to-top" data-liquid="capsule"',
    ):
        assert needle in html, f"missing liquid hook: {needle}"


# ── Perf guards ──────────────────────────────────────────────────────────────
# Each of these was a measured regression; none shows up as a visual bug.


def test_maps_are_colour_proof_grey_planes():
    # Chromium colour-manages filter images and colour constants into the display's
    # space. On a wide-gamut screen an RGB-packed map (dx, dy, spec) came out mixed:
    # ~20% less bend, and the #808000 neutral leaked B >= 0.1 into the specular
    # mask (fog over every pane). Each quantity ships as its own grey image.
    src = _read("static/js/src/liquid.js")
    assert "#808000" not in src.split("function buildFilter", 1)[1], "a chromatic neutral leaks under colour management"
    assert "'flood-color': 'rgb(128,128,128)'" in src
    assert "function planeTree(" in src and "box(all, 0, k)" in src
    # Whole-map planes are box-filtered below SS: Chromium re-processes a backdrop
    # filter's feImage pixels every frame the backdrop moves (the nav pill's SS=3
    # planes, 431K px, were ~2.5ms compositor + ~4ms main thread per scroll frame).
    assert "const k = SS / 1.5;" in src
    # ...and the planes must not be repacked into a *coloured* map: Chromium converts
    # any feImage-derived result as a colour when feDisplacementMap reads it, so a
    # (R dx, G dy) map leaked ~20% of dy into dx (the reflection leaned a few degrees).
    # Only alpha and grey survive: dx rides in alpha, dy in a grey colour.
    graph = src.split("function buildFilter", 1)[1].split("function setRect", 1)[0]
    assert "xChannelSelector: 'A', yChannelSelector: 'G'" in graph
    assert "xChannelSelector: 'R'" not in graph and "operator: 'in', result" in graph
    # dx lives in alpha, so feImage edge coverage must not reach it: the filter's
    # bottom/right rows are only partly covered (~78% at DPR 1.25), and a
    # partly-transparent dy plane cut 'in' dx bent the bottom row ~7px left —
    # each colour's rim light ran ~10px past its edge. The dy plane goes opaque first.
    assert "values: '1 0 0 0 0  1 0 0 0 0  1 0 0 0 0  0 0 0 0 1', result: y + 'O'" in graph
    assert "in: y + 'O', in2: x + 'A', operator: 'in'" in graph
    # Small static glass wears one whole map per size: fewer filter steps than
    # nine-slice. Large sheets go sliced: a whole map is mostly neutral interior and
    # every map pixel is re-sent to the compositor each frame (palette: ~3.2M texels,
    # 13fps while typing → 60fps sliced).
    assert "mode === 'whole'" in src and "full || o.caLive || o.lift || o.sliced ? 'sliced' : 'whole'" in src
    for preset in ("panel", "sheet"):
        line = next(ln for ln in src.splitlines() if ln.strip().startswith(preset + ":"))
        assert "sliced: 1" in line, f"{preset} must use nine-slice maps (map pixels are re-sent every frame)"


def test_rim_is_one_read_of_one_signed_plane():
    # Light and dark edge share one plane (light - dark around mid-grey), read by one
    # arithmetic step. A second reader makes Chromium re-send the plane's images every
    # frame: a separate dark layer took Ctrl+K's close from 17.3 to 20.3ms a frame.
    src = _read("static/js/src/liquid.js")
    graph = src.split("function buildFilter", 1)[1].split("function setRect", 1)[0]
    assert graph.count("in: 'ps'") == 1 and "in2: 'ps'" not in graph
    # Uncovered plane must read as "no edge" (mid-grey), not as full dark (0).
    assert graph.count("merge('ps', 'noEdge',") == 2
    for preset in ("capsule", "lens", "bar", "header", "panel", "sheet"):
        line = next(ln for ln in src.splitlines() if ln.strip().startswith(preset + ":"))
        assert "edge: 0.3" in line, f"{preset} lost its dark edge"


def test_palette_panel_wears_no_glass_while_the_ghost_flies():
    # The panel's own handle put its filter back mid-flight (tiles landing, the
    # observer seeing it appear): two panes until landing, then one - over half the
    # panel's pixels changed on that frame. The hold must live inside wear().
    src = _read("static/js/src/liquid.js")
    wear = src.split("            wear() {", 1)[1].split("            },", 1)[0]
    assert "if (this.held)" in wear
    assert "h.hold(!on)" in _read("static/js/src/cmd-palette.js")


def test_worker_encodes_maps_itself():
    # convertToBlob is parked by Chromium while a page loads: finished maps waited
    # ~1s and a first visit showed glass at ~1.6s instead of ~0.6s.
    src = _read("static/js/src/liquid.js")
    assert "new CompressionStream('deflate')" in src and "return rd.readAsDataURL(await greyPng(n))" in src
    assert "land.rank = () =>" in src, "visible glass must be built before hidden glass"


def test_only_the_held_lens_is_supersampled():
    # Nearly clear while held, the drop has no frost to hide the point-sampled
    # bend: lines behind it broke into stair-steps. The rest twin keeps 1 sample.
    src = _read("static/js/src/liquid.js")
    assert "const LIFT_SS = 4;" in src
    assert "o.lift ? Object.assign({}, o, { ss: LIFT_SS }) : o, full, mode)" in src
    assert src.count("ss: LIFT_SS") == 1


def test_held_lens_glint_is_tinted_by_softened_glass():
    # Multiplied by the sharp glass, a thin bright line squeezed into the drop's
    # corner burnt out in blobs as it passed under the glint.
    src = _read("static/js/src/liquid.js")
    assert "in2: softRim ? 'tint' : 'tone'" in src
    assert "rimK(look, n.rimSoft)" in src, "a look blend must keep the halved encoding"


def test_pressed_glass_owns_the_pointer():
    # Uncaptured, dragging off a screenshot-viewer button hovered the page behind,
    # and letting go there clicked the backdrop, which closed the viewer.
    src = _read("static/js/src/press.js")
    assert "el.setPointerCapture(id)" in src
    assert "if (el.matches('[data-liquid=\"capsule\"]')) hold(el, e.pointerId);" in src
    assert "function onUp(e) {\n        letGo(e);" in src.replace("\r\n", "\n")


def test_lens_rests_on_its_own_tiles():
    # A lens spends nearly all its time parked, on a rest twin without its no-op
    # lifted paths. The twin wears the lens's own nine-slice tiles: a whole map
    # downsampled to 1.5 texels/px differed by up to ~18 levels at the rim, so the
    # lens visibly changed just after every move settled.
    src = _read("static/js/src/liquid.js")
    assert "Object.assign({}, o, { caLive: 0, lift: null }), false, 'sliced')" in src
    assert "const restOn = () => fxRest && !h.lifted && h.restReady;" in src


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
    for preset in ("capsule:", "lens:", "bar:", "panel:", "sheet:"):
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


def test_offscreen_glass_wears_no_filter():
    # A lens that had scrolled away (the profile heatmap toggle) kept its backdrop
    # filter evaluated; its backdrop is the WebGPU canvas, so every canvas present
    # stalled 4-13ms until the filter was re-applied. Off-screen glass drops it.
    src = _read("static/js/src/liquid.js")
    assert (
        "new IntersectionObserver(" in src
        and "this.onScreen && this.shown && !(g && g.draws(el)) ? ref() : 'none'" in src
    )


def test_filter_is_a_chain_of_stages():
    # Chromium sends a backdrop filter to the compositor as a tree: any result read
    # twice is written out (and run) once per reader, map images included, every
    # frame. One graph shipped the palette's maps 21 times a frame (~80ms of compositor
    # per repaint). Chained url() stages pass finished images: same pixels, no copies.
    src = _read("static/js/src/liquid.js")
    graph = src.split("function buildFilter", 1)[1].split("function setRect", 1)[0]
    assert "stage(id + '-a')" in graph and "stage(id + '-b')" in graph and "stage(id + '-c')" in graph
    assert "dmap('SourceGraphic', 'lr', o.ca)" in graph, "dispersion must read the lens stage, not re-run it"
    assert "nodes.sat = mk('feColorMatrix', { in: withCA ? 'SourceGraphic' : 'lensFrost'" in graph
    # No dispersion = nothing read twice, so one filter: same pixels, ~15% less compositor time.
    assert "const fc = withCA ? stage(id + '-c') : fa;" in graph
    assert "ref: stages.map(" in graph
    for caller in ("cmd-palette.js", "nav.js", "segmented.js"):
        assert "url(#" not in _read(f"static/js/src/{caller}"), "callers must not build url(#id) themselves"


def test_invisible_glass_wears_no_filter(client):
    # A backdrop filter runs at opacity 0 too: the hidden captures selection bar cost
    # ~4.5ms of compositor per frame. Glass under an opaque modal scrim is blurred
    # past recognition but would re-run inside the scrim's backdrop every frame.
    src = _read("static/js/src/liquid.js")
    assert "data-liquid-show" in src
    assert 'data-liquid-show="visible"' in client.get("/").text
    assert 'data-liquid-show="is-open"' in _read("templates/captures_content.html")
    pal = _read("static/js/src/cmd-palette.js")
    assert "window.holdAurora(true)" in pal and "window.holdAurora = function" in _read("static/js/glass-webgpu.js")


def test_modal_scrim_is_cut_away_under_the_sheet():
    # Control Center look: blurred page around a clear sheet. The scrim's blur must
    # not sit under the sheet (it would refract mush) — an even-odd clip-path hole
    # that follows the morph's glass each frame (a cheap style write, unlike a mask image).
    pal = _read("static/js/src/cmd-palette.js")
    assert "path(evenodd," in pal and "_cmdHole(backdrop, parseFloat(ghost.style.left)" in pal
