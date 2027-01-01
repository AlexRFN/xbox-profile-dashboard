"""A button that becomes its menu (static/js/src/pour.js): the real motion, run in Node."""

import json
import re
import shutil
import subprocess
from itertools import pairwise
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
POUR = "\n".join((ROOT / f"static/js/src/{n}.js").read_text(encoding="utf-8") for n in ("motion", "pour"))
CSS = (ROOT / "static/css/filterbar.css").read_text(encoding="utf-8")
BTN = {"left": 100, "top": 50, "width": 80, "height": 33}
MENU = {"left": 100, "top": 50, "width": 200, "height": 230}

# Just enough of a page: a button, and a menu that lies in its place.
PAGE = """
let clock = 0, queue = [];
globalThis.requestAnimationFrame = (f) => queue.push(f);
globalThis.cancelAnimationFrame = () => { queue = []; };
const made = new Set();
const el = (box) => {
    const cls = new Set(), style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
    return { style, classList: { add: (...c) => c.forEach((x) => cls.add(x)), remove: (...c) => c.forEach((x) => cls.delete(x)), contains: (c) => cls.has(c) },
        setAttribute() {}, getAttribute: () => null, addEventListener() {}, removeEventListener() {}, before(...e) { e.forEach((x) => made.add(x)); }, remove() { made.delete(this); },
        offsetLeft: box?.left, offsetTop: box?.top, offsetWidth: box?.width, offsetHeight: box?.height, offsetParent: null,
        // With its `translate`, as in a browser: the label rides on it.
        getBoundingClientRect: () => { const [x, y] = (style.translate || '0 0').split(' ').map(parseFloat), left = box.left + x, top = box.top + y;
            return { ...box, left, top, right: left + box.width, bottom: top + box.height }; } };
};
globalThis.document = { createElement: () => el(), body: { getBoundingClientRect: () => ({ left: 0, top: 0 }), clientLeft: 0, clientTop: 0, scrollLeft: 0, scrollTop: 0 } };
globalThis.getComputedStyle = () => ({ borderTopLeftRadius: '28px', marginLeft: '0', marginTop: '0', opacity: '1' });
globalThis.LiquidMotion = { reduced: () => false, frame: (el, f) => requestAnimationFrame(f), unframe: (id) => cancelAnimationFrame(id) };
globalThis.window = { devicePixelRatio: 1.25, scrollY: 0, LiquidMotion };
"""


def _play(*acts: tuple[str, int], late: dict[int, int] | None = None, src: str = POUR) -> list[dict]:
    """Open or close, then so many frames at 60Hz; again for the next act. `late`: frames that took longer, in ms."""
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    code = f"""{PAGE}{src}
    const btn = el({json.dumps(BTN)}), menu = el({json.dumps(MENU)}), out = [], late = {json.dumps(late or {})};
    let hidden = 0;
    for (const [act, frames] of {json.dumps(acts)}) {{
        Pour[act](menu, btn, ...(act === 'close' ? [() => hidden++] : []));
        for (let f = 0; f < frames; f++) {{
            clock += late[out.length] || 1000 / 60;
            const q = queue; queue = []; q.forEach((fn) => fn(clock));
            const g = [...made].find((e) => e.className === 'pour')?.style, n = (k) => g && parseFloat(g[k]);
            out.push({{ act, ms: (f + 1) * 1000 / 60, x: n('left'), y: n('top'), w: n('width'), h: n('height'), r: n('borderRadius'),
                drop: n('opacity') ?? 0, own: +btn._glassFade.toFixed(9), label: parseFloat(btn.style.opacity ?? 1), hidden,
                away: btn.classList.contains('poured'), glasses: [...made].filter((e) => e.className === 'pour').length, shades: made.size }});
        }}
    }}
    console.log(JSON.stringify(out));"""
    out = subprocess.run([node, "-"], input=code, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


def test_the_button_becomes_a_round_drop_and_then_the_panel():
    frames = [f for f in _play(("open", 60)) if f.get("w")]
    first, last = frames[0], frames[-1]
    assert abs(first["w"] - BTN["width"]) < 8 and abs(first["x"] - BTN["left"]) < 4, "it starts as the button itself"
    bubble = next(f for f in frames if f["ms"] > 110)
    assert bubble["r"] == pytest.approx(min(bubble["w"], bubble["h"]) / 2, rel=0.03), "round on the way"
    assert (last["w"], last["h"], last["r"]) == pytest.approx((200, 230, 28), abs=1.5)
    assert (last["x"], last["y"]) == pytest.approx((100, 50), abs=0.6), "and rests in the button's place"


def test_the_button_stays_away_while_its_panel_is_open():
    end = _play(("open", 90))[-1]
    assert end["away"] and end["own"] == 0 and end["glasses"] == 0 and end["shades"] == 0
    # The row's entrance style is stronger than one class: it faded the button in under its menu.
    assert re.search(r"\.poured\.poured \{ opacity: 0 !important;", CSS)


def test_there_is_always_exactly_one_glass():
    frames = _play(("open", 60), ("close", 60))
    for f in frames:
        total = f["own"] + (f["drop"] if f["glasses"] else 0) + f["away"]
        assert total == pytest.approx(1, abs=0.01), f"glass on glass flashes, none blinks: {f}"


def test_it_returns_to_the_button_without_a_step():
    frames = [f for f in _play(("open", 60), ("close", 60)) if f["act"] == "close"]
    swap = [f for f in frames if f["glasses"] and f["own"] > 0]
    assert len(swap) >= 4, "the button's glass fades in"
    for f in swap:
        assert (f["x"], f["y"], f["w"], f["h"]) == pytest.approx((100, 50, 80, 33), abs=0.1), "only once it lies still"
    assert all(b["own"] >= a["own"] for a, b in pairwise(frames))
    assert frames[-1] | {"ms": 0} == frames[-2] | {"ms": 0} and frames[-1]["hidden"] == 1 and frames[-1]["label"] == 1


def test_it_turns_round_half_way_without_a_jump():
    frames = [f for f in _play(("open", 9), ("close", 6), ("open", 60)) if f.get("w")]
    assert max(abs(b["w"] - a["w"]) for a, b in pairwise(frames)) < 40
    assert frames[-1]["w"] == pytest.approx(200, abs=1.5) and frames[-1]["hidden"] == 0


@pytest.mark.parametrize("act", ["open", "close"])
def test_a_late_frame_is_no_leap(act):
    """It goes on from where it was seen. Without late frames nothing of it may show: the way is as on iOS."""
    acts, at = ([("open", 60)], 0) if act == "open" else ([("open", 60), ("close", 60)], 60)
    made_up_for = POUR.replace("Motion.beat(st, now, true)", "Motion.beat(st, now)")
    assert made_up_for != POUR
    assert _play(*acts) == _play(*acts, src=made_up_for), "the same way, to the digit"

    def leap(src: str, late: dict[int, int]) -> float:
        """The furthest an edge of the glass goes between two frames."""
        seen = [f for f in _play(*acts, late=late, src=src)[at:] if f.get("w")]
        boxes = [(f["x"], f["y"], f["x"] + f["w"], f["y"] + f["h"]) for f in seen]
        return max(abs(q - p) for a, b in pairwise(boxes) for p, q in zip(a, b, strict=True))

    usual = leap(POUR, {})
    for frame, ms in ((3, 50), (4, 70), (5, 100)):
        now, before = leap(POUR, {at + frame: ms}), leap(made_up_for, {at + frame: ms})
        assert now < usual * 1.5 and now < before * 0.65, (frame, ms, usual, before, now)


def test_a_slow_computer_still_gets_there():
    frames = _play(("open", 40), late=dict.fromkeys(range(40), 40))
    assert next(i for i, f in enumerate(frames) if f["away"]) * 40 < 620, "every frame late: 0.45s becomes 0.56"


@pytest.mark.parametrize("act", ["panel", "palette"])
def test_it_is_rehearsed_until_it_has_landed(act):
    # What it does not get to is built at the first click. Its steps are long and taken whole (Motion.inSteps).
    src = (ROOT / "static/js/src/rehearse.js").read_text(encoding="utf-8")
    line = src.split(f"{{ name: '{act}'", 1)[1].split("play", 1)[0]
    steps, step = int(re.search(r"steps: (\d+)", line)[1]), "FINE" if "step: FINE" in line else "STEP"
    ms = int(re.search(rf"\b{step} = (\d+)", src)[1])
    frames = _play(("open", steps), late=dict.fromkeys(range(steps), ms), src=POUR + "\nMotion.inSteps(true);")
    assert sum(f["away"] for f in frames) >= 4, "and some frames at rest"
    assert "Motion.inSteps(true);" in src and "finally { Motion.inSteps(false); }" in src


def test_the_glass_lies_under_its_panel_whatever_that_is():
    # At 59, under the menus' 60 and over the calendars' 50: those were read through the glass and snapped at the end.
    lie = POUR.split("function lie(st, z) {", 1)[1].split("\n    }", 1)[0]
    for part in ("st.panel.style.zIndex = z;", "st.glass.style.zIndex = z - 1;", "st.rim.style.zIndex = z - 1"):
        assert part in lie, part
    assert "lie(st, st.height);" in POUR and "lie(st, GOING);" in POUR, "one that goes lies under one that comes"
    assert not re.search(r"\.pour, \.pour-rim \{[^}]*z-index", CSS)


@pytest.mark.parametrize("after", [1, 4, 8, 12, 17, 24, 30])
def test_it_can_be_closed_at_any_moment(after):
    frames = _play(("open", after), ("close", 60))
    seen = [f for f in frames if f.get("w")]
    assert max(abs(b["w"] - a["w"]) for a, b in pairwise(seen)) < 40, "the bubble goes on from where it is"
    for f in frames:
        assert f["own"] + (f["drop"] if f["glasses"] else 0) + f["away"] == pytest.approx(1, abs=0.01), f
    end = frames[-1]
    assert (end["own"], end["label"], end["glasses"], end["away"], end["hidden"]) == (1, 1, 0, False, 1)


def test_another_chips_menu_does_not_cut_this_one_off():
    # One menu for the row could not close in one place and open in another: it was stopped dead, half way.
    bar = (ROOT / "static/js/src/filterbar.js").read_text(encoding="utf-8")
    opens = bar.split("    function open(st, c) {", 1)[1].split("\n    }\n", 1)[0]
    assert "instant" not in opens and opens.index("close(st);\n        const m = ensureMenu(st, c);")
    assert "e._for === c) || there.find((e) => e.hidden) || makeMenu(st)" in bar
    assert "if (!st.open || st.menu !== m) m.hidden = true;" in bar
    # What grows in or out in a row or a panel goes on from where it is as well.
    show = (ROOT / "static/js/src/morph.js").read_text(encoding="utf-8").split("function show(el, on", 1)[1]
    assert "Motion.now(prev)" in show and "Motion.curve(p0, v0, 1," in show and "Motion.curve(p0, v0, 0," in show


def test_the_drop_wears_the_same_glass_as_the_panel():
    liquid = (ROOT / "static/js/src/liquid.js").read_text(encoding="utf-8")
    assert "kind = panel.getAttribute('data-liquid') || 'panel'" in POUR
    assert "LiquidGlass.plain(kind)" in POUR and "LiquidGlass.attach(st.glass, st.kind, true)" in POUR
    assert re.search(r"panel: +\{ curve: 'button'", liquid), "and the panel the button's"
    assert "setAttribute('data-liquid" not in POUR, "the page's scan would give a button marked so a second lens"


def test_the_press_that_opened_it_lets_go_of_the_button():
    """It springs back on the same `translate` the label rides with. The bubble takes its place from there, and jumped
    by up to 65px half way: only with a real press, which no test had."""
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    code = f"""{PAGE}{POUR}
    const btn = el({json.dumps(BTN)}), menu = el({json.dumps(MENU)}), let_go = [];
    window.Press = globalThis.Press = {{ cancel: (e) => let_go.push(e === btn && !btn.classList.contains('pours')) }};
    Pour.open(menu, btn);
    Pour.close(menu, btn, () => {{}});
    console.log(JSON.stringify(let_go));"""
    out = subprocess.run([node, "-"], input=code, capture_output=True, encoding="utf-8", check=True, timeout=20)
    assert json.loads(out.stdout) == [True]
    press = (ROOT / "static/js/src/press.js").read_text(encoding="utf-8")
    assert "el.closest('[data-no-press], .pours')" in press, "a press on the way would take it over again"


def test_it_reaches_a_panel_anywhere_and_says_where_it_is():
    """The search button becomes a sheet in the middle of the page (cmd-palette.js), whose blur is cut away under the glass."""
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    sheet = {"left": 436, "top": 92, "width": 640, "height": 550}
    code = f"""{PAGE}{POUR}
    const btn = el({{ left: 1240, top: 8, width: 70, height: 30 }}), panel = el({json.dumps(sheet)}), at = [[], []];
    const run = (n) => {{ for (let f = 0; f < n; f++) {{ clock += 1000 / 60; const q = queue; queue = []; q.forEach((fn) => fn(clock)); }} }};
    Pour.open(panel, btn, (p) => at[0].push(p)); run(60);
    let home = 0; Pour.close(panel, btn, () => home++, (p) => at[1].push(p)); run(60);
    console.log(JSON.stringify([at, home]));"""
    out = subprocess.run([node, "-"], input=code, capture_output=True, encoding="utf-8", check=True, timeout=20)
    (opening, closing), home = json.loads(out.stdout)
    assert opening.pop() is None and None not in opening + closing, "told once that it has landed"
    for f, box in (
        (opening[0], (1240, 8, 70, 30)),
        (opening[-1], (436, 92, 640, 550)),
        (closing[-1], (1240, 8, 70, 30)),
    ):
        assert (f["x"], f["y"], f["w"], f["h"]) == pytest.approx(box, abs=4)
    assert home == 1 and opening[0]["out"] == 0 and closing[-1]["own"] > 0.8
    assert all(b["x"] - a["x"] < 12 for a, b in pairwise(opening)), "one way: hardly back from where it shot past"


def test_the_shadow_is_painted_once_and_only_scaled():
    # Painted anew at every size, it took the graphics chip past a frame on battery.
    src = (ROOT / "static/js/src/pour.js").read_text(encoding="utf-8")
    draw = src.split("function draw(st, W, H) {", 1)[1].split("\n    }", 1)[0]
    assert "width: W + 'px', height: H + 'px'" in draw.split("st.shade.style", 1)[1]
    assert "* square).toFixed(3)" in draw, "round the bubble its corners stood out as a box"
    assert "st.shade.remove();" in src.split("function end(st) {", 1)[1].split("\n    }", 1)[0]
    for rule in re.findall(r"\.pour \{[^}]*\}", CSS):
        assert "50px" not in rule, "the moving glass must not carry the soft shadow"


def test_the_light_on_its_edge_is_one_mask():
    # Five of them over each other, painted anew at every size, cost the graphics chip a fifth of an opening sheet.
    liquid = (ROOT / "static/js/src/liquid.js").read_text(encoding="utf-8")
    plain = liquid.split("    function plain(presetName) {", 1)[1].split("\n    }\n", 1)[0]
    assert "mk('mask'" in plain and "shape.style.maskType = 'alpha'" in plain
    assert "[...fx.f, rim, shape]) f.remove()" in plain, "nothing of it stays in the page"
    assert "rim.style.mask = look.mask;" in POUR
    assert "st.look.size(w, h, rad, o.x0 + left + 0.03, o.y0 + top + 0.03);" in POUR, (
        "on the pixels its box is painted on"
    )
    assert ".pour-rim {" not in CSS.replace(".pour, .pour-rim {", ""), "no second mask in the stylesheet"
