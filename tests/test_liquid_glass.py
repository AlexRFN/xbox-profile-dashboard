"""Liquid Glass chrome-layer guards.

Pins the structural invariants of static/js/src/liquid.js + static/css/liquid.css
that fail *silently* in a browser (glass just quietly stops refracting, or two
glass systems stack on one element). Pure-logic optics are left to the browser;
these are cheap source/markup checks in the spirit of test_perf_guards.py.
"""

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

import helpers
from database.cache import _cache_clear_all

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


def test_wide_screens_get_the_lens_colours_they_would_get_by_the_long_way():
    # P3 -> sRGB, saturate, tone, -> P3 cost the graphics chip as much as the whole frost. liquid.js WIDE is that as matrix,
    # curve, matrix, fitted once: whoever changes a preset's saturate, tone or curve has to fit it again.
    src = _read("static/js/src/liquid.js")
    to_srgb, to_p3 = (
        [
            [float(v) for v in row.split()[:3]]
            for row in re.search(name + r" = '([^']+)'", _read("static/js/src/gamut.js"))[1].split("  ")[:3]
        ]
        for name in ("P3_TO_SRGB", "SRGB_TO_P3")
    )
    clamp = lambda v: min(1.0, max(0.0, v))  # noqa: E731
    times = lambda m, c: [clamp(sum(a * b for a, b in zip(r, c, strict=True))) for r in m]  # noqa: E731
    light = lambda v: v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4  # noqa: E731
    shown = lambda v: 12.92 * v if v <= 0.0031308 else 1.055 * v ** (1 / 2.4) - 0.055  # noqa: E731
    convert = lambda m, c: [shown(v) for v in times(m, [light(v) for v in c])]  # noqa: E731

    def curve(ys, v):
        at = clamp(v) * (len(ys) - 1)
        i = min(len(ys) - 2, int(at))
        return ys[i] + (ys[i + 1] - ys[i]) * (at - i)

    numbers = lambda text: [float(v) for v in re.findall(r"-?\d+\.?\d*", text)]  # noqa: E731
    presets = {m[1]: m[2] for m in re.finditer(r"^        (\w+):\s+\{ (.*blur:.*) \},$", src, re.M)}
    assert set(presets) == {"capsule", "bar", "header", "panel", "sheet"}
    for name, text in presets.items():
        number = {k: float(v) for k, v in re.findall(r"\b(\w+): ([\d.]+)", text)}
        ys = numbers(re.search(("BUTTON" if "curve: 'button'" in text else "CARD") + r"_TONE = \[([^\]]+)\]", src)[1])
        ys += [ys[9] + (i / 12 - 0.75) * 0.86 * number["knee"] for i in (10, 11, 12)]
        ys = [y * number["tone"] / 0.86 for y in ys]
        s = number["saturate"]
        saturate = [[w + (s * (i == k)) - s * w for k, w in enumerate((0.213, 0.715, 0.072))] for i in range(3)]
        named = re.search(r"wide: '(\w+)'", text)
        wide = src.split("const WIDE = {", 1)[1].split((named[1] if named else "card") + ": {", 1)[1]
        pre, tone, post = (
            numbers(wide.split(key + ": [", 1)[1].split("],\n", 1)[0]) for key in ("pre", "tone", "post")
        )
        pre, post = ([m[i : i + 3] for i in (0, 3, 6)] for m in (pre, post))
        steps = [i / 8 for i in range(9)]
        off = {"grey": [], "soft": [], "any": []}
        for c in ((r, g, b) for r in steps for g in steps for b in steps):
            exact = convert(to_p3, [curve(ys, v) for v in times(saturate, c)])
            short = times(post, [curve(tone, v) for v in times(pre, convert(to_p3, c))])
            d = 255 * max(abs(a - b) for a, b in zip(exact, short, strict=True))
            off["any"].append(d)
            if max(c) - min(c) <= 0.25:
                off["soft"].append(d)
            if max(c) == min(c):
                off["grey"].append(d)
        assert off["any"][0] < 0.5, f"{name}: black is not black"
        assert max(off["grey"]) < 2.5 and max(off["soft"]) < 7 and max(off["any"]) < 18, (
            name,
            {k: max(v) for k, v in off.items()},
        )
    assert to_srgb  # the way there is what `pre` begins with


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
        'class="nav-pill-track drop" id="nav-pill-track"',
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
    assert "const k = SS / MAP_D;" in src
    # ...and the planes must not be repacked into a *coloured* map: Chromium converts
    # any feImage-derived result as a colour when feDisplacementMap reads it, so a
    # (R dx, G dy) map leaked ~20% of dy into dx (the reflection leaned a few degrees).
    # Only alpha and grey survive: dy rides in alpha, dx in a grey colour. (Grey is stored times
    # alpha and loses half its steps; the long edges of a bar or a sheet bend up and down.)
    graph = src.split("function buildFilter", 1)[1].split("function setRect", 1)[0]
    assert "xChannelSelector: 'G', yChannelSelector: 'A'" in graph
    assert "xChannelSelector: 'R'" not in graph and "operator: 'in', result" in graph
    # dy lives in alpha, so feImage edge coverage must not reach it: the filter's
    # bottom/right rows are only partly covered (~78% at DPR 1.25), and a
    # partly-transparent dy plane cut 'in' dx bent the bottom row ~7px left —
    # each colour's rim light ran ~10px past its edge. The dy plane goes opaque first.
    assert "values: '1 0 0 0 0  1 0 0 0 0  1 0 0 0 0  0 0 0 0 1', result: x + 'O'" in graph
    assert "in: x + 'O', in2: y + 'A', operator: 'in'" in graph
    # Large glass: a map for each piece at the edge, grey dx with dy in the image's own alpha. Its last pixel row is
    # only partly covered too, so a piece goes on for OUT px outside the glass.
    assert "px[p + 3] = src.px[from + 1];" in src and "p.k === 'm' ? outward(n, R[n]) : R[n]" in src
    assert "h[9]=n.alpha?4:0" in src, "the map's alpha has to reach the picture"
    # Small static glass wears one whole map per size: fewer filter steps than
    # nine-slice. Large sheets go sliced: a whole map is mostly neutral interior and
    # every map pixel is re-sent to the compositor each frame (palette: ~3.2M texels,
    # 13fps while typing → 60fps sliced).
    assert "mode === 'whole'" in src and "full || o.sliced ? 'sliced' : 'whole'" in src
    for preset in ("panel", "sheet"):
        line = next(ln for ln in src.splitlines() if ln.strip().startswith(preset + ":"))
        assert "sliced: 1" in line, f"{preset} must use nine-slice maps (map pixels are re-sent every frame)"


def test_rim_is_one_read_of_one_signed_plane():
    # Light and dark edge share one plane (light - dark around mid-grey), read by one
    # arithmetic step. A second reader makes Chromium re-send the plane's images every
    # frame: a separate dark layer took Ctrl+K's close from 17.3 to 20.3ms a frame.
    src = _read("static/js/src/liquid.js")
    graph = src.split("function buildFilter", 1)[1].split("function setRect", 1)[0]
    assert graph.count("mk('feComposite', { in: ps, in2: 'tint' + n") == 1 and "in2: ps" not in graph
    # Uncovered plane must read as "no edge" (mid-grey), not as full dark (0).
    assert graph.count("merge('ps', 'noEdge',") == 2
    for preset in ("capsule", "bar", "header", "panel", "sheet"):
        line = next(ln for ln in src.splitlines() if ln.strip().startswith(preset + ":"))
        # `edge` is a wide dark band inside the glass, which crushes dark pages.
        assert "edge: 0," in line, f"{preset} blackens its edge"
        # Same colour and rim as the GPU cards, or the two glasses read as two materials.
        assert float(re.findall(r"saturate: ([\d.]+)", line)[0]) <= 1.23, f"{preset} oversaturates"
        # The toast's dark fill covers a quarter of its light, so it needs more to match.
        assert float(re.findall(r"spec: ([\d.]+)", line)[0]) <= 2, f"{preset} draws an outline"


def test_a_panel_wears_no_glass_while_a_stand_in_flies():
    # The panel's own handle put its filter back mid-flight (tiles landing, the
    # observer seeing it appear): two panes until landing, then one - over half the
    # panel's pixels changed on that frame. The hold must live inside wear().
    src = _read("static/js/src/liquid.js")
    wear = src.split("            wear() {", 1)[1].split("            },", 1)[0]
    assert "if (this.held)" in wear
    assert "lens.hold(true)" in _read("static/js/src/pour.js")


def test_worker_encodes_maps_itself():
    # convertToBlob is parked by Chromium while a page loads: finished maps waited
    # ~1s and a first visit showed glass at ~1.6s instead of ~0.6s.
    src = _read("static/js/src/liquid.js")
    assert "new CompressionStream('deflate')" in src and "return rd.readAsDataURL(await greyPng(n))" in src
    assert "land.rank = () =>" in src, "visible glass must be built before hidden glass"


def test_pressed_glass_owns_the_pointer():
    # Uncaptured, dragging off a screenshot-viewer button hovered the page behind,
    # and letting go there clicked the backdrop, which closed the viewer.
    src = _read("static/js/src/press.js")
    assert "el.setPointerCapture(id)" in src
    assert "if (el.matches('[data-liquid=\"capsule\"]')) hold(el, e.pointerId);" in src
    assert "function onUp(e) {\n        letGo(e);" in src.replace("\r\n", "\n")


def test_tiles_build_off_the_main_thread():
    # First-load tile builds were a ~190ms main-thread freeze before the worker.
    src = _read("static/js/src/liquid.js")
    assert "new Worker(" in src and "convertToBlob" in src


def test_aurora_rests_when_idle():
    # A perpetually drifting aurora re-ran every liquid backdrop filter 60x/s on
    # an untouched page (~830ms/s GPU). It must ease to rest without input.
    src = _read("static/js/glass-webgpu.js")
    assert "AURORA_AWAKE_MS" in src and "auroraLive = _drift > 0 || _flowMix < 1 || _flowVel !== 0" in src
    # Its last steps are too small to see, and each one draws the whole window.
    assert "if (!awake && _drift < 0.02) _drift = 0;" in src


def test_profile_content_cards_have_no_ungated_backdrop_blur():
    # ~70 cards each re-blurring every scroll frame dropped 23/300 frames.
    css = _read("static/css/profile.css")
    block = css.split("\n.playing-game-card {", 1)[1].split("}", 1)[0]
    # Nor a tinted box of its own: it already sits on a pane of glass.
    assert "backdrop-filter" not in block and "background" not in block and "box-shadow" not in block
    assert "backdrop-filter" not in _read("static/css/trophywall.css")


def test_trophy_wall_lands_by_the_one_rule():
    # In sight only, nothing while the page flies past, settled at once with reduced motion.
    js = _read("static/js/src/trophywall.js")
    assert js.count("if (passing()) { els.forEach(settle); return; }") == 2
    assert "if (_scrollingFast()) flungAt = performance.now();" in js
    assert "if (_reducedMotion) { tiles.forEach(settle); return; }" in js
    # A row that comes into view later goes on with the same wave, never ahead of the one above.
    assert "nextRow = now + wait + rows.length * WALL_ROW * squeeze;" in js
    # Both ways onto the page start it: a full load and a tab switch.
    assert "initTrophyWall();" in _read("static/js/src/init.js")
    assert "initTrophyWall(main);" in _read("static/js/src/nav.js")
    # Only what the GPU can move by itself.
    css = _read("static/css/trophywall.css")
    for frames in re.findall(r"@keyframes tw-\w+ \{(.*?)\n?\}\n", css, re.S):
        assert set(re.findall(r"([a-z-]+):", frames)) <= {"opacity", "transform"}


def test_segmented_controls_set_up_in_the_spa_swap():
    # preload.js cache-hit and back/forward swaps dispatch only a synthetic
    # htmx:afterSwap (no afterSettle), so a Segmented scan tied to afterSettle
    # never ran: the timeline range bar stayed a full-width GPU glass slab. It
    # must run in _reinitMain, before the GPU prewarm measures the new page.
    src = _read("static/js/src/nav.js")
    body = src.split("function _reinitMain(main, process)", 1)[1]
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
    src = _read("static/js/src/drop.js")
    assert "span('drop-label', st.strip)" in src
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


def test_nav_glass_sends_no_repeated_map_texels():
    # Chromium copies every map texel again on each frame the page submits. The nav bar's long
    # middle is one column repeated: kept once and stretched, the same picture.
    src = _read("static/js/src/liquid.js")
    assert "cut: cutPlanes({ x, y, s })" in src
    assert "cutPlanes.toString(), planeTree.toString()," in src, "the worker needs it too"
    assert "wholePixels.toString() + cutPlanes.toString()" in src, "or old maps stay cached"
    assert "< 30000) return null;" in src, "more pieces cost more than a chip's texels"


def test_filter_cost_stays_flat():
    # Measured: every filter primitive is a render pass re-run each frame the
    # backdrop moves (~0.05-0.08ms per element). 4x supersampling plus a
    # supersampled dispersion path took the nav to ~24ms GPU/frame (20fps).
    # Anti-aliasing now comes free from frosting *after* the displacement.
    src = _read("static/js/src/liquid.js")
    graph = src.split("function buildFilter", 1)[1].split("function setRect", 1)[0]
    # One bend per pane, or one for each piece at the edge of a large one: the middle of an open sheet is passed on as it is.
    assert graph.count("mk('feDisplacementMap'") == 1 and "if (!o.edges) bends.all = bend('map', 'bent');" in graph
    assert all(
        "edges: 1" in next(ln for ln in src.splitlines() if ln.strip().startswith(p + ":")) for p in ("panel", "sheet")
    )
    assert "in: 'bent', stdDeviation" in graph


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
    assert "bendAt(Math.max(db, 0), o)" in src


def test_nav_pill_is_not_a_backdrop_root(client):
    # The pill's glass is a layer inside it: with the backdrop-filter on the
    # pill itself, the selection drop could only refract the pill's labels
    # (its lift, extra bend and dispersion showed nothing).
    html = client.get("/").text
    assert 'class="nav-pill" data-liquid' not in html
    assert 'class="nav-pill-glass" data-liquid="capsule"' in html


def test_offscreen_glass_wears_no_filter():
    # A lens that had scrolled away (the profile heatmap toggle) kept its backdrop
    # filter evaluated; its backdrop is the WebGPU canvas, so every canvas present
    # stalled 4-13ms until the filter was re-applied. Off-screen glass drops it.
    src = _read("static/js/src/liquid.js")
    assert (
        "new IntersectionObserver(" in src
        and "this.onScreen && this.shown && !(g && g.draws(el)) ? fx.ref : 'none'" in src
    )


def test_filter_is_a_chain_of_stages():
    # Chromium sends a backdrop filter to the compositor as a tree: any result read
    # twice is written out (and run) once per reader, map images included, every
    # frame. One graph shipped the palette's maps 21 times a frame (~80ms of compositor
    # per repaint). Chained url() stages pass finished images: same pixels, no copies.
    src = _read("static/js/src/liquid.js")
    graph = src.split("function buildFilter", 1)[1].split("function setRect", 1)[0]
    # The colour stands in front of the boundary: the rim's light reads the toned glass twice, and everything in its own
    # stage runs once for each reader.
    assert "stage(id + '-a')" in graph and "const fc = stage(id + '-c');" in graph
    first, second = graph.split("const fc = stage(id + '-c');", 1)
    assert "nodes.pre = f.appendChild(" in first and "nodes.post = mk(" in first and "nodes.pre" not in second
    assert "ref: 'url(#' + fa.id + ') url(#' + fc.id + ')'" in graph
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
    # From the second load on the maps are kept, and the glass is worn during the first layout: whether it
    # shows has to be known by then. It was not, and both wore their filter unseen on every page.
    attach = src.split("_handles.set(el, h);", 1)[1]
    assert attach.index("h.shown = el.classList.contains(showCls)") < attach.index("h.layout(")
    pal = _read("static/js/src/cmd-palette.js")
    assert "window.holdAurora(true)" in pal and "window.holdAurora = function" in _read("static/js/glass-webgpu.js")


def test_modal_scrim_is_cut_away_under_the_sheet():
    # Control Center look: blurred page around a clear sheet. The scrim's blur must
    # not sit under the sheet (it would refract mush) — an even-odd clip-path hole
    # at rest, and sharp pieces in the blur's own filter while the glass is on its way.
    pal = _read("static/js/src/cmd-palette.js")
    assert "path(evenodd," in pal and "_cmdHole(backdrop, at.x, at.y, at.w, at.h, at.rad, true)" in pal
    # It comes with the sheet, on battery as well: after it, the page went soft by itself (the owner, 1 January 2027).
    assert "battery" not in pal.lower().replace("on battery, and looked wrong", "")


def test_the_moving_hole_is_made_in_the_blur_and_never_reaches_past_the_sheet():
    """Each change of a clip-path has a mask as large as the window painted anew. So on the way rectangles of the sharp page
    lie in the blur's filter: one that reached out of the rounded shape would show beside the glass."""
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    pal, liquid = _read("static/js/src/cmd-palette.js"), _read("static/js/src/liquid.js")
    hole = (
        "function _cmdHole(" + pal.split("function _cmdHole(", 1)[1].split("// Hole at an element's layout box", 1)[0]
    )
    rect = "function setRect(" + liquid.split("    function setRect(", 1)[1].split("\n    }\n", 1)[0] + "\n}"
    holed = "function holed(" + liquid.split("    function holed(", 1)[1].split("\n    }\n", 1)[0] + "\n}"
    code = (
        """
    globalThis.window = { devicePixelRatio: 1 };
    globalThis.innerWidth = 1536; globalThis.innerHeight = 864;
    globalThis.getComputedStyle = () => ({ backdropFilter: 'blur(14px)', backgroundColor: 'rgba(0, 0, 0, 0.06)' });
    const node = (tag, a) => ({ tag, a: { ...a }, kids: [], get id() { return this.a.id; }, setAttribute(k, v) { this.a[k] = v; },
        appendChild(e) { this.kids.push(e); e.in = this; return e; }, append(e) { this.appendChild(e); }, remove() { this.in.kids.splice(this.in.kids.indexOf(this), 1); } });
    const mk = node, root = node('svg'), svgRoot = () => root;
    let _seq = 0;
    """
        + rect
        + holed
        + """
    const LiquidGlass = { holed };
    """
        + hole
        + """
    const scrim = { style: {} }, other = { style: {} }, steps = [], out = { past: [], bare: 0, twice: 0 };
    const note = () => steps.push({ ...scrim.style, filters: root.kids.length });
    _cmdHole(scrim, 1240, 8, 70, 30, 15, true); note();
    const graph = root.kids[0].kids.map((e) => [e.tag, e.a, e.kids.map((k) => [k.tag, k.a])]), region = { ...root.kids[0].a };
    _cmdHole(other, 1240, 8, 70, 30, 15, true);       // the rehearsal's
    _cmdHole(scrim, 436, 92, 640, 550, 28); note();
    _cmdHole(scrim); note();
    for (const d of [1, 1.25, 1.5, 2]) for (const [w, h] of [[70, 30], [72.4, 34.1], [180, 180], [452.6, 334.5], [588.7, 485.7], [659, 575], [640, 550], [420, 380]])
        for (const k of [0, 0.1, 0.35, 0.7, 1]) for (const at of [0, 0.37, 0.81]) {
            window.devicePixelRatio = d;
            const x = 100 + at, y = 50 + at, r = k * Math.min(w, h) / 2, all = _cmdPieces(x, y, w, h, r), box = [w, h, r, d];
            // (A strip without an area is not drawn: setRect.)
            for (const [l, t, pw, ph] of all.filter((q) => q[2] > 0 && q[3] > 0)) for (const px of [l, l + pw]) for (const py of [t, t + ph]) {
                // How far past the rounded shape; it is convex, so the corners speak for the piece.
                const qx = Math.abs(px - x - w / 2) - w / 2 + r, qy = Math.abs(py - y - h / 2) - h / 2 + r;
                if (Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r > 1e-6) out.past.push(box);
                if (Math.abs(px * d - Math.round(px * d)) > 1e-6 || Math.abs(py * d - Math.round(py * d)) > 1e-6) out.past.push(['between pixels', box]);
            }
            if (w < 100) continue;      // a button's height is few pixels: rounding alone takes a tenth
            const area = all.reduce((sum, [, , pw, ph]) => sum + Math.max(pw, 0) * Math.max(ph, 0), 0);
            if (area > w * h) out.twice++;
            let covered = 0, n = 0;
            for (let i = 0.5; i < 120; i++) for (let j = 0.5; j < 120; j++) {
                const px = x + w * i / 120, py = y + h * j / 120;
                const qx = Math.abs(px - x - w / 2) - w / 2 + r, qy = Math.abs(py - y - h / 2) - h / 2 + r;
                if (Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) > r) continue;
                n++;
                if (all.some(([l, t, pw, ph]) => px >= l && px <= l + pw && py >= t && py <= t + ph)) covered++;
            }
            out.bare = Math.max(out.bare, 1 - covered / n);
        }
    console.log(JSON.stringify({ ...out, steps, graph, region }));
    """
    )
    done = subprocess.run([node, "-"], input=code, capture_output=True, encoding="utf-8", check=True, timeout=30)
    got = json.loads(done.stdout)
    assert got["past"] == [], "a sharp piece beside the glass"
    assert got["bare"] < 0.05, (
        "nearly all of the shape is sharp, a full circle too: what is left shows through as steps"
    )
    assert got["twice"] == 0, "side by side: what lies over another costs as much again"
    moving, rest, gone = got["steps"]
    assert moving["backdropFilter"].startswith("url(#") and not moving["clipPath"] and moving["filters"] == 1
    assert moving["background"] == "none", "the fill would darken the sharp pieces too"
    assert rest["clipPath"].startswith("path(evenodd,") and not rest["backdropFilter"] and not rest["background"]
    assert rest["filters"] == 1, "its own filter is gone, the rehearsal's stays"
    assert not gone["clipPath"] and not gone["backdropFilter"]
    blur, tint, *pieces, merge = got["graph"]
    assert got["region"]["color-interpolation-filters"] == "sRGB" and blur[1]["stdDeviation"] == 14
    assert tint[2][0][1]["slope"] == "0.9400"
    # Blurred with nothing beyond the window it is see-through there, down to a quarter in the corners.
    assert tint[2][3][1]["tableValues"].split()[1:] == ["1"] * 5
    assert all(tag == "feOffset" and a["in"] == "SourceGraphic" and a["width"] >= 0 for tag, a, _ in pieces)
    assert [k[1]["in"] for k in merge[2]] == ["page"] + [a["result"] for _, a, _ in pieces], "read once each"


def test_card_glass_has_depth_not_an_outline():
    # A strong, even rim read as a drawn outline and covered the fold; an outer shadow
    # looked heavy, and so in the end did a shade inside the top edge (the iPhone has none,
    # and it made the top's glint and the bottom's look unequal). Depth is the fold itself.
    core = _read("static/js/glass-core.js")
    assert "name: 'innerShade'" not in core and "name: 'dropShadow'" not in core
    css = _read("static/css/liquid.css")
    assert "--lg-shade" not in css and "inset 0 4px 10px rgba(0" not in css
    assert "if (line <= 0.004) { discard; }" in core, "outside the glass: the side hairline, nothing else"
    rim = core.split("name: 'rimLight'", 1)[1].split("name: 'envReflection'", 1)[0]
    assert "sheen" not in rim and "max(rimLit - rimDark * (1.0 - rimLit), 0.0)" in rim, (
        "the rim must never darken the fold"
    )
    # An even line all round looked drawn on. The edge mirrors what is around the panel,
    # so it differs on every side; the line only follows that light.
    assert "name: 'edgeMirror'" in core and "smoothstep(0.02, 0.45, caughtLum)" in rim
    assert "let rimFed = 1.05 - 0.72 *" in rim, "the light must ease off over a bright page, not grow"
    # Splitting the colours drew fringes in the corners; an iPhone shows none.
    assert "CA_STRENGTH" not in core and "uvR" not in core


def test_card_glass_shows_the_page_in_its_own_colours():
    # Saturation of 1.8-2.6 pushed soft colours to flat primaries.
    core = _read("static/js/glass-core.js")
    tiers = core.split("var TIER_VALUES = {", 1)[1].split("};", 1)[0]
    sats = [float(s) for s in re.findall(r"sat:([\d.]+)", tiers)]
    assert len(sats) == 6 and max(sats) <= 1.3


def test_small_text_has_lighter_greys_on_glass():
    # The two dimmest greys sat below 3:1 on most of the Friends page.
    page = _read("static/css/tokens.css")
    glass = _read("static/css/overhaul.css").split("/* ── Text on the glass ──", 1)[1].split("}", 1)[0]

    def light(css, name):
        return sum(bytes.fromhex(re.search(name + r": #([0-9a-f]{6});", css)[1]))

    for name in ("--text-body", "--text-secondary", "--text-tertiary"):
        assert light(glass, name) > light(page, name)
    assert light(glass, "--text-tertiary") > 3 * 180, "placeholders and captions use this one"
    assert "--muted-color:" in page and "--muted-color:" in glass


def test_placeholders_take_the_apps_grey():
    # Chrome's own (117, 117, 117) was the hardest text in the app to read.
    assert "::placeholder { color: var(--text-tertiary); opacity: 1; }" in _read("static/css/base.css")


def test_ctrl_k_magnifier_can_be_copied_at_once():
    # A copied <use> icon is empty for its first frame: the magnifier blinked as it took off.
    for name in ("templates/_shell_nav_open.html", "templates/_shell_main_close.html"):
        assert '<circle cx="11" cy="11" r="8"' in _read(name)
        assert "icon('search'" not in _read(name)


def test_no_css_border_is_drawn_over_gpu_glass():
    # An even 10% white line sat exactly where the glass folds and mirrors the page.
    css = _read("static/css/overhaul.css").split("/* ── No drawn border on GPU glass ──", 1)[1]
    children, panes = css.split(".glass-refract :is(")[1:3]
    assert "> * {" in children, "controls inside a pane keep their own border"
    selectors, body = panes.split("{", 1)
    assert "--glass-border: transparent;" in body.split("}", 1)[0]
    for name in ("article", ".friend-card", ".game-row", ".sidebar-widget", ".fchip"):
        assert name in selectors


def test_controls_inside_a_pane_keep_an_edge():
    # Clearing the borders left the status bar, date button and notes field with no outline
    # at all: a control inside a pane gets no visible glass edge of its own.
    css = _read("static/css/overhaul.css").split("A control inside a pane is not a second sheet", 1)[1]
    selectors, body = css.split("*/", 1)[1].split("{", 1)
    for name in (".view-toggle", ".hm-seg", "button.outline", "textarea", "select"):
        assert name in selectors
    assert "--glass-border: rgba(255, 255, 255, 0.16);" in body.split("}", 1)[0]


def test_background_takes_its_colours_from_a_game():
    # The game page names its own cover; every other page falls back to the canvas's.
    assert 'data-flow-art="{{ game.display_image|thumb(48) }}"' in _read("templates/game_detail_content.html")
    assert "data-flow-art=" in _read("templates/_shell_nav_open.html")
    flow = _read("static/js/glass-flow.js")
    assert "#main [data-flow-art]" in flow and "defaultField" in flow
    gpu = _read("static/js/glass-webgpu.js")
    assert "if (url !== _flowUrl) return;" in gpu, "a slow cover must not overwrite a newer page's colours"
    close = _read("templates/_shell_main_close.html")
    assert close.index("glass-core.js") < close.index("glass-flow.js") < close.index("glass-webgpu.js")


async def test_background_falls_back_to_the_last_played_game(client):
    from database import get_page_context_data
    from database.connection import get_connection

    assert (await get_page_context_data())["flow_art"] is None
    conn = await get_connection()
    for tid, played, art in (
        ("1", "2026-01-01T00:00:00Z", "https://x/old.png"),
        ("2", "2026-03-01T00:00:00Z", "https://x/new.png"),
        ("3", "2026-04-01T00:00:00Z", ""),
        ("4", None, "https://x/never.png"),
    ):
        await conn.execute(
            "INSERT INTO games (title_id, name, last_played, display_image) VALUES (?, ?, ?, ?)",
            (tid, tid, played, art),
        )
    await conn.commit()
    _cache_clear_all()
    assert (await get_page_context_data())["flow_art"] == "https://x/new.png"
    assert 'data-flow-art="https://x/new.png"' in client.get("/library").text
    # And with every page that is swapped in: the canvas stays, and kept the old game's colours after a sync.
    swapped = client.get("/library", headers={"HX-Request": "true", "HX-Target": "main", "X-SPA-Nav": "true"}).text
    assert 'data-last-art="https://x/new.png"' in swapped and "data-flow-art" not in swapped
    meta = _read("static/js/src/nav.js").split("function _processSPAMeta(main) {")[1].split("\n}\n")[0]
    assert "setAttribute('data-flow-art', meta.dataset.lastArt)" in meta


def test_glass_renderer_does_no_work_nobody_sees():
    core = _read("static/js/glass-core.js")
    gpu = _read("static/js/glass-webgpu.js")
    # The flat middle of a panel is most of its pixels: bend, mirror and rim stay in the edge.
    stages = core.split("var GLASS_STAGES = [", 1)[1]
    assert stages.count("if (inEdge) {") == 2
    assert "reveal" not in stages and "HDR_SPEC_GAIN" not in core + gpu
    # The background runs on a clock that slows with the drift.
    assert "FLOW_INTERVAL_MS / pace" in gpu
    # A lost device must not leave a frozen canvas behind.
    assert "device.lost.then(" in gpu and "_glassPaused || _lost" in gpu


def test_first_game_opened_is_rehearsed_on_the_page_that_links_to_it():
    # In a browser that has never shown the app, the GPU driver built a dozen programs while
    # the first game opened: up to 317ms for one frame. They are drawn once, unseen, before.
    src = _read("static/js/src/rehearse.js")
    acts = src.split("const ACTS = [", 1)[1]
    # On every page, also on one without games or captures: or it lands in the first one opened.
    for name in ("game", "viewer"):
        assert f"name: '{name}', here: 'body'," in acts
    # Real classes from the game page; a rename there would quietly bring the hitch back.
    page = _read("templates/game_detail_content.html")
    for cls in ("game-hero", "hero-image-wrap", "mythic", "track-status"):
        assert cls in acts and cls in page, cls
    # The timeline's new cards were not on the list: the first game opened from there held a frame for 185ms.
    zoom = re.findall(r"'(\.lib-grid-card, [^']*\.tw-cover, \.pc-cover[^']*)'", src)
    assert len(zoom) == 2 and all(".tl-card" in z and ".game-row[data-href]" in z for z in zoom)


def test_background_never_snaps_or_stops_with_the_page():
    # It was tied to the scroll position: a tab change resets that, and the folds jumped 150px
    # in one frame. And it froze with the panels for as long as the next page took to arrive.
    src = _read("static/js/glass-webgpu.js")
    advance = src.split("function advanceFlow(scrollY) {", 1)[1].split("\n    }", 1)[0]
    assert "FLOW_CARRY_MAX" in advance and "_flowOffset += _flowVel * dt" in advance
    assert "auroraUniformData[2] = _flowOffset;" in src
    paused = src.split("if (_glassPaused) {", 1)[1].split("return;", 1)[0]
    assert "advanceFlow(" in paused and "_pausedFrames++ > 0" in paused


def test_covers_light_the_page_and_the_glass_on_it():
    # One attribute opts a cover in; every game is lit alike, finished or not.
    assert '<div class="lib-grid-art" data-light>' in _read("templates/macros.html")
    close = _read("templates/_shell_main_close.html")
    assert close.index("glass-light.js") < close.index("glass-core.js"), "the glass shader includes its code"
    # The page and the glass read the same light, so a card shows its neighbours' too.
    core = _read("static/js/glass-core.js")
    gpu = _read("static/js/glass-webgpu.js")
    assert "lightPage(blurred, textureSampleLevel(lightField" in core
    assert "lightPage(col, textureSampleLevel(lightField" in gpu
    assert core.index("name: 'coverLight'") < core.index("name: 'colorGrade'"), "bend, shade and rim act on the light"
    # Black covers glow in their logo's colour, and no hue may glare behind the caption.
    assert "LUM / Math.max(lum(sig[0]" in _read("static/js/glass-light.js")
    assert "_cachedLight[i] ? core.LIGHT_REACH_PX : 50" in gpu, "light popped at the edge of the screen"


def test_cover_light_costs_nothing_where_nothing_is_lit():
    light = _read("static/js/glass-light.js")
    assert "new Worker(" in light, "reading covers on the page's thread cost a fling a dozen frames"
    assert "addEventListener('load', hooks.wake" in light, "a late cover lit up only once something else moved"
    assert "if (rest !== want) api.busy = true;" in light and "if (ink.up !== want) api.busy = true;" in light, (
        "a glow that has arrived must let the page rest"
    )
    gpu = _read("static/js/glass-webgpu.js")
    assert "|| lights.busy || touch.busy;" in gpu
    assert "var lightOn = _litCount > 0" in gpu
    assert "if (lit > 0.0) {" in _read("static/js/glass-core.js")


def test_nothing_is_drawn_behind_an_opaque_cover():
    # Covers hide most of a grid card, yet the page and the glass were both shaded under them:
    # 44% of the final pass.
    light = _read("static/js/glass-light.js")
    gpu = _read("static/js/glass-webgpu.js")
    hidden = light.split("var HIDDEN_WGSL", 1)[1].split("`;", 1)[0]
    # A card that is fading or arriving, or whose picture isn't in, may still show its glass.
    assert "panel.opac.y <= 0.0 || panel.opac.x < 0.999" in hidden
    assert "if (lightOn && !_glassPaused) {" in gpu, "cards may be gone from under their glass during a page change"
    assert "presentFormat, null, BEHIND_COVERS)" in gpu and "depthStencil: BEHIND_COVERS," in gpu
    # It relies on the art box being opaque even before its image is.
    art = _read("static/css/library.css").split(".lib-grid-art {", 1)[1].split("}", 1)[0]
    assert "background: var(--surface-elevated);" in art


def test_covers_light_their_panels_instead_of_a_blurred_copy():
    # A cover blown up and blurred behind its own card looked like a stretched photo next to
    # the rest, and arrived after the page: it was loaded, blurred and uploaded for that.
    for f, at in (
        ("_profile_now_row", 'class="pic profile-np-art" data-light'),
        ("game_detail_content", 'class="hero-image-wrap" data-light'),
        ("achievements_content", 'class="showcase-icon" data-light'),
        ("friends", 'class="pic friend-cover" data-light'),
        ("macros", 'class="pic timeline-event-img"{% if big %} data-light{% endif %}'),
    ):
        html = _read(f"templates/{f}.html")
        assert at in html, f
        assert "data-glass-backdrop" not in html and "data-bg-src" not in html, f
    # In one even colour a wide panel was a slab: it keeps the page's folds, recoloured.
    core = _read("static/js/glass-core.js")
    assert "WIDE_DARK + WIDE_FOLDS * page" in core
    light = _read("static/js/glass-light.js")
    assert "fn washToo(" in light
    # A round avatar must not have its glass cut away, nor glow like a grid cover.
    assert "min(panel.light.z, panel.light.w) < 60.0" in light and "/ 90.0, 0.35, 1.0)" in light


def test_glass_sides_carry_a_hairline_not_an_outline():
    # iOS 27's darkened edge, measured on an iPhone: under a pixel wide, a deeper shade of the
    # page, full at the sides and fading all the way round the corners. A first version ~2px
    # wide and near-black looked cell-shaded; a second smeared over two pixels.
    core = _read("static/js/glass-core.js")
    assert "let px = max(fwidth(localPos.x), 0.001);" in core and "clamp(1.1 - abs(s - further), 0.0, 1.0)" in core
    assert "clamp(distFromEdge * 2.0, 0.0, 1.0)" in core, "a straight edge's first row is all glass"
    # Edges that fall between two pixels count from the nearest, for the glint as well: split
    # over two, the same light looked half as bright from one card to the next.
    assert "let slip = (off - floor(off + 0.49)) * px;" in core and "round(off)" not in core
    assert "max(behind - vec3f(SIDE_TAKE), behind * SIDE_KEEP)" in core, "it must keep the page's colour"
    assert "sideways = 1.0 - acos(" in core
    css = _read("static/css/liquid.css")
    # Offset less spread is the width at the side; the pairs taper it round the corner.
    side = re.search(r"--lg-side:([^;]+);", css)[1]
    pairs = [(float(x), float(s)) for x, s in re.findall(r"(-?[\d.]+)px 0 0 (-[\d.]+)px", side)]
    assert len(pairs) == 4 and all(abs(abs(x) + s - 0.8) < 0.01 for x, s in pairs)
    assert css.count("var(--lg-side)") >= 7, "every kind of floating glass"
    # The palette's glass keeps it from the button to the open sheet, or it pops in on landing.
    # On the way it is one fading line, not four shadows as large as the panel (liquid.js plain).
    assert "glass.append(look.side);" in _read("static/js/src/pour.js")
    plain = _read("static/js/src/liquid.js").split("    function plain(presetName) {", 1)[1].split("\n    }\n", 1)[0]
    stops = [
        (float(at), float(a))
        for at, a in re.findall(r"\[([\d.]+), ([\d.]+)\]", re.search(r"SIDE = (\[\[.*?\]\]);", plain)[1])
    ]
    a, b = (float(re.search(rf"--lg-side-{k}: rgba\(0, 0, 0, calc\(([\d.]+)", css)[1]) for k in "ab")
    assert stops[0] == (0, round(1 - (1 - a) * (1 - b), 3)) and stops[-1] == (1, 0), (
        "as dark at the side as the shadows at rest"
    )
    for name in ("liquid", "filterbar"):
        for rule in re.findall(r"[^{}]*\.pour(?::not\([^)]*\))? \{([^}]*)\}", _read(f"static/css/{name}.css")):
            assert "--lg-side" not in rule, "both at once"


def test_glint_runs_along_the_top_and_bottom_only():
    # On an iPhone the light goes with how far the edge faces up or down, and the sides, where
    # the dark hairline is, get none. Ours lit the sides and hardly the bottom.
    core = _read("static/js/glass-core.js")
    value = lambda name: float(re.search(name + r":\s*\{ type: 'float', value: ([\d.]+)", core)[1])  # noqa: E731
    assert value("RIM_SIDES") <= 0.2 and value("EDGE_SIDES") < 1.0
    # Below the top's: a strong light at the bottom hid the folded lip there.
    assert 0.5 <= value("RIM_BOTTOM") < 1.0
    assert value("RIM_WRAP") == 2.7 and value("RIM_CREST") == 0.25
    assert "mix(pow(level, RIM_WRAP), pow(level, 12.0), RIM_CREST)" in core
    assert "0.75 * Math.pow(Math.abs(ny), 2.7) + 0.25 * Math.pow(Math.abs(ny), 12)" in _read("static/js/src/liquid.js")
    # Online friends had a green line over it, which made their bottom edge the brightest.
    assert ".friend-card-online::after" not in _read("static/css/overhaul.css")
    # The floating glass follows the same rule.
    spec = _read("static/js/src/liquid.js").split("function specAt(", 1)[1].split("\n    }", 1)[0]
    assert "const bounce = ny > 0 ? wrap * 0.405 * 0.9 : 0;" in spec


def test_canvas_has_exactly_the_pixels_it_covers():
    # Sized from the rounded CSS size times the scale, it was a pixel too big for one window
    # size in five at 125%: the browser squeezed the picture to fit and the hairlines blurred
    # (-64% to -42%). Seen in a real maximised window, never in the test one.
    gpu = _read("static/js/glass-webgpu.js")
    size = gpu.split("function resizeTargets() {", 1)[1].split("texDepth.destroy()", 1)[0]
    assert "box: 'device-pixel-content-box'" in gpu and "devicePixelContentBoxSize[0]" in gpu
    assert "clientWidth" not in size and "vpW = devW / dpr" in size, "the layout size keeps its fraction"
    # A page zoom changes the scale without changing the pixels, so no observer reports it.
    assert "dpr !== _sizedAt" in size


def test_corners_turn_gently_and_keep_their_sizes():
    # A circular corner starts turning all at once: the glint broke there. And where the bezel
    # was wider than the corner's radius, the bend folded into a crease along the diagonal.
    core, gpu = _read("static/js/glass-core.js"), _read("static/js/glass-webgpu.js")
    liquid = _read("static/js/src/liquid.js")
    assert "fn cornerField(" in gpu and "rboxSDF" not in core + gpu
    assert "bezelW * DEEP_RADIUS" in core and "function bendSample(" in liquid
    # Both glasses draw the same curve, reaching further where there is room: a pill has none.
    value = lambda name: float(re.search(name + r":\s*\{ type: 'float', value: ([\d.]+)", core)[1])  # noqa: E731
    n, reach = value("CORNER_N"), value("CORNER_REACH")
    assert f"const CORNER_N = {n}, CORNER_REACH = {reach};" in liquid
    assert "clamp(shortHalf / max(panel.extra.x, 0.001), 1.0, CORNER_REACH)" in gpu
    assert "Math.min(w, h) / 2 / Math.max(round, 1), 1, CORNER_REACH)" in liquid
    # The corner keeps the size its CSS radius gives it, so the app's sizes stay apart.
    depth = lambda r, e: r * (1 - 2 ** (-1 / e))  # noqa: E731
    for radius in (10, 14, 16, 28, 32):
        assert abs(depth(radius * reach, n) - depth(radius, 2)) < 0.1
    # Chrome draws pictures and borders with corner-shape without smoothing their edges.
    for css in (Path(__file__).resolve().parent.parent / "static/css").glob("*.css"):
        if css.name == "bundle.css":
            continue  # built from the others
        assert "corner-shape" not in css.read_text(encoding="utf-8"), css.name


def test_calmer_glass_is_a_quiet_setting():
    # Matching an iPhone's glass outright (everything lifted) was "honestly too much". This one
    # is off unless asked for, and only holds bright patches back: dark glass stays as it is.
    core, gpu = _read("static/js/glass-core.js"), _read("static/js/glass-webgpu.js")
    value = lambda name: float(re.search(name + r":\s*\{ type: 'float', value: ([\d.]+)", core)[1])  # noqa: E731
    assert value("CALM_FROM") >= 0.15 and value("CALM_HOLD") <= 0.6
    assert "if (uniforms.calm > 0.0) {" in core and "max(shine - CALM_FROM, 0.0)" in core
    assert "glassUniformData[4] = _calm;" in gpu
    # The saved choice counts before the first paint; without one, the system's contrast setting.
    head = _read("templates/_shell_head.html")
    assert "localStorage.getItem('calm-glass')" in head and "(prefers-contrast: more)" in head
    # An entry that acts must not also navigate.
    palette = _read("static/js/src/cmd-palette.js")
    assert "if (run) e.preventDefault();" in palette and "if (item.run) item.run();" in palette


def test_page_headers_do_not_zigzag_on_a_tab_switch():
    # Always visible, for the first paint, and given the slide-in as well: on every tab switch
    # the header stood in its place, jumped 40px aside and slid back.
    css = _read("static/css/animations.css")
    assert ".scroll-ready main:not(.swapped) hgroup.anim-drop {" in css
    assert "\n.scroll-ready hgroup.anim-drop {" not in css
    reinit = _read("static/js/src/nav.js").split("function _reinitMain(main, process) {", 1)[1].split("\n}", 1)[0]
    assert reinit.index("classList.add('swapped')") < reinit.index("Frame.add("), "before anything is shown"


def test_panes_split_no_colours_and_stay_solid_at_the_edge():
    # Even 5% of colour splitting left fringes round headers and sheets; an iPhone shows none.
    # Only the selection drop splits them (drop.js).
    src = _read("static/js/src/liquid.js")
    assert "'0 0 0 0 0  0 1 0 0 0" not in src, "no pane may pick single colours apart"
    # Without this a dark band showed along the edge the frost thins...
    assert "if (mode !== 'group') ct.appendChild(mk('feFuncA'" in src
    # ...but an empty backdrop (a control that is fading in) stays empty, or its pill is black.
    assert "tableValues: '0 0 1 1 1 1 1'" in src


def test_cards_frost_like_the_headers_and_evenly_to_the_edge():
    # The cards blurred the page nearly three times as much as the headers beside them, and the
    # bend squeezed that frost at the edge, which looked pixelated next to the soft middle.
    core = _read("static/js/glass-core.js")
    value = lambda name: float(re.search(name + r":\s*\{ type: 'float', value: ([\d.]+)", core)[1])  # noqa: E731
    gauss = core.split("var GAUSS = {", 1)[1].split("};", 1)[0]
    row = lambda name: [float(v) for v in re.search(name + r": \[([^\]]+)\]", gauss)[1].split(",")]  # noqa: E731
    spread = (2 * sum(w * o * o for w, o in zip(row("pairWeight"), row("pairOffset"), strict=True))) ** 0.5
    # In texels of a quarter-size image, with 1.25 screen pixels to a CSS pixel.
    frost = spread * int(re.search(r"var HALF_RES = (\d+);", core)[1]) / 1.25
    header = next(ln for ln in _read("static/js/src/liquid.js").splitlines() if ln.strip().startswith("header:"))
    assert abs(frost - float(re.search(r"\bblur: ([\d.]+)", header)[1])) < 0.2
    assert abs(frost - value("FROST_PX")) < 0.2, "the shader works out what the bend leaves of it"
    # From nothing: a threshold drew a line where the averaging set in.
    assert "let missing = EDGE_SOFT_PX * EDGE_SOFT_PX - left * left;" in core and "sqrt(missing)" in core


def test_floating_glass_is_the_same_material_as_the_cards():
    # Measured on even pages, headers had two thirds of the cards' glint, a third of their glow
    # and a bent tone curve that greyed colours out, and bent the page less for their size.
    src = _read("static/js/src/liquid.js")
    presets = {}
    for name in ("capsule", "bar", "header", "panel", "sheet"):
        line = next(ln for ln in src.splitlines() if ln.strip().startswith(name + ":"))
        presets[name] = {k: float(v) for k, v in re.findall(r"\b([a-zA-Z]+): ([\d.]+)", line)}
    # Menus and calendars are what a button becomes, so they have the GPU buttons' colour instead.
    assert presets["panel"].pop("saturate") == 1.23 and "curve: 'button'" in src
    assert len({p["saturate"] for p in presets.values() if "saturate" in p}) == 1
    assert len({(p["glow"], p["knee"]) for p in presets.values()}) == 1
    assert all(0.85 <= p["tone"] <= 0.92 for p in presets.values())
    assert all(p["blur"] >= 3 for name, p in presets.items() if name != "capsule"), "only small controls stay clearer"
    # A straight line for anything the page can be; only a screenshot's white meets the knee.
    assert "const KNEE_AT = 0.75" in src
    # Their hairline: 47% and 38% over each other take off as much as the cards' line does.
    assert "rgba(0, 0, 0, calc(0.32 * var(--formed, 1)))" in _read("static/css/liquid.css")
    # No tint, no drop shadow, no painted sheen: the cards have none.
    base = _read("static/css/liquid.css").split("\n.liquid-glass [data-liquid] {", 1)[1].split("}", 1)[0]
    assert "background-color: transparent;" in base and "box-shadow: var(--lg-side);" in base
    assert "195, 255, 235" not in _read("static/css/library.css")
    # The light lies on whole screen pixels, one texel each: a fraction off, the same line was
    # weaker on one control than on the next.
    assert "painted() {" in src and "const px = (v) => Math.round(v * dpr) / dpr;" in src
    assert "const MAP_D = _dpr <= 1.5 ? _dpr : 1.5;" in src


def test_nav_selection_follows_a_late_font():
    # Placed with the fallback font, it kept that position when the real one widened the tabs.
    nav = _read("static/js/src/nav.js")
    replace = nav.split("const replace = () => {", 1)[1].split("};", 1)[0]
    assert replace.index("_invalidatePillCache();") < replace.index("_positionPill(active, false)")
    assert "new ResizeObserver(replace).observe(pill);" in nav and "document.fonts.ready.then(replace)" in nav


def test_light_fades_come_to_an_end():
    # Purely exponential, they kept the page drawing for 4s after the pointer left a cover.
    light = _read("static/js/glass-light.js")
    assert "least * dt" in light and "Math.exp(-dt / DOWN_S)" not in light


def test_the_cover_pointed_at_flows_into_the_background():
    light = _read("static/js/glass-light.js")
    flow = _read("static/js/glass-flow.js")
    gpu = _read("static/js/glass-webgpu.js")
    core = _read("static/js/glass-core.js")
    assert "var want = hot === l ? 1 : 0" in light
    assert "':focus-visible'" in light, "the keyboard lights a cover like the pointer does"
    # Its colours go in where the page's own do, moved by the same currents. A tint laid over
    # the finished background was rejected: it looked like an overlay.
    shader = flow.split("var FS_WGSL", 1)[1].split("`;", 1)[0]
    assert "+ 0.34 * r + 0.10 * q - ink.box.xy" in shader and "smoothstep(-0.45, 0.45, h)" in shader
    assert "array<Ink, ${INKS}>" in shader and "size: 16 + flow.INKS * 32," in gpu
    # It fades by itself when the card goes away with its page, instead of vanishing.
    assert "if (!ink.placed)" in light
    assert gpu.count("lights.settle(_frameDt)") == 2, "while a page is being swapped as well"
    glow_max = re.search(r"var GLOW_MAX = ([\d.]+);", light)[1]
    assert float(glow_max) == float(re.search(r"LIGHT_GLOW_MAX: .*?value: ([\d.]+)", core)[1])


def test_a_cards_glass_is_evenly_lit_by_its_own_cover():
    # Lit only by what spilled off the cover, a panel was bright under the picture and faded
    # downwards: "like the light is hiding underneath the picture".
    core = _read("static/js/glass-core.js")
    assert "let plain = mix(blurred, wash.rgb * (0.86 + 0.4 * page), wash.a);" in core
    assert "blurred = mix(plain, " in core and "washB.a);" in core, "a growing panel jumped from narrow to wide light"
    gpu = _read("static/js/glass-webgpu.js")
    assert "out.wash = washOf(panel.opac.y);" in gpu, "one lookup per panel, not per pixel"


def test_a_lit_cards_edge_mirrors_the_light():
    # The mirror along the edge read the bare background: a lit card was rimmed in the page's
    # purple instead of its own colour and its neighbours' light.
    core = _read("static/js/glass-core.js")
    mirror = core.split("name: 'edgeMirror'", 1)[1].split("name: 'rimLight'", 1)[0]
    assert "if (lit > 0.0) {" in mirror
    assert "away = lightPage(away," in mirror and "lightPage(across," in mirror
    assert "wash.rgb, wash.a * EDGE_OWN" in mirror


def test_panel_data_matches_the_shader():
    # A float added on one side only shifts every panel after the first.
    gpu = _read("static/js/glass-webgpu.js")
    struct = gpu.split("struct PanelData {", 1)[1].split("};", 1)[0]
    floats = 4 * struct.count(": vec4f") + 2 * struct.count(": vec2f")
    assert f"var PANEL_STRIDE = {floats};" in gpu
    assert gpu.count("dOff + 12 + lk] = nv") == 1, "packed in one place"


def test_a_control_grows_in_at_its_own_opacity():
    # Captures' Download button is disabled until something is picked: it came in at full
    # strength and dimmed only when the animation ended.
    show = _read("static/js/src/morph.js").split("function show(el, on, opts = {}) {", 1)[1].split("\n    }\n", 1)[0]
    assert "const full = parseFloat(cs.opacity) || 1;" in show
    assert "opacity: (full * " in show
    template = _read("templates/captures_content.html")
    button = template.split('id="download-selected-top"', 1)[1].split(">", 1)[0]
    assert "disabled" in button


def test_no_soft_dark_halo_behind_labels_on_glass():
    # Blurred wider than the letters, the halos ran together into a dark band through the
    # glass that read as an inner shadow. The cards' labels have none.
    for rel in ("static/css/liquid.css", "static/css/filterbar.css"):
        for shadow in re.findall(r"text-shadow: ([^;]+);", _read(rel)):
            for blur in re.findall(r"0 (?:0|1px) (\d+)px rgba\(0, 0, 0", shadow):
                assert int(blur) <= 2, f"{rel}: {shadow}"


def test_glass_rows_are_not_striped():
    # Each row is its own pane. A fill on every second one, left from the plain table, made
    # those rows lighter, and the hover rule cleared it, so only they changed colour.
    for rel in ("static/css/library.css", "static/css/profile.css"):
        css = _read(rel)
        assert "nth-child(even)" not in css, rel
        assert not re.search(r"-row:hover td", css), rel


def test_a_sliding_row_does_not_blink_when_new_rows_load():
    # Where a row is drawn has its slide in it: it has to go by where it belongs. Offsets, not rects.
    rows = _read("static/js/src/animations.js").split("function initEdgeScale() {", 1)[1].split("\n}\n", 1)[0]
    assert "row.offsetTop" in rows and "getBoundingClientRect()" not in rows


def test_corners_inside_cards_run_parallel_to_the_card():
    # Inner radius = the card's radius less its border and the gap, worked out from the same
    # variables, so the two cannot drift apart (tokens.css, "Concentric corners").
    library = _read("static/css/library.css")
    rule = lambda css, sel: css.split("\n" + sel + " {", 1)[1].split("}", 1)[0]  # noqa: E731
    card = rule(library, ".lib-grid-card")
    assert "border-radius: var(--corner);" in card and "border: 1px" not in card
    art = rule(library, ".lib-grid-art")
    assert "margin: var(--inset) var(--inset) 0;" in art
    assert "border-radius: calc(var(--corner) - var(--inset));" in art
    inner = "--g2: calc(var(--radius-md) - 1px - var(--inset));"
    assert inner in rule(library, ".grid-rows .game-thumb")


def test_what_lies_in_a_corner_shares_its_middle():
    # Inner radius = outer radius less the gap (tokens.css). Ten places had a radius or a gap of their own.
    css = {f: _read(f"static/css/{f}.css") for f in ("base", "tokens", "timeline", "filterbar", "captures", "library")}
    assert "--radius-in: calc(var(--radius-lg) - 1px - 1.25rem);" in css["tokens"]
    article = css["base"].split("\narticle {", 1)[1].split("}", 1)[0]
    assert "border-radius: var(--radius-lg);" in article and "padding: 1.25rem;" in article
    for f, n in (("profilecharts", 1), ("corners", 1), ("game-detail", 1)):
        assert _read(f"static/css/{f}.css").count("var(--radius-in)") == n, f
    assert "--g2: calc(var(--radius-md) - 1px - var(--inset));" in css["timeline"]
    # Round ones: the gap is the outer radius less their own. A menu's row is 34px high, a calendar's day 32.
    menu = css["filterbar"].split("\n.fmenu {", 1)[1].split("}", 1)[0]
    assert "padding: 10px;" in menu and "border-radius: 28px;" in menu
    assert "padding: 0.72rem;" in css["library"].split("\n.calendar-dropdown {", 1)[1].split("}", 1)[0]
    assert css["captures"].count("calc(var(--radius-md) - 12px)") == 2


def test_glint_is_steady_on_panels_and_stronger_on_controls():
    # On an iPhone a folder's glint adds about the same light at any brightness, and the search
    # bar's is stronger. Ours flared over medium tones, so a card's edge pulsed with the page.
    core = _read("static/js/glass-core.js")
    assert "let steady = mix(even, 1.0, smoothstep(1.17, 1.20, saturation));" in core
    assert "col += steady * (rimAmt" in core
    # That tells them apart by the tiers' own saturation: panels below 1.17, controls from 1.20.
    sat = {n: float(v) for n, v in re.findall(r"(\w+):\s*\{sat:([\d.]+)", core)}
    assert max(sat[n] for n in ("surface", "nested", "chrome")) < 1.17 and sat["button"] >= 1.20
    # The floating panels follow the cards; the nav bar and its buttons keep the stronger light.
    src = _read("static/js/src/liquid.js")
    even = set(re.findall(r"(?m)^        (\w+): +\{ even: 1,", src))
    assert even == {"header", "sheet"} and "o.even ? CATCH_EVEN : CATCH" in src


def test_small_labels_are_one_thing():
    # Six versions of a tinted square box had grown over the pages, the hardest text to read.
    labels = _read("static/css/labels.css")
    kinds = (".tag", ".rarity")
    for sel in (*kinds, ".showcase-label", ".lib-grid-gp"):
        assert re.search(re.escape(sel) + r"[,\s]", labels), sel
        for f in ("achievements", "library", "timeline", "friends", "overhaul"):
            for body in re.findall(r"(?m)^" + re.escape(sel) + r" \{([^}]*)\}", _read(f"static/css/{f}.css")):
                assert "background" not in body and "border-radius" not in body, f"{sel} painted again in {f}.css"
    # An unlocked achievement is clear glass: a green tint over it turned muddy.
    assert "ach-grid-unlocked {" not in _read("static/css/achievements.css")


def test_one_font_and_plain_capitals():
    css = {p.name: p.read_text(encoding="utf-8") for p in Path("static/css").glob("*.css") if p.name != "bundle.css"}
    for name, text in css.items():
        assert "--font-display" not in text and "--font-mono" not in text, name
        assert "text-transform: uppercase" not in text, name
    assert [p.name for p in Path("static/fonts").glob("*.woff2")] == ["inter.woff2"]


def test_hover_never_puts_the_glass_out():
    # An event's card went dark with the mouse on its dot or its opened list: the rule was on
    # the event, and only the card's own hover was cleared.
    assert ".timeline-event:hover .timeline-event-card" not in _read("static/css/timeline.css")
    assert "--surface-card-hover: rgba(255, 255, 255," in _read("static/css/tokens.css")


def test_old_glass_does_not_overcolour():
    # Phone-size windows: 2.8 turned the CSV and JSON buttons red over a red patch.
    amounts = re.findall(r"--glass-sat-\w+: +([\d.]+);", _read("static/css/tokens.css"))
    assert len(amounts) == 6 and max(map(float, amounts)) <= 1.3


def test_a_pressed_button_does_not_jump_when_it_comes_to_rest():
    # Chrome starts a backdrop filter at the whole pixel outside the element's edge, so on scaled
    # glass the bend sat up to a pixel off. It is put right in every frame, in the loop that scales
    # the button: from a compositor animation it came a frame late, a flicker of its own.
    liquid, press = _read("static/js/src/liquid.js"), _read("static/js/src/press.js")
    assert "return (at - Math.floor(at)) / d / scale;" in liquid, "no tolerance: Chrome has none"
    assert "if (rec.lensH && !rec.red) { run(rec); return; }" in press
    # At rest its box, icon and text start on whole screen pixels.
    assert "onGrid(el, dpr);" in liquid
    assert "LiquidGlass.edgeOffset(" in _read("static/js/src/drop.js"), "the held pill is scaled too"


def test_the_topbars_glass_comes_to_rest():
    """Putting a button on whole pixels was seen as a change of that button, and Chrome's 1/64 px steps kept it
    from ever landing: the topbar was laid out every frame, also on a page nobody touched."""
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    liquid = _read("static/js/src/liquid.js")
    group = "function group(" + liquid.split("    function group(", 1)[1].split("\n    }\n", 1)[0] + "\n}"
    page = """
    let frames = [], observers = [], builds = 0;
    const Motion = { frame: (f) => frames.push(f) };
    globalThis.window = { devicePixelRatio: 1, addEventListener() {} };
    globalThis.ResizeObserver = class { observe() {} };
    globalThis.MutationObserver = class {
        constructor(f) { this.f = f; this.seen = []; observers.push(this); }
        observe() {}
        takeRecords() { return this.seen.splice(0); }
    };
    globalThis.getComputedStyle = () => ({ opacity: '1', transform: 'none' });
    const element = (at) => {
        const style = new Proxy({}, { set(o, k, v) { o[k] = v; if (at) observers.forEach((m) => m.seen.push(k)); return true; } });
        const left = () => at + Math.trunc((parseFloat(style.left) || 0) * 64) / 64;     // as Chrome lays it out
        return { style, isConnected: true, classList: { contains: () => false }, addEventListener() {}, setAttribute() {}, insertBefore() {},
            getBoundingClientRect: () => ({ left: left(), right: left() + 80, top: 10, bottom: 50, width: 80, height: 40 }) };
    };
    globalThis.document = { createElement: () => element(0) };
    const supported = true, presetFor = () => ({}), _groupOf = new WeakMap(), _handles = new Map(); let _seq = 0;
    const buildFilter = () => ({ f: [], bends: { all: element(0) }, ref: 'url(#x)' });
    const bar = element(0), button = element(100 + 23 / 64);
    _handles.set(button, { live: true, cssRadius: 20, tiles: { x: '', y: '', scale: 1 }, wear() {} });
    """
    run = """
    const g = group(bar, [button], 'capsule'), build = g.build;
    g.build = () => { builds++; build(); };
    const turn = () => { for (const f of frames.splice(0)) f(); for (const m of observers) if (m.takeRecords().length) m.f(); };
    for (let i = 0; i < 50; i++) turn();
    const atRest = builds;
    button.style.scale = '1.05';        // a press: that one is seen
    for (let i = 0; i < 50; i++) turn();
    console.log(JSON.stringify([atRest, builds, Math.abs(button.getBoundingClientRect().left - 100)]));
    """
    done = subprocess.run(
        [node, "-"], input=page + group + run, capture_output=True, encoding="utf-8", check=True, timeout=20
    )
    at_rest, after_press, beside = json.loads(done.stdout)
    assert at_rest == 1, "the group builds again because of what it wrote itself"
    assert after_press == 2, "a change from outside no longer reaches the group"
    assert beside <= 1 / 64


def test_a_new_size_draws_the_background_even_at_rest():
    # It rests in fullscreen and under Ctrl+K. Resized then, its textures were empty: after leaving
    # fullscreen the page stayed black for 0.8s and popped in once the picture lay still.
    gpu = _read("static/js/glass-webgpu.js")
    assert "_lastFlowAt = -1e9;" in gpu.split("function resizeTargets() {", 1)[1].split("texAurora.destroy()", 1)[0]
    assert "var doAurora = _lastFlowAt < 0 || (auroraLive &&" in gpu


def test_the_edge_of_an_open_sheet_is_not_a_shade_lighter_than_its_middle():
    # Only the edge goes through the step that adds the light. "No light" is 128 of 255 in its map, and the page's
    # colour comes out as 2 * 128/255 - 1 more: one shade, and a frame with straight sides in every menu and sheet.
    liquid = _read("static/js/src/liquid.js")
    assert "const zero = (o) => (o.edges ? 256 / 255 : 1);" in liquid
    assert "k3: 2, k4: (-zero(o)).toFixed(4)" in liquid and "(-k * zero(o)).toFixed(4)" in liquid
    for k in (1, 0.5, 0.1):
        assert abs(2 * k * 128 / 255 - round(k * 256 / 255, 4)) * 255 < 0.1
