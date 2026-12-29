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
const pressed = new Set(); globalThis.Press = { on: (e) => pressed.has(e) };
globalThis.document = { addEventListener: (t, f) => { heard[t] = f; }, body: { classList: { contains: () => false } }, elementFromPoint: () => globalThis.below, documentElement: { addEventListener() {} } };
globalThis.pageMoves = () => !!globalThis.scrolling;
window.addEventListener = (t, f) => { heard['window ' + t] = f; };
const el = (cls, box) => ({ cls, box, isConnected: true, anims: [], style: {}, marks: new Set(), parentElement: null,
    get classList() { return { contains: (c) => this.marks.has(c) }; }, matches(s) { return s.split(',').some((x) => x.trim() === '.' + cls); },
    closest(s) { return this.matches(s) ? this : null; }, querySelector() { return this.part || null; },
    getBoundingClientRect() { return { left: box[0], top: box[1], width: box[2], height: box[3] }; },
    animate(frames, o) { const at = clock, a = { frames, o, off: false, effect: { composite: o.composite, setKeyframes(f) { a.frames = f; } }, get currentTime() { return Math.min(clock - at, o.duration); }, cancel() { this.off = true; } }; this.anims.push(a); return a; } });
// What its own style and the stylesheet (`e.sheet`) make of its transform: what is on is on properties of its own.
globalThis.DOMMatrix = class { constructor(t) { this.isIdentity = t === 'none'; } };
globalThis.getComputedStyle = (e) => ({ transform: e.style.transform || e.sheet || 'none' });
const card = el('showcase-card', [100, 100, 300, 120]);
card.part = el('showcase-icon', [110, 110, 48, 48]);
const point = (target, x, y, type = 'pointerover') => heard[type]({ type, pointerType: 'mouse', target, pageX: x, pageY: y });
// How far it has risen now, 0 to 1.
const height = (e) => { const a = e.anims.at(-1); if (!a) return 0; const i = Math.min(a.currentTime / 1000 * 60, a.frames.length - 1); return -parseFloat(a.frames[Math.round(i)].translate.split(' ')[1]) / 4; };
"""


def _run(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    page = f"{PAGE}{_read('static/js/src/motion.js')}{_read('static/js/src/hover.js')}\n{code}"
    out = subprocess.run([node, "-"], input=page, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


def test_a_press_lets_go_on_the_spring_things_rise_on():
    assert "Motion.curve(x, v, to, Motion.RISE)" in _read("static/js/src/hover.js")
    assert "up: Motion.RISE, light: lightOn(el)" in _read("static/js/src/press.js")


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


def test_a_row_pressed_near_the_edge_keeps_the_size_it_has_there():
    """It is smaller there by its own `scale` (animations.js initEdgeScale): a press wrote its own over it, and it grew."""
    seen, ends = _press("""
        card.__edgeScaleQ = 0.9;
        const anims = []; card.animate = (frames) => { const a = { frames, currentTime: 0, cancel() {} }; anims.push(a); return a; };
        const size = () => parseFloat(card.style.scale || '0.9');
        heard.pointerdown({ button: 0, isPrimary: true, target: card, clientX: 130, clientY: 160, pointerId: 1 });
        const seen = [];
        for (let i = 1; i < 40; i++) { tick(i * 16); seen.push(size()); }
        globalThis.performance = { now: () => 1e6 }; heard.pointerup({ pointerId: 1, type: 'pointerup' });
        console.log(JSON.stringify([seen, [parseFloat(anims[0].frames[0].scale), parseFloat(anims[0].frames.at(-1).scale), card.style.scale]]));
    """)
    assert max(seen) <= 0.9 and min(seen) > 0.83, "it sinks from the size it has"
    assert ends[0] == seen[-1] and ends[1:] == [0.9, ""], "and comes back to it"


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
                createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, animate: () => ({}) }) },
            getComputedStyle: () => ({ display: 'block', position: 'relative', transitionProperty: 'none', transitionDuration: '0s', transformOrigin: '150px 60px', transform: card.style.transform }) });
        // 300 x 120 at (100, 100), risen: 1.02 times its size and 4px up.
        const card = { style: {}, closest: (s) => s.includes('.friend-card') ? card : null, matches: () => false, appendChild() {},
            getBoundingClientRect: () => ({ left: 97, top: 94.8, width: 306, height: 122.4 }) };
    """
    page += f"{_read('static/js/src/motion.js')}{_read('static/js/src/press.js')}\nPress.init();\n{code}"
    out = subprocess.run([node, "-"], input=page, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


def test_it_springs_up_and_down_and_nothing_is_left():
    up, down, part, left, kept = _run("""
        point(card, 200, 150);
        const up = card.anims[0], ys = (a) => a.frames.map((f) => -parseFloat(f.translate.split(' ')[1]));
        clock = 2000; up.onfinish();
        point(still, 900, 700); clock = 4000;
        const down = card.anims[1]; down.onfinish();
        console.log(JSON.stringify([ys(up), ys(down), card.part.anims.length, down.off, [up.o.composite, up.o.fill]]));
    """)
    assert up[0] == 0 and up[-1] == 4 and 4.2 < max(up) < 4.9, "past its height, then to it"
    assert down[0] == 4 and down[-1] == 0 and min(down) > -0.6
    assert 20 < len(up) < 50 and part == 2, "a third of a second to 0.8s, and the picture in it goes along"
    assert left and kept == ["replace", "forwards"], "Chrome's compositor takes none that adds"


def test_a_rise_adds_only_while_something_else_moves_the_card():
    """`add` keeps it on the page's own thread, drawn anew in every frame: 567ms of drawing for four cards, now 12.
    Without it a press in the middle of a rise would not be seen at all."""
    alone, met, again, during, held = _run("""
        const row = el('game-row', [0, 0, 1000, 70]), of = (a, i) => [a.effect.composite, a.frames.at(i).scale];
        point(row, 200, 30);
        const up = row.anims[0], alone = of(up, -1);
        clock = 100; const met = [Hover.meet(row), ...of(up, -1)], again = Hover.meet(row);
        pressed.add(row); clock = 150; point(still, 900, 700);
        const during = of(row.anims[1], -1);
        pressed.clear(); clock = 5000; row.anims[1].onfinish();
        point(card, 200, 150); clock = 9000; card.anims[0].onfinish();
        console.log(JSON.stringify([alone, met, again, during, Hover.meet(card)]));
    """)
    assert alone == ["replace", "calc(var(--edge-scale) * 1.00600)"], "with the size a row has near the window's edge"
    assert met == [True, "add", "1.00600"] and again is True, "which is there already when it adds"
    assert during == ["add", "1.00000"] and held is False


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
        const handed = [card.style.transform, down.frames[0].translate, down.frames[0].scale];
        clock = 4000; down.onfinish();
        console.log(JSON.stringify([held, handed, [card.style.transform, down.off]]));
    """)
    assert held == ["translateY(-4px) scale(1.012)", True]
    assert handed == ["", "0 -4.000px", "1.01200"], "and goes down from there"
    assert down == ["", True]


def test_it_never_touches_the_transform_things_come_and_go_by():
    """Chrome shows none of a transition while anything animates the same property. A row coming in under the
    pointer was at its place at once, 16px in one frame; a card left a moment ago did not leave with its page."""
    keys, mid_way, row = _run("""
        point(card, 200, 150);
        const up = card.anims[0], keys = [...new Set(up.frames.flatMap(Object.keys))];
        card.sheet = 'matrix(0.96, 0, 0, 0.96, 0, 12)'; up.onfinish();
        const midWay = [card.style.transform || '', up.off];
        const row = el('game-row', [0, 0, 900, 60]);        // it shrinks near the edge of the window by itself
        point(row, 20, 20); row.anims[0].onfinish();
        console.log(JSON.stringify([keys, midWay, [row.style.transform || '', row.anims[0].off]]));
    """)
    assert sorted(keys) == ["scale", "translate"]
    assert mid_way == ["", False], "held by a style of its own only where the stylesheet asks for nothing"
    assert row == ["", False]


def test_the_delay_an_entrance_leaves_is_still_there():
    """`transition` reads '' if only the delay is set. Put back like that, the card came and went late from then on."""
    kept = _run("""
        const own = { transitionDelay: '0ms', transitionDuration: '', transform: '' };
        card.style = new Proxy(own, { get: (o, k) => (k === 'transition' ? '' : o[k]),
            set(o, k, v) { if (k === 'transition') Object.assign(o, { transitionDelay: '', transitionDuration: '' }); else o[k] = v; return true; } });
        point(card, 200, 150); card.anims[0].onfinish();
        const up = own.transitionDelay; point(still, 900, 900);
        console.log(JSON.stringify([own.transform, up, own.transitionDelay]));
    """)
    assert kept == ["", "0ms", "0ms"]
    assert "Object.assign(rec.el.style, rec.restoreTr)" in _read("static/js/src/press.js")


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


def test_what_passes_under_the_pointer_does_not_rise_until_the_page_rests():
    """Every row that scrolled by below the pointer went up and down: three times the layouts of the scroll alone."""
    counts = _run("""
        const timers = []; globalThis.setTimeout = (f) => timers.push(f); globalThis.clearTimeout = (n) => { timers[n - 1] = null; };
        const rest = () => timers.splice(0).forEach((f) => f && f());
        globalThis.below = card; globalThis.scrolling = true;
        const out = [];
        heard.pointermove({ type: 'pointermove', pointerType: 'mouse', target: card, pageX: 200, pageY: 150, clientX: 200, clientY: 150 });
        point(card, 200, 150); out.push(card.anims.length);
        rest(); out.push(card.anims.length);
        scrolling = false; rest(); out.push(card.anims.length);
        console.log(JSON.stringify(out));
    """)
    assert counts == [0, 0, 1], "and then it does, without the pointer having to move"


def test_a_finger_or_less_motion_moves_nothing():
    assert (
        _run("""
        heard.pointerover({ type: 'pointerover', pointerType: 'touch', target: card, pageX: 200, pageY: 150 });
        reduced = true; point(card, 200, 150);
        console.log(JSON.stringify(card.anims.length));
    """)
        == 0
    )


def test_pointed_at_a_thing_lights_up_and_rises_and_no_more():
    """The stylesheet answered the pointer as well: green text, green and blue borders, grey fills, a brightness, a
    background that went. What is on gets its colour; what is pointed at gets light, and its text turns white."""
    ours = r"status-pill:is|scrollbar|lamp|fchip-x|cmd-item|cal-day|inf-retry|star-rating|glass-refract\) |captures-game-header:hover, html"
    for f in sorted((ROOT / "static/css").glob("*.css")):
        if f.name == "bundle.css":
            continue
        css = re.sub(r"/\*.*?\*/", "", f.read_text(encoding="utf-8"), flags=re.S)
        for sel, body in re.findall(r"([^{}]*:hover[^{}]*)\{([^{}]*)\}", css):
            if re.search(ours, " ".join(sel.split())) or re.search(r":not\([^)]*:hover", sel):
                continue
            for prop, value in re.findall(r"([\w-]+)\s*:\s*([^;]+)", body):
                if prop in (
                    "background",
                    "background-color",
                    "background-image",
                    "border",
                    "border-color",
                    "box-shadow",
                    "filter",
                ):
                    assert re.match(r"(none|transparent)", value.strip()), (f.name, " ".join(sel.split()), prop)
                if prop == "color":
                    assert "green" not in value and "dropped" not in value, (f.name, " ".join(sel.split()))
    js = _read("static/js/src/hover.js")
    assert """'[data-liquid="capsule"]:not(.nav-pill-glass)""" in js and "Press.shine(el, light," in js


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
