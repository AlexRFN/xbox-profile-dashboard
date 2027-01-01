"""The selection drop (static/js/src/drop.js): its motion and bends run for real, in Node."""

import json
import shutil
import subprocess
from itertools import pairwise
from pathlib import Path

import pytest

import helpers

ROOT = Path(__file__).resolve().parent.parent
DROP = "\n".join((ROOT / f"static/js/src/{n}.js").read_text(encoding="utf-8") for n in ("motion", "drop"))


def _run(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    head = "globalThis.onPageGone = () => {}; globalThis.Dive = { holds: () => false }; globalThis.window = { addEventListener() {} }; const LiquidMotion = { reduced: () => false };"
    inside = DROP.replace(
        "    return { bind };",
        "    return { step, settled, pageBend, labelBend, FIELDS, spotAt, JITTER, TAP, MIN_LIFT };",
    )
    assert inside != DROP
    # Through stdin: the file is longer than a Windows command line may be.
    out = subprocess.run(
        [node, "-"], input=f"{head}\n{inside}\n{code}", capture_output=True, encoding="utf-8", check=True, timeout=20
    )
    return json.loads(out.stdout)


def _tap(distance: int) -> list[dict]:
    """A tap on a segment `distance` px away, frame by frame at 60Hz."""
    return _run(f"""
        const st = {{ c: 0, w: 80, vc: 0, vw: 0, tc: {distance}, tw: 80, travel: Drop.TAP, lift: 0, vlift: 0, up: true,
            flex: 0, vflex: 0, speed: 0, acc: 0 }};
        const out = [];
        for (let f = 1; f <= 120; f++) {{
            if (f / 60 * 1000 >= Drop.MIN_LIFT) st.up = false;
            for (let i = 0; i < 5; i++) Drop.step(st, 1 / 300);
            out.push({{ ms: f / 60 * 1000, c: st.c, lift: st.lift, flex: st.flex, still: Drop.settled(st) }});
        }}
        console.log(JSON.stringify(out));
    """)


@pytest.mark.parametrize("distance", [90, 270, -270])
def test_a_tap_goes_long_then_tall_and_comes_to_rest(distance):
    frames = _tap(distance)
    # Long while it speeds up, short and tall while it brakes: in that order, both ways.
    peak = max(frames, key=lambda f: f["flex"])
    dip = min(frames, key=lambda f: f["flex"])
    assert peak["flex"] > 0.4 and dip["flex"] < -0.4 and peak["ms"] < dip["ms"]
    # It hardly overshoots: the jelly is in the shape, not in the path.
    assert max(f["c"] / distance for f in frames) < 1.03
    # It is already coming down before it has stopped changing shape, and does end.
    assert next(f["ms"] for f in frames if f["ms"] > 200 and f["lift"] < 0.5) < 450
    assert frames[-1]["still"] and abs(frames[-1]["c"] - distance) < 0.05


def test_the_page_bend_stays_inside_the_drop_and_leaves_the_middle_alone():
    # Outside its box a backdrop filter has nothing to show: reading there drew a black edge.
    d = _run("""
        const h = 32, at = [...Array(161).keys()].map((i) => i / 10);
        console.log(JSON.stringify(at.map((d) => [d, Drop.pageBend(d, h), Drop.labelBend(d, h)])));
    """)
    assert all(depth - page >= 0 for depth, page, _ in d if depth >= 0.6)
    assert d[-1][1] == d[-1][2] == 0, "the middle must stay sharp"
    # Opposite ways: the surroundings are pulled in, so the bar's outline and glint curve
    # inside the drop, and the letters fold.
    assert max(p for _, p, _ in d) > 1.5 and min(lab for *_, lab in d) < -6


def test_the_bars_outline_curves_once_inside_the_drop():
    # Where the bar's straight edge, 2.6px (unscaled) inside the drop's, is seen along a round end.
    # It came in flat, dipped, and went up to the rim in a straight stroke: an S.
    seen = _run("""
        const h = 31.2, R = h / 2, out = [];
        for (let u = R * 1.2; u > 0; u -= R / 24) {
            if (u < R && R - Math.sqrt(R * R - (R - u) ** 2) >= 2.6) break;     // here it meets the rim
            for (let y = 0.02; y < R; y += 0.02) {
                if (u < R && Math.hypot(R - u, R - y) > R) continue;
                if (y + Drop.FIELDS.page(Drop.spotAt(u, y, h, R), h, -1)[1] >= 2.6) { out.push(y); break; }
            }
        }
        console.log(JSON.stringify(out));
    """)
    assert len(seen) > 15 and seen[0] > 4, "pulled well inside"
    steps = [b - a for a, b in pairwise(seen)]
    assert max(steps) < 0.03, "never back down"
    assert min(steps) > -0.6, "no straight stroke up to the rim"


def test_the_reads_spread_over_exactly_one_pixel():
    # Chrome takes the nearest pixel. Eight reads spread evenly over one, both ways, average to a
    # smooth picture; spread along the bend they left the bar's glint dotted. Half a pixel off or
    # more, a read lands on the neighbour and blurs the middle, where nothing bends.
    jitter = _run("console.log(JSON.stringify(Drop.JITTER))")
    for axis in (0, 1):
        assert sorted(j[axis] for j in jitter) == [(i - 3.5) / 8 for i in range(8)]


def test_the_drop_is_one_engine_and_cleans_up():
    files = helpers._JS_SRC_FILES
    assert files.index("js/src/liquid.js") < files.index("js/src/drop.js") < files.index("js/src/segmented.js")
    # No blur in its glass: that is what made the page behind the old one look soft. Only the
    # letters that fold at the rim are read from a soft copy.
    assert DROP.count("feGaussianBlur") == 2 and "page.soften" not in DROP and "split.soften" not in DROP
    # Glass only while lifted; at rest it is a flat pill that costs nothing.
    assert "const on = lift > 0.003 && lens.ready;" in DROP
    # Re-rendered controls (the heatmap's) left three filters behind each time.
    assert "if (!st.g.isConnected && !Dive.holds(st.g)) destroy(st);" in DROP and DROP.count("sweep") == 3


def test_the_bar_never_moves_under_the_drop():
    # Growing the topbar moved its glass between the nav's shared pass and one of its own, twice
    # after every click. The two lie a fraction of a pixel apart: the whole topbar shook.
    assert "st.g.style" not in DROP and "g.style.scale" not in DROP
    assert "glass.style.scale" not in (ROOT / "static/js/src/nav.js").read_text(encoding="utf-8")


def test_the_drop_shows_the_bar_it_lies_on():
    # The bar's glass was cut away under the drop, to show a sharper page. The cut was the size of
    # the resting pill, and read as exactly that: a crystal-clear hole with frosted glass round it.
    for name in ("js/src/nav.js", "js/src/liquid.js", "js/src/drop.js", "css/liquid.css"):
        assert "--hole-" not in (ROOT / "static" / name).read_text(encoding="utf-8")


def test_the_lifted_drop_rises_above_the_topbar():
    # Measured without the bar's border it came out 1.08 times as high as the bar, 1.5px past it:
    # no room for the bent edge and its rainbow, which is where the glass shows.
    assert "(over * st.bar - st.h) / 2" in DROP and "const LIFT_NAV = 1.2," in DROP


def test_letters_and_page_part_into_colours_near_the_rim():
    # As on a recording of iOS 27.2's tab bar: what lies just outside the bar is a band of rainbows in the rim.
    page = DROP.split("st.thumb.style.backdropFilter = on ?", 1)[1].split(";", 1)[0]
    letters = DROP.split("st.labels.style.filter = on ?", 1)[1].split(";", 1)[0]
    assert page.index("page.f.id") < page.index("hue.f.id") and letters.index("label.f.id") < letters.index(
        "split.f.id"
    )
    # Seven equal parts of the picture, or the letters would turn fat or see-through.
    assert "(1 / 7).toFixed(5)} 0`" in DROP and "[-1, -2 / 3, -1 / 3, 0, 1 / 3, 2 / 3, 1]" in DROP


def test_the_bars_border_keeps_its_colour():
    # It runs through the drop and curves up to the rim: read from left and right of it, it was blue and orange dashes,
    # most of all on the small switches. And past the drop there is nothing to read.
    touched, past, most, inside, took = _run("""
        const t0 = process.hrtime.bigint(); let touched = 0, past = 0, most = 0, inside = 0;
        for (const [h, over] of [[32.95, 1.2], [26, 1.3]]) {
            const r = h / 2, e = h * (1 - 1 / over) / 2, seen = (u, y) => y + Drop.FIELDS.page(Drop.spotAt(u, y, h, r), h, -1)[1];
            const out = (u, y) => u < r && Math.hypot(r - u, r - y) > r;
            for (let u = 0.2; u < r + 4; u += 0.4) for (let y = 0.2; y < r; y += 0.4) {
                if (out(u, y)) continue;
                const [x, d] = Drop.FIELDS.hue(Drop.spotAt(u, y, h, r), h, -1, { u, y, r, e }), m = Math.abs(x);
                most = Math.max(most, m);
                if (seen(u, y) >= e) inside = Math.max(inside, m, Math.abs(d));
                if (m > 0.05) for (const k of [-1.4, -0.7, 0.7, 1.4]) {
                    if (out(u + k * m, y + 0.15)) past++;
                    else if (seen(u + k * m, y) > e) touched++;
                }
            }
        }
        console.log(JSON.stringify([touched, past, most, inside, Number(process.hrtime.bigint() - t0) / 1e6]));
    """)
    assert touched == past == inside == 0 and most > 1.5
    assert took < 1500


def test_the_pill_is_as_wide_as_its_segment():
    # Measured while its card was still growing into place, it stayed 3-4px too narrow; asked to
    # stay where it was in numbers, it kept the width of the fallback font.
    measure = DROP.split("function measure(st) {", 1)[1].split("\n    }\n", 1)[0]
    assert "/ zoom" in measure and measure.count("getBoundingClientRect()") == 2, "only through rectOf"
    forget = DROP.split("function forget(st) {", 1)[1].split("\n    }", 1)[0]
    assert "a.offsetLeft, a.offsetWidth" in forget and "st.aim = seg.b" in DROP


def test_on_its_way_to_another_tab_a_late_frame_is_no_leap():
    # The lens of the topbar travels while the new page is built: frames are late just then.
    src = (ROOT / "static/js/src/drop.js").read_text(encoding="utf-8")
    assert "Motion.beat(st, t, !st.pressed)" in src, "under a finger it has to keep up"
    steps = _run("""
        const way = (even) => {
            const st = { c: 0, w: 80, vc: 0, vw: 0, tc: 270, tw: 80, travel: Drop.TAP, lift: 1, vlift: 0, up: true, flex: 0, vflex: 0, speed: 0, acc: 0 };
            let t = 1000, was = 0, most = 0;
            for (let f = 0; f < 120; f++) {
                const dt = Motion.beat(st, t += f === 7 ? 80 : 1000 / 60, even), n = Math.ceil(dt / 0.004);
                for (let i = 0; i < n; i++) Drop.step(st, dt / n);
                most = Math.max(most, Math.abs(st.c - was));
                was = st.c;
            }
            return [most, Math.abs(st.c - 270)];
        };
        console.log(JSON.stringify([way(false), way(true)]));
    """)
    (leap, _), (calm, left) = steps
    assert calm < 0.6 * leap and left < 0.5, (leap, calm)
