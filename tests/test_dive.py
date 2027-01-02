"""Into a game and back (static/js/src/dive.js): the real code, run in Node on stand-ins for the page."""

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


PAGE = """
const heard = {}, glass = [];
globalThis.window = globalThis;
Object.assign(globalThis, { innerWidth: 1500, innerHeight: 800, scrollY: 0, devicePixelRatio: 1.25, glassMovers: new Set(), Watch: { note() {} }, wakeFrames() {}, haltScroll() {}, showFinished() {},
    location: { pathname: '/library', search: '?q=halo', href: 'http://x/library' }, PAGE_BODY_CLASSES: [], _pendingSpaNavTimer: 0, _spaNavGen: 0,
    LiquidMotion: { reduced: () => false }, LiquidGlass: { supported: false }, addEventListener: (t, f) => { (heard[t] ||= []).push(f); },
    trackGlassMotion: (el, on) => glass.push(on), __glassCore: { GLASS_SEL: '.card', getTierName: () => 'x', getTierValues: () => ({ sat: 1 }) } });
class El {
    constructor(cls = '', box = [0, 0, 0, 0], parts = {}) { this.cls = cls; this.box = box; this.parts = parts; this.kids = []; this.props = {}; this.listeners = 0; this.isConnected = true; this.complete = true;
        this.style = { setProperty: (k, v) => { this.props[k] = v; }, removeProperty() {} }; this.dataset = {}; this.attributes = []; this.childNodes = this.kids;
        const c = new Set(cls.split(' ')); this.classList = { add: (...n) => n.forEach((x) => c.add(x)), remove: (...n) => n.forEach((x) => c.delete(x)), contains: (n) => c.has(n), [Symbol.iterator]: () => c[Symbol.iterator]() }; }
    get offsetWidth() { return this.box[2]; } get offsetHeight() { return this.box[3]; } get offsetTop() { return this.box[1]; }
    get lastChild() { return this.kids.at(-1); }
    getBoundingClientRect() { const [left, top, width, height] = this.box; return { left, top, width, height, right: left + width, bottom: top + height }; }
    getAttribute(k) { return this[k] ?? null; } setAttribute() {} removeAttribute() {} addEventListener() {} insertAdjacentHTML() {}
    matches(s) { return s.split(',').some((x) => x.trim().startsWith('.') && this.classList.contains(x.trim().slice(1))); }
    closest() { return null; }
    querySelector(s) { return this.parts[s] || null; } querySelectorAll(s) { return s === 'img' && this.parts.img ? [this.parts.img] : []; }
    cloneNode() { return new El(this.cls, this.box, this.parts); } append(...k) { this.kids.push(...k); } appendChild(k) { this.kids.push(k); return k; } remove() {} replaceWith() {}
}
const main = new El('', [0, 0, 1500, 800]);
main.id = 'main';
globalThis._getMain = () => main;
globalThis.document = { title: 'Library', body: new El(), documentElement: new El('glass-refract'), addEventListener() {}, getElementById: () => null, createElement: () => new El(), createDocumentFragment: () => new El() };
globalThis.getComputedStyle = (el) => Object.assign(Object.create({ getPropertyValue: () => '', [Symbol.iterator]: function* () {} }), { borderTopLeftRadius: (el.round || 0) + 'px', color: '', textShadow: '', opacity: '1', width: el.box[2] + 'px', height: el.box[3] + 'px', borderWidth: '0px' });
const swap = (path, extra) => heard['htmx:beforeSwap'].forEach((f) => f({ detail: { target: main, requestConfig: { path }, ...extra } }));
"""


def _run(code: str, inside=("", "")):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    src = _read("static/js/src/dive.js")
    assert inside[0] in src
    page = f"{PAGE}{_read('static/js/src/motion.js')}{src.replace(*inside)}\n{code}"
    out = subprocess.run([node, "-"], input=page, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


def test_the_panel_starts_as_the_card_and_ends_as_the_page_has_it():
    poses = _run("""
        const img = new El('', [608, 208, 177, 177]); img.src = '/img?u=cover&w=480'; img.parentElement = new El();
        const card = new El('card', [600, 200, 193, 260], { img }); card.round = 28;
        const cover = new El('', [145, 144, 200, 200]), grid = new El('', [145, 144, 1171, 200]), wrap = new El();
        cover.parentElement = wrap;
        const hero = new El('game-hero', [113, 112, 1235, 262], { '.game-hero-grid': grid, '.hero-image-wrap': wrap, '.hero-image': cover }); hero.round = 32;
        const pose = Dive.model(new El(), card, hero), at = [];
        for (const p of [0, 0.5, 1, 1.05]) { pose(p); const g = hero._glassRect; at.push([g.left, g.top, g.width, g.height, hero._glassRadius, +grid.style.transform.match(/scale\\((.*)\\)/)[1], parseFloat(hero.style.left) * 1.25]); }
        console.log(JSON.stringify(at));
    """)
    start, half, end, past = poses
    assert start[:5] == pytest.approx([600, 200, 193, 260, 28]), "the glass is where the card's was"
    assert start[5] == pytest.approx(177 / 200, abs=0.001), "and so is the cover"
    assert end[:6] == pytest.approx([113, 112, 1235, 262, 32, 1])
    assert 193 < half[2] < 1235 and past[2] < 1235 + 15, "it runs past its size, but not out of the page"
    for pose in poses:
        assert pose[6] == pytest.approx(round(pose[6]), abs=0.01), "its box lies on whole pixels: text jumped otherwise"


FLIGHT = """
        const img = new El('', [608, 208, 177, 177]); img.parentElement = new El();
        const card = new El('card', [600, 200, 193, 260], { img });
        const cover = new El('', [145, 144, 200, 200]), grid = new El('', [145, 144, 1171, 200]);
        cover.parentElement = new El();
        const hero = new El('game-hero', [113, 112, 1235, 262], { '.game-hero-grid': grid, '.hero-image-wrap': cover.parentElement, '.hero-image': cover });
        const pose = Dive.model(new El(), card, hero);
"""


def test_the_faded_card_stops_moving_and_catches_up_on_the_first_frame_back():
    got = _run(
        FLIGHT
        + """
        const face = hero.lastChild.style;
        const frame = (p) => { pose(p); return [+face.opacity, face.transform, hero._glassRect.width]; };
        console.log(JSON.stringify([0.28, 0.1, 0.35, 0.9, 0.28].map(frame)));
        """
    )
    first, visible, hidden, far, back = got
    assert hidden[0] == far[0] == 0 and hidden[1] == far[1] == visible[1]
    assert far[2] > hidden[2] > visible[2], "the panel still grows"
    assert back == first and back[0] > 0 and back[1] != visible[1]


def test_the_flying_panel_follows_the_frame_scroll_only_after_the_game_has_entered():
    got = _run(
        FLIGHT
        + """
        const top = () => { pose(1); return hero._glassRect.top; };
        window.glassPageY = () => 53.6;
        scrollY = 8;
        const swapping = top();
        __s.entered = true;
        const entered = top();
        delete window.glassPageY;
        console.log(JSON.stringify([swapping, entered, top()]));
        """,
        ("return (p) => {", "window.__s = s; return (p) => {"),
    )
    assert got == pytest.approx([104, 58.4, 104])


def test_it_flies_and_gives_in_one_movement():
    """Out of the grid the cover hardly changes its size: it drifted to its place, and was then pushed past it and back.
    One wave of speed until it has given most, for the cover, the glass and what is written on it, at about one time."""
    code = """
        const img = new El('', [608, 208, 177, 177]); img.src = '/img?u=cover&w=480'; img.parentElement = new El();
        const card = new El('card', [600, 200, 193, 260], { img });
        const cover = new El('', [145, 144, 200, 200]), grid = new El('', [145, 144, 1171, 200]), wrap = new El();
        cover.parentElement = wrap;
        const hero = new El('game-hero', [113, 112, 1235, 262], { '.game-hero-grid': grid, '.hero-image-wrap': wrap, '.hero-image': cover });
        Dive.model(new El(), card, hero);
        const size = (el) => +(/scale\\((.*)\\)/.exec(el.style.transform) || [0, 1])[1], out = [];
        let now = 1000;
        for (const up of [true, false]) {
            __s.up = up;
            const seen = [];
            for (let i = 0; i < 60; i++) { __tick(__s, now += 1000 / 60); seen.push([200 * size(grid) * size(wrap), hero._glassRect.height, 200 * size(grid)]); }
            out.push(seen);
        }
        console.log(JSON.stringify(out));
    """
    seen = _run(code, ("return (p) => {", "window.__s = s; window.__tick = tick; return (p) => {"))
    for way, frames in zip((1, -1), seen, strict=True):
        when = []
        for part, least in ((0, 0.018), (1, 0.018), (2, 0.005)):
            sizes = [f[part] * way for f in frames]
            top = max(range(60), key=sizes.__getitem__)
            speed = [b - a for a, b in pairwise(sizes[: top + 1])]
            peak = speed.index(max(speed))
            assert all(b > a - 0.12 for a, b in pairwise(speed[: peak + 1])), (way, part, "faster and faster")
            assert all(b < a + 0.12 for a, b in pairwise(speed[peak:])), (way, part, "then slower and slower")
            assert least < abs(sizes[top] / sizes[-1] - 1) < 0.08, (way, part)
            assert abs(sizes[40] - sizes[-1]) < 1, "and at rest soon"
            when.append(top)
        assert max(when) - min(when) <= 5, "frames: together"


def test_what_comes_from_further_away_gives_more():
    """It arrives faster. Near or far, it used to be the same."""
    code = """
        const give = (y) => {
            const img = new El('', [608, y + 8, 177, 177]); img.src = '/img?u=cover&w=480'; img.parentElement = new El();
            const cover = new El('', [145, 144, 200, 200]), wrap = new El(), grid = new El('', [145, 144, 1171, 200]);
            cover.parentElement = wrap;
            const hero = new El('game-hero', [113, 112, 1235, 262], { '.game-hero-grid': grid, '.hero-image-wrap': wrap, '.hero-image': cover });
            const pose = Dive.model(new El(), new El('card', [600, y, 193, 260], { img }), hero);
            return [[1.038, 1], [-0.024, 0]].map(([p, end]) => { pose(p); const a = hero._glassRect.width; pose(end); return Math.abs(a - hero._glassRect.width); });
        };
        console.log(JSON.stringify([112, 420, 900].map(give)));
    """
    near, some, far = _run(code)
    for a, b, c in zip(near, some, far, strict=True):
        assert a < b < c < 1.6 * a and c < 20, "more from further away, but it is not rubber"


def test_it_goes_past_its_end_with_the_speed_it_arrives_with():
    """What hardly changes on its way was pushed all at once at its end, and what comes from far hit a wall there."""
    code = "const s = 1e-5; console.log(JSON.stringify([[213, 1235], [259, 262], [177, 200], [1211, 193]].map(([a, b]) => ['swing(a, b, 1 + s) - b', 'b - swing(a, b, 1 - s)'].map((c) => eval(c.replace('swing', 'Dive.swing')) / s))));"
    for past, before in _run(
        code, ("        model(box, card, hero) {", "        swing,\n        model(box, card, hero) {")
    ):
        assert past == pytest.approx(before, abs=2), "px for all of the way"


def test_a_late_frame_is_not_made_up_for_in_one_leap():
    """A frame of 50 ms used to move the panel by three frames at once, where it was fastest."""
    code = """
        const img = new El('', [130, 548, 52, 52]); img.src = '/img?u=cover&w=48'; img.parentElement = new El();
        const card = new El('card', [113, 536, 1235, 76], { img });
        const cover = new El('', [145, 144, 200, 200]), grid = new El('', [145, 144, 1171, 200]), wrap = new El();
        cover.parentElement = wrap;
        const hero = new El('game-hero', [113, 112, 1235, 262], { '.game-hero-grid': grid, '.hero-image-wrap': wrap, '.hero-image': cover });
        Dive.model(new El(), card, hero);
        __s.up = true;
        let now = 1000;
        const tops = [];
        for (let i = 0; i < 60; i++) { now += i === LATE ? 50 : 1000 / 60; __tick(__s, now); tops.push(hero._glassRect.top); }
        console.log(JSON.stringify(tops));
    """
    seen = ("return (p) => {", "window.__s = s; window.__tick = tick; return (p) => {")
    even, late = (_run(code.replace("LATE", at), seen) for at in ("-1", "6"))
    step = lambda tops, i: abs(tops[i] - tops[i - 1])  # noqa: E731
    assert step(even, 6) > 15, "that is where it is fast"
    assert step(late, 6) < 1.6 * step(even, 6)
    assert late[-1] == pytest.approx(112, abs=0.1) and min(even) > 112 - 18, "and it gets there, a little past it first"


def test_back_in_the_middle_of_opening_turns_it_round():
    """The address changed with the page, 0.2 s after the click: Back until then went to the page before the library."""
    src, pre = _read("static/js/src/dive.js"), _read("static/js/src/preload.js")
    launch = src.split("function launch(", 1)[1].split("\n    }\n", 1)[0]
    assert launch.index("enterHistory(path);") < launch.index("setTimeout(")
    swap = pre.split("function swapMain(", 1)[1].split("window.enterHistory", 1)[0]
    assert "pushState" not in swap, "and not once more with the page"
    assert "if (Dive.turn(url) || Dive.back(url)) return;" in pre


def test_an_achievements_picture_grows_as_well():
    """Only the game's own cover did: the month card's rarest achievement and the profile's opened as pages used to."""
    source = _read("static/js/src/dive.js").split("function sourceOf(", 1)[1].split("\n    }\n", 1)[0]
    assert "other ? { card: other, img: other, same: false } : null" in source


def test_a_finished_game_says_so_with_its_own_light():
    """It was confetti, and a library for it."""
    charts, dive = _read("static/js/src/charts.js"), _read("static/js/src/dive.js")
    assert "flareGlass(" in charts and "Motion.curve(0, 9, 0," in charts and "LiquidMotion.reduced()" in charts
    assert "if (s.up && s.entered && speed0 < CALM) showFinished(true);" in dive
    assert not list((ROOT / "static/js/vendor").glob("confetti*"))


def test_its_bar_fills_as_it_grows():
    scale = _run("""
        const img = new El('', [130, 548, 52, 52]); img.src = '/img?u=cover&w=48'; img.parentElement = new El();
        const card = new El('card', [113, 536, 1235, 76], { img });
        const cover = new El('', [145, 144, 200, 200]), grid = new El('', [145, 144, 1171, 200]), wrap = new El(), fill = new El();
        cover.parentElement = wrap;
        const hero = new El('game-hero', [113, 112, 1235, 262], { '.game-hero-grid': grid, '.hero-image-wrap': wrap, '.hero-image': cover, '.meter > i': fill });
        const pose = Dive.model(new El(), card, hero);
        console.log(JSON.stringify([0, 0.2, 0.65, 1, 1.02].map((p) => { pose(p); return parseFloat(fill.style.scale); })));
    """)
    assert scale[:2] == [0, 0], "not before there is anything of the text to be seen"
    assert scale[2:] == pytest.approx([0.5, 1, 1.03], abs=0.01)


def test_its_text_is_at_rest_before_it_lies_there():
    """Chrome puts text at rest on whole pixels. All of it snapped as the copy gave way to the real row, by up to
    0.8 px, each word by another amount."""
    src = _read("static/js/src/dive.js")
    assert "s.near < 0.5, f = there ? 1 : field / s.face.size" in src and "willChange = there ? 'auto' : ''" in src
    assert "copy.style.transform = `scale(${own})`" in src, "shrunk as the row is, near the edge of the window"
    assert "off < 0.06" in src
    back = _read("static/js/src/nav.js").split("const parts = Dive.parts(main)", 1)[1].split("Dive.arrived();", 1)[0]
    assert "initEdgeScale();" in back and "__rowMutationQueue.splice(0)" in back, (
        "its size is settled before it is measured"
    )


def test_the_light_grows_with_a_card_that_has_none():
    """What is seen of a glow (glass-light.js washOf: smoothstep) must follow the panel, not jump."""
    shares = _run("""
        const img = new El('', [608, 208, 56, 56]); img.src = '/img?u=cover&w=96'; img.parentElement = new El();
        const row = new El('card', [130, 300, 1235, 69], { img }), cover = new El('', [145, 144, 200, 200]), grid = new El('', [145, 144, 1171, 200]), wrap = new El();
        cover.parentElement = wrap;
        const hero = new El('game-hero', [113, 112, 1235, 262], { '.game-hero-grid': grid, '.hero-image-wrap': wrap, '.hero-image': cover });
        const pose = Dive.model(new El(), row, hero), out = [];
        for (let n = 0; n <= 10; n++) { pose(n / 10); out.push(hero._lightShare); }
        console.log(JSON.stringify(out));
    """)
    seen = [s * s * (3 - 2 * s) for s in shares]
    assert seen == pytest.approx([n / 10 for n in range(11)], abs=0.01)


def test_the_page_left_for_a_game_is_kept_and_no_other():
    got = _run("""
        const out = [], row = new El();
        const leave = (to) => { main.kids.length = 0; main.kids.push(row); location.pathname = '/library'; Dive.leaving(to); swap(to); location.pathname = to; };
        leave('/game/1'); out.push(Dive.back('/library'), Dive.back('/library?q=halo'), Dive.back('/library?q=halo'));
        leave('/game/2'); Dive.forget(); out.push(Dive.back('/library?q=halo'));
        leave('/game/3'); swap('/friends'); out.push(Dive.back('/library?q=halo'));
        leave('/game/4'); swap('/game/4'); out.push(Dive.back('/library?q=halo'));
        console.log(JSON.stringify(out));
        process.exit(0);
    """)
    bare, back, again, forgotten, elsewhere, refreshed = got
    assert not bare and back and not again, "that very address, once"
    assert not forgotten and not elsewhere
    assert refreshed, "Refresh on the game's own page lost the way back"


def test_an_end_that_moves_does_not_move_what_flies():
    """Its card was measured pressed and under the pointer; back on the page it lies there at rest, a little smaller."""
    shown = "return (p) => { s.p = s.x = s.y = p; draw(s); };"
    reached = "return Object.assign((p) => { s.p = s.x = s.y = p; draw(s); }, { moved: () => glide(s, () => { s.c.at = placeOf(card, img); }) });"
    steps = _run(
        """
        const img = new El('', [608, 208, 177, 177]); img.src = '/img?u=cover&w=480'; img.parentElement = new El();
        const card = new El('card', [600, 200, 193, 260], { img });
        const cover = new El('', [145, 144, 200, 200]), grid = new El('', [145, 144, 1171, 200]), wrap = new El(); cover.parentElement = wrap;
        const hero = new El('game-hero', [113, 112, 1235, 262], { '.game-hero-grid': grid, '.hero-image-wrap': wrap, '.hero-image': cover });
        const pose = Dive.model(new El(), card, hero);
        pose(0.4);
        const before = hero._glassRect;
        card.box = [612, 190, 180, 244]; img.box = [620, 198, 164, 164];
        pose.moved();
        pose(0.4);
        const after = hero._glassRect;
        console.log(JSON.stringify([before, after].map((r) => [r.left, r.top, r.width, r.height])));
    """,
        (shown, reached),
    )
    assert steps[1] == pytest.approx(steps[0], abs=0.01)


def test_refreshed_numbers_reach_the_table_and_the_grid():
    # Both are on the page once the grid has been opened; only the hidden table's row got them.
    got = _run("""
        const part = (html) => ({ innerHTML: html }), row = part('old'), card = part('old');
        const holder = (el) => ({ querySelectorAll: () => [el] });
        main.querySelector = (s) => (s.startsWith('.game-row') ? holder(row) : holder(card));
        document.createDocumentFragment = () => Object.assign(new El(), { querySelector: main.querySelector });
        document.createElement = () => ({ content: { querySelector: () => holder(part('new')) } });
        globalThis.Sight = { every: (root, sel) => [root.querySelector(sel)] };
        const asked = [];
        globalThis.fetch = async (u) => { asked.push(u); return { ok: true, text: async () => '' }; };
        Dive.leaving('/game/1'); swap('/game/1');
        Dive.renew('1', 'A & B').then(() => { console.log(JSON.stringify([row.innerHTML, card.innerHTML, asked])); process.exit(0); });
    """)
    assert got == ["new", "new", ["/api/library/table?q=A%20%26%20B", "/api/library/grid?q=A%20%26%20B"]]


def test_a_game_belongs_to_the_tab_it_was_opened_from():
    nav = _read("static/js/src/nav.js")
    pick = nav[nav.index("function _navPathname") : nav.index("// Page entrance")]
    out = _run(
        pick
        + """
        const at = (path, state) => { Object.assign(location, { pathname: path, origin: 'http://x' }); globalThis.history = { state }; };
        const out = [];
        at('/achievements', null); out.push(_navActivePath('/game/1'));
        at('/game/1', { tab: '/achievements' }); out.push(_navActivePath('/game/1'), _navActivePath('/game/2'), _navActivePath('/library'));
        at('/game/1', null); out.push(_navActivePath('/game/1'));
        console.log(JSON.stringify(out));
    """
    )
    assert out == ["/achievements", "/achievements", "/achievements", "/library", "/library"]


def test_what_flies_moves_before_the_glass_is_drawn():
    shell = _read("templates/_shell_main_close.html")
    assert shell.index("movers.forEach(") < shell.index("window.__glassFrame(t)"), "the glass trailed 25px behind"
    assert "movers.size ||" in shell, "and the loop must not go to sleep under it"
    gpu = _read("static/js/glass-webgpu.js")
    assert "_jsMoving.forEach(function (el) { _markAnim(el, 1); });" in gpu, "a new list of panels stopped it"


def test_every_hidden_guess_is_a_real_one():
    """What holdHeights keeps the height of must be all that has a guessed one (content-visibility: auto)."""
    import re

    held = set(re.findall(r"\.[a-z-]+", re.search(r"GUESSED = '([^']+)'", _read("static/js/src/dive.js"))[1]))  # type: ignore[index]
    guessed = set()
    for name in ("library", "timeline", "achievements", "friends", "captures"):
        css = re.sub(r"/\*.*?\*/", "", _read(f"static/css/{name}.css"), flags=re.S)
        for rule in re.finditer(r"([^{}]+)\{[^{}]*content-visibility:\s*auto", css):
            guessed.update(re.findall(r"\.[a-z-]+", rule[1].strip().splitlines()[-1]))
    assert guessed == held


def test_the_icon_of_a_row_lands_without_a_hop():
    """It was where the glass is and where on it the cover is, two springs that end at different times: it swerved by up to
    30px and hopped by 3. And the last pixels went at a speed of their own: from 0.9px a frame it leapt by 1.6."""
    code = """
        const img = new El('', [160, 393, 52, 52]); img.src = '/img?u=cover&w=96'; img.parentElement = new El();
        const card = new El('game-row', [138, 383, 1235, 72], { img });
        const cover = new El('', [145, 144, 200, 200]), grid = new El('', [145, 144, 1171, 200]), wrap = new El();
        cover.parentElement = wrap;
        const hero = new El('game-hero', [113, 112, 1235, 262], { '.game-hero-grid': grid, '.hero-image-wrap': wrap, '.hero-image': cover });
        Dive.model(new El(), card, hero);
        const out = [];
        let now = 1000;
        for (const up of [true, false]) {
            __s.up = up;
            const seen = [];
            for (let i = 0; i < 60; i++) {
                __tick(__s, now += 1000 / 60);
                const r = hero._glassRect, b = hero._lightBox;      // where the cover's middle is
                seen.push([r.left + r.width * (b[0] + 0.5), r.top + r.height * (b[1] + 0.5)]);
            }
            out.push(seen);
        }
        console.log(JSON.stringify(out));
    """
    seen = _run(code, ("return (p) => {", "window.__s = s; window.__tick = tick; return (p) => {"))
    for way, frames in zip(("in", "back"), seen, strict=True):
        for axis in (0, 1):
            speed = [b[axis] - a[axis] for a, b in pairwise(frames)]
            # How far one frame falls out of line with the two beside it.
            hops = [abs(b - (a + c) / 2) for a, b, c in zip(speed, speed[1:], speed[2:], strict=False)]
            assert max(hops[7:]) < 0.5, (way, axis, "no hop", [round(h, 2) for h in hops])
            assert max(hops[20:]) < 0.2, (way, axis, "nor at the end", [round(h, 2) for h in hops[20:]])
            path = [f[axis] for f in frames]
            assert max(path) - min(path) < abs(path[-1] - path[0]) + 30, (way, axis, "it does not swerve")
            assert abs(frames[44][axis] - frames[-1][axis]) < 0.3, (way, axis, "at rest soon")


def test_the_way_back_aims_at_where_the_row_will_lie():
    """The page comes back 5% too large. Followed as it was seen, the place of a wide row's icon was 30px off and moving,
    and the icon was thrown aside in one frame."""
    js = _read("static/js/src/dive.js")
    assert "s.c.at = placeOf(s.c.card, s.c.img, true);" in js
    assert "const z = mine.zoom = lerp(z0, z1, e);" in js


def test_a_picture_and_the_light_at_its_edge_stay_one_size():
    """In the squeeze before it landed a cover was 3px smaller than its card, which carries the light at its edge
    (corners.css): with no picture under it, that was a white line above and below."""
    code = """
        const img = new El('', [600, 300, 98, 98]); img.src = '/img?u=cover&w=200'; img.parentElement = new El();
        const card = new El('tw-cover', [600, 300, 98, 98], { img });
        const cover = new El('', [145, 144, 200, 200]), grid = new El('', [145, 144, 1171, 200]), wrap = new El();
        cover.parentElement = wrap;
        const hero = new El('game-hero', [113, 112, 1235, 262], { '.game-hero-grid': grid, '.hero-image-wrap': wrap, '.hero-image': cover });
        Dive.model(new El(), card, hero);
        const out = [];
        let now = 1000;
        for (const up of [true, false]) {
            __s.up = up;
            for (let i = 0; i < 60; i++) { __tick(__s, now += 1000 / 60); const a = __pose(__s); if (!up) out.push([a.size, a.field]); }
        }
        console.log(JSON.stringify(out));
    """
    sizes = _run(
        code, ("return (p) => {", "window.__s = s; window.__tick = tick; window.__pose = pose; return (p) => {")
    )
    assert min(size for size, _ in sizes) < 96, "it does squeeze"
    assert all(abs(size - field) < 0.01 for size, field in sizes)
    # And in a card with more on it than its picture, what is scaled and hidden is the frame that has the light.
    frames = re.search(r"const FRAME = '([^']+)'", _read("static/js/src/dive.js"))[1].split(", ")
    lit = re.search(r"^:is\(([^\n]*)\)::after \{", _read("static/css/corners.css"), re.M)[1]
    lit = {re.match(r"\.[\w-]+", part)[0] for part in lit.split(", ")}
    assert lit - set(frames) == {".capture-thumb", ".hero-image-wrap", ".lightbox-crop"}, "these never fly in a card"


def test_a_game_opened_from_an_achievement_leaves_no_cover_beside_its_picture():
    # On the way back the panel is a moment narrower than the picture: that was squeezed to 36.5px of 39.8, and the
    # game's cover under it stood out at the side.
    src = (Path(__file__).resolve().parent.parent / "static/js/src/dive.js").read_text(encoding="utf-8")
    face = src.split("function faceOf(c) {", 1)[1].split("\n    }\n", 1)[0]
    assert "width: px(w), maxWidth: 'none'" in face
    assert "if (!c.same) s.wrap.style.opacity = seen === 1 ? 0 : 1;" in src, "and it is not there under another picture"
