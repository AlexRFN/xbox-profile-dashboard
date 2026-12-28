"""What the pointer is on rises (static/js/src/hover.js): the real motion, run in Node."""

import json
import re
import shutil
import subprocess
from itertools import pairwise
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


def _read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8").replace("\r\n", "\n")


# A card with a picture in it on an empty page, and animations that only note their keyframes.
PAGE = """
let clock = 0, reduced = false;
const heard = {}, still = { closest: () => null };
globalThis.scrollX = globalThis.scrollY = 0;
globalThis.window = globalThis;
globalThis.LiquidMotion = { reduced: () => reduced };
globalThis.document = { addEventListener: (t, f) => { heard[t] = f; }, body: { classList: { contains: () => false } }, documentElement: { addEventListener() {} } };
const el = (cls, box) => ({ cls, box, isConnected: true, anims: [], style: {}, marks: new Set(), parentElement: null,
    get classList() { return { contains: (c) => this.marks.has(c) }; }, matches(s) { return s.split(',').some((x) => x.trim() === '.' + cls); },
    closest(s) { return this.matches(s) ? this : null; }, querySelector() { return this.part || null; },
    getBoundingClientRect() { return { left: box[0], top: box[1], width: box[2], height: box[3] }; },
    animate(frames, o) { const at = clock, a = { frames, o, off: false, get currentTime() { return Math.min(clock - at, o.duration); }, cancel() { this.off = true; } }; this.anims.push(a); return a; } });
// What its transform comes to: its own style's, and the last keyframe of what is still on.
globalThis.DOMMatrix = class { constructor(t) { const n = (r) => +((r.exec(t) || [])[1] || 0); this.a = n(/scale\\(([\\d.]+)/) || 1; this.e = 0; this.f = n(/translateY\\((-?[\\d.]+)/); } };
globalThis.getComputedStyle = (e) => { const on = e.anims.filter((a) => !a.off).at(-1); return { transform: on ? on.frames.at(-1).transform : (e.style.transform || 'none') }; };
const card = el('showcase-card', [100, 100, 300, 120]);
card.part = el('showcase-icon', [110, 110, 48, 48]);
const point = (target, x, y, type = 'pointerover') => heard[type]({ type, pointerType: 'mouse', target, pageX: x, pageY: y });
// How far it has risen now, 0 to 1.
const height = (e) => { const a = e.anims.at(-1); if (!a) return 0; const i = Math.min(a.currentTime / 1000 * 60, a.frames.length - 1); return -parseFloat(/translateY\\((-?[\\d.]+)/.exec(a.frames[Math.round(i)].transform)[1]) / 4; };
"""


def _run(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    page = f"{PAGE}{_read('static/js/src/hover.js')}\n{code}"
    out = subprocess.run([node, "-"], input=page, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


def test_a_press_lets_go_on_the_spring_things_rise_on():
    [(k, bounce)] = re.findall(r"const K = (\d+), Z = ([\d.]+)", _read("static/js/src/hover.js"))
    assert f"relK: {k}, relZ: {bounce}, light: lightOn(el)" in _read("static/js/src/press.js")


def test_a_raised_card_sinks_around_the_finger_without_a_jump():
    """Risen, a card is scaled around its centre. Pressed near its end, that end must keep still."""
    ends = _press("""
        card.style.transform = 'matrix(1.02, 0, 0, 1.02, 0, -4)';
        const end = () => { const [s] = (card.style.scale || '1').split(' ').map(Number), [x] = (card.style.translate || '0px').split(' ').map(parseFloat); return 250 + x + s * 1.02 * 120; };
        const before = end();
        heard.pointerdown({ button: 0, isPrimary: true, target: card, clientX: before, clientY: 160, pointerId: 1 });
        const seen = [end() - before, card.style.transformOrigin || ''];
        for (let i = 1; i < 40; i++) tick(i * 16);
        console.log(JSON.stringify([...seen, end() - before, parseFloat(card.style.scale)]));
    """)
    assert ends[0] == 0 and ends[1] == "" and abs(ends[2]) < 0.05 and ends[3] < 0.98


def _press(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    page = """
        const heard = {}; let tick;
        globalThis.window = globalThis;
        Object.assign(globalThis, { innerWidth: 1500, innerHeight: 900, matchMedia: () => ({ matches: false }), addEventListener() {},
            LiquidMotion: { frame: (el, f) => { tick = f; return 1; }, unframe() {} },
            document: { addEventListener: (t, f) => { heard[t] = f; }, documentElement: { classList: { contains: () => false } },
                createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, animate() {} }) },
            getComputedStyle: () => ({ display: 'block', position: 'relative', transitionProperty: 'none', transitionDuration: '0s', transformOrigin: '150px 60px', transform: card.style.transform }) });
        // 300 x 120 at (100, 100), risen: 1.02 times its size and 4px up.
        const card = { style: {}, closest: (s) => s.includes('.friend-card') ? card : null, matches: () => false, appendChild() {},
            getBoundingClientRect: () => ({ left: 97, top: 94.8, width: 306, height: 122.4 }) };
    """
    page += f"{_read('static/js/src/press.js')}\nPress.init();\n{code}"
    out = subprocess.run([node, "-"], input=page, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


def test_it_springs_up_and_down_and_nothing_is_left():
    up, down, part, left, kept = _run("""
        point(card, 200, 150);
        const up = card.anims[0], ys = (a) => a.frames.map((f) => -parseFloat(/translateY\\((-?[\\d.]+)/.exec(f.transform)[1]));
        clock = 2000; up.onfinish();
        point(still, 900, 700); clock = 4000;
        const down = card.anims[1]; down.onfinish();
        console.log(JSON.stringify([ys(up), ys(down), card.part.anims.length, down.off, [up.o.composite, up.o.fill]]));
    """)
    assert up[0] == 0 and up[-1] == 4 and 4.2 < max(up) < 4.9, "past its height, then to it"
    assert down[0] == 4 and down[-1] == 0 and min(down) > -0.6
    assert 20 < len(up) < 50 and part == 2, "a third of a second to 0.8s, and the picture in it goes along"
    # Added to the element's own transform: an entrance leaves `none` there, which beat a :hover rule.
    assert left and kept == ["add", "forwards"]


def test_moving_on_half_way_keeps_its_speed():
    ys = _run("""
        const ys = [];
        point(card, 200, 150);
        for (let f = 0; f < 30; f++) { if (f === 5) point(still, 900, 700); ys.push(height(card)); clock += 1000 / 60; }
        console.log(JSON.stringify(ys));
    """)
    assert max(ys) > ys[5] + 0.05, "it goes on a little before it turns"
    assert max(abs(b - a) for a, b in pairwise(ys)) < 0.2 and abs(ys[-1]) < 0.05


def test_no_flicker_at_the_edge_it_rises_away_from():
    n = _run("""
        point(card, 200, 219); clock = 1000;
        point(still, 200, 219); point(still, 200, 219.5, 'pointermove');    // it has risen: the page is under the pointer
        const held = card.anims.length;
        point(still, 200, 224, 'pointermove');
        console.log(JSON.stringify([held, card.anims.length]));
    """)
    assert n == [1, 2]


def test_a_card_whose_menu_is_open_stays_up():
    n = _run("""
        point(card, 200, 150); clock = 1000;
        card.marks.add('is-lifted'); point(still, 600, 150);
        const held = card.anims.length;
        card.marks.delete('is-lifted'); Hover.settle(card);
        console.log(JSON.stringify([held, card.anims.length]));
    """)
    assert n == [1, 2]


def test_the_glass_is_redrawn_only_for_what_is_glass():
    told = _run("""
        const told = [];
        globalThis.trackGlassMotion = (e, on) => told.push([e.cls, on]);
        globalThis.__glassCore = { GLASS_SEL: '.showcase-card, .chip' };
        point(card, 200, 150); card.anims[0].onfinish(); card.part.anims[0].onfinish();
        console.log(JSON.stringify(told));
    """)
    assert told == [["showcase-card", True], ["showcase-card", False]], "its picture is none"


def test_up_and_still_it_is_drawn_anew():
    """Held up by its animation, Chrome shows the small picture stretched: a third of its detail gone."""
    held, handed, down = _run("""
        point(card, 200, 150);
        const up = card.anims[0];
        clock = 2000; up.onfinish();
        const held = [card.style.transform, up.off];
        point(still, 900, 900);
        const down = card.anims[1];
        const handed = [card.style.transform, down.frames[0].transform];
        clock = 4000; down.onfinish();
        console.log(JSON.stringify([held, handed, [card.style.transform, down.off]]));
    """)
    assert held == ["translateY(-4px) scale(1.012)", True]
    assert handed == ["", "translateY(-4.000px) scale(1.01200)"], "and goes down from there"
    assert down == ["", True]


def test_what_comes_to_lie_under_the_pointer_waits_until_it_is_moved():
    """A picture that had just landed there grew at once: it looked as if it had missed its size."""
    up = _run("""
        const at = (x, type) => heard[type]({ type, pointerType: 'mouse', target: type === 'pointerover' || x > 200 ? card : still, pageX: x, pageY: 150, clientX: x, clientY: 150 });
        at(200, 'pointermove');
        Hover.hush();
        const out = [];
        at(200, 'pointerover'); out.push(card.anims.length);
        at(202, 'pointermove'); out.push(card.anims.length);
        at(206, 'pointermove'); out.push(card.anims.length);
        console.log(JSON.stringify(out));
    """)
    assert up == [0, 0, 1], "and then without having to leave it first"


def test_a_finger_or_less_motion_moves_nothing():
    assert (
        _run("""
        heard.pointerover({ type: 'pointerover', pointerType: 'touch', target: card, pageX: 200, pageY: 150 });
        reduced = true; point(card, 200, 150);
        console.log(JSON.stringify(card.anims.length));
    """)
        == 0
    )


def test_one_place_decides_what_rises():
    # Fourteen :hover rules had seven durations and six curves, and half of them never applied.
    js = _read("static/js/src/hover.js")
    moved = re.findall(r"\['(\.[\w-]+)", js)
    for f in (ROOT / "static/css").glob("*.css"):
        if f.name == "bundle.css":
            continue
        css = re.sub(r"/\*.*?\*/", "", f.read_text(encoding="utf-8"), flags=re.S)
        for sel, body in re.findall(r"([^{}]*:hover[^{}]*)\{([^{}]*)\}", css):
            assert not (re.search(r"(?<![\w-])transform:", body) and any(m in sel for m in moved)), (
                f.name,
                sel.strip(),
            )
    assert "rotate" not in js and not re.search(r"-(?:thumb|art) img", js), "a picture never zooms inside its frame"
