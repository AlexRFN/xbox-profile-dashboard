"""Glass that forms and dissolves (static/js/src/materialize.js): the real motion, run in Node."""

import json
import re
import shutil
import subprocess
from itertools import pairwise
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


def _read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8")


# Just enough of a page: one piece of glass that notes what is done to it.
PAGE = """
let clock = 0, queue = [];
globalThis.requestAnimationFrame = (f) => queue.push(f);
globalThis.cancelAnimationFrame = () => { queue = []; };
const lens = { live: true, k: 1, _still: null, form(k) { this.k = k; }, follow(on) { this._still = on ? [1, 1] : null; } };
const cls = new Set(), style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
const el = { style, offsetWidth: WIDTH, isConnected: true, getAttribute: () => 'bar',
    classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c), toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) } };
const LiquidGlass = { supported: true, get: () => lens }, LiquidMotion = { reduced: () => REDUCED, frame: (el, f) => requestAnimationFrame(f), unframe: (id) => cancelAnimationFrame(id) };
globalThis.window = { LiquidGlass, LiquidMotion };
"""


def _play(*acts: tuple[str, int], width=44, reduced=False) -> list[dict]:
    """Show or hide (or nudge by px), then so many frames at 60Hz; again for the next act."""
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    page = PAGE.replace("WIDTH", str(width)).replace("REDUCED", str(reduced).lower())
    code = f"""{page}{_read("static/js/src/motion.js")}{_read("static/js/src/materialize.js")}
    const out = [];
    let gone = 0;
    for (const [act, frames] of {json.dumps(acts)}) {{
        if (act === 'nudge') Materialize.nudge(el, 62); else Materialize[act](el, 'show', () => gone++);
        for (let f = 0; f < frames; f++) {{
            clock += 1000 / 60;
            const q = queue; queue = []; q.forEach((fn) => fn(clock));
            const forming = cls.has('forming'), shown = cls.has('show');
            out.push({{ act, ms: (f + 1) * 1000 / 60, forming, gone, awake: queue.length, left: Object.keys(style).filter((k) => typeof style[k] === 'string').length,
                glass: forming ? lens.k : +shown, ink: forming ? +style['--ink'] : +shown,
                scale: +(/scale\\(([\\d.]+)/.exec(style.transform)?.[1] ?? 1), y: +(/translateY\\((-?[\\d.]+)/.exec(style.transform)?.[1] ?? 0) }});
        }}
    }}
    console.log(JSON.stringify(out));"""
    out = subprocess.run([node, "-"], input=code, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


def test_the_glass_comes_first_and_goes_last():
    frames = _play(("show", 40), ("hide", 40))
    way_in, way_out = frames[:40], frames[40:]
    assert next(f["glass"] for f in way_in if f["ink"] > 0) > 0.3, "empty glass before anything is on it"
    assert next(f["glass"] for f in way_out if f["ink"] < 0.15) > 0.3, "and again once it has all but left"
    assert next(f["glass"] for f in way_out if f["ink"] < 0.7) > 0.9, "which it does first"
    assert all(b["glass"] >= a["glass"] and b["ink"] >= a["ink"] for a, b in pairwise(way_in)), "no bounce"
    assert all(b["glass"] <= a["glass"] and b["ink"] <= a["ink"] for a, b in pairwise(way_out))
    # The glass takes about a quarter of a second, and then nothing is left running or written on the element.
    for part, end in ((way_in, 1), (way_out, 0)):
        assert 180 < next(f["ms"] for f in part if f["glass"] == end) < 350
        assert next(f["ms"] for f in part if f["ink"] == end) <= 500, "its words sharpen a little longer"
        assert not (part[-1]["forming"] or part[-1]["awake"] or part[-1]["left"])
    assert way_in[-1]["gone"] == 0 and way_out[-1]["gone"] == 1


@pytest.mark.parametrize(("width", "larger"), [(44, 1.2), (258, 1.069), (392, 1.045)])
def test_it_settles_inward_and_wide_glass_does_not_balloon(width, larger):
    frames = _play(("show", 40), ("hide", 40), width=width)
    assert max(f["scale"] for f in frames) == pytest.approx(larger, abs=0.012)
    assert min(f["scale"] for f in frames) == 1


def test_a_change_of_mind_never_jumps():
    frames = _play(("show", 7), ("hide", 5), ("show", 6), ("hide", 40))
    for key in ("glass", "ink"):
        assert max(abs(b[key] - a[key]) for a, b in pairwise(frames)) < 0.22
    assert frames[-1]["gone"] == 1


def test_messages_glide_into_the_gap():
    ys = [f["y"] for f in _play(("show", 40), ("nudge", 60))[40:]]
    assert ys[0] > 50 and ys[-1] == 0 and min(ys) > -4
    assert "Materialize.nudge(t, was[i] - t.offsetTop)" in _read("static/js/src/toast.js")


def test_reduced_motion_is_a_plain_fade():
    frames = _play(("show", 20), ("hide", 20), reduced=True)
    assert all(f["scale"] == 1 and f["glass"] == pytest.approx(f["ink"], abs=0.001) for f in frames)
    assert frames[19]["glass"] == 1 and frames[-1]["gone"] == 1


def test_everything_the_glass_does_goes_with_it():
    # Faded as a picture, glass is a double image; and what is left out pops at the end.
    src = _read("static/js/src/liquid.js")
    form = src.split("            form(k) {", 1)[1].split("\n            },", 1)[0]
    for part in ("n.frost", "_lgPaint(k)", "'k3'", "'k4'", "applyStrength"):
        assert part in form
    colours = src.split("function colours(o, k, wide) {", 1)[1].split("\n    }", 1)[0]
    assert "(o.saturate - 1) * k" in colours and "i * (1 - k) + v * k" in colours  # saturation and tone, on any screen
    assert "this.baseScale * this.strength * this.formed" in src
    css = _read("static/css/liquid.css")
    for shade in ("0.32", "0.3", "0.24", "0.28", "0.03"):
        assert f"calc({shade} * var(--formed, 1))" in css
    # Its filter stays on until it has dissolved, and no fade of its own starts after that: both flashed.
    assert "if (hd.formed < 1) hd._ht = setTimeout(off, 100);" in src
    assert re.search(r"\.back-to-top\.back-to-top\[data-liquid\] \{ transition: background-color", css)


def test_the_blur_round_a_sheet_comes_and_goes_with_its_glass():
    # The shortcuts sheet lies in a hole of the blurred page: seen without its glass, for one frame
    # it was a sharp window.
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    code = f"""{PAGE.replace("WIDTH", "420").replace("REDUCED", "false")}{_read("static/js/src/motion.js")}{_read("static/js/src/materialize.js")}
    const heard = [];
    const run = (n) => {{ for (let f = 0; f < n; f++) {{ clock += 1000 / 60; const q = queue; queue = []; q.forEach((fn) => fn(clock)); }} }};
    for (const act of ['show', 'hide']) {{
        const said = [];
        heard.push(said);
        Materialize[act](el, 'is-open');
        Materialize.along(el, (glass, scale) => said.push([glass, scale, lens.k]));
        run(60);
    }}
    console.log(JSON.stringify(heard));"""
    out = subprocess.run([node, "-"], input=code, capture_output=True, encoding="utf-8", check=True, timeout=20)
    came, went = json.loads(out.stdout)
    assert came[0][0] == 0 and came[0][1] > 1 and came[-1][:2] == [1, 1], (
        "from nothing, a little too large, to its size"
    )
    assert went[0][0] == 1 and went[-1][0] == 0
    assert all(b[0] >= a[0] for a, b in pairwise(came)) and all(b[0] <= a[0] for a, b in pairwise(went))
    sheet = _read("static/js/src/cmd-palette.js").split("function _shortcutsForm(", 1)[1].split("\n}", 1)[0]
    assert "scrim.style.opacity = glass" in sheet and "_cmdHoleAt(scrim, panel, scale)" in sheet
    assert "else shade.remove();" in sheet
    css = _read("static/css/liquid.css")
    own = css.split(".liquid-glass .shortcuts-panel[data-liquid] {\n    background-color")[1].split("}")[0]
    soft = css.split(".shortcuts-shade {")[1].split("box-shadow: ")[1].split(";")[0]
    assert soft.replace("0.24)", "calc(0.24 * var(--formed, 1)))") in own, "the shadow it has at rest"
