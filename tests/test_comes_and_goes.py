"""What tabs, views, first loads and scrolling bring in and send off: one movement (animations.js), run in Node."""

import re

from tests.test_motion import ROOT, _read, _run

STUBS = """
    globalThis.innerWidth = 1500; globalThis.innerHeight = 800; globalThis.scrollY = 0;
    let now = 1000;
    globalThis.document = { timeline: { get currentTime() { return now; } } };
    globalThis.performance = { now: () => now };
    const Hover = { stop() {} }, LiquidMotion = { reduced: () => false };
    class El {
        constructor(left, top, width = 200, height = 100) { Object.assign(this, { left, top, width, height, moves: [], parentElement: null, style: {} }); }
        getBoundingClientRect() { return { left: this.left, top: this.top, width: this.width, height: this.height, right: this.left + this.width, bottom: this.top + this.height }; }
        closest() { return null; }
        animate(q, how) { const frames = q.transform?.map((transform) => ({ transform })), a = { frames, held: q.outlineOffset, how, startTime: now, ready: { then: (f) => f() }, cancel() { this.gone = true; } }; if (frames) this.moves.push(a); return a; }
    }
    const last = (el) => el.moves.at(-1), place = (s) => s.match(/-?[\\d.]+/g).map(Number);
"""


def _moved(code: str):
    src = _read("static/js/src/animations.js")
    part = (
        src.split("// ─── All that comes in and goes out", 1)[1]
        .split("\n", 1)[1]
        .split("// What of a page or a view", 1)[0]
    )
    return _run(STUBS + part + code)


def test_one_by_one_by_where_it_lies():
    got = _moved("""
        const at = [[100, 100], [600, 100], [1200, 100], [100, 500], [600, 500]], waits = (dir) => {
            const els = at.map(([x, y]) => new El(x, y)); _allComeIn(els, dir, 0, 0, { top: 64 }); return els.map((e) => last(e).how.delay); };
        const mixed = [new El(600, 100, 500, 300), new El(600, 100, 60, 20)]; _allComeIn(mixed, 1, 0, 0, { top: 64 });
        say({ right: waits(1), left: waits(-1), below: waits(0), mixed: mixed.map((e) => last(e).how) });
    """)
    right, left = got["right"], got["left"]
    assert right[0] < right[1] < right[2] and right[0] < right[3] < right[4], "along the row, and down the page"
    assert left[0] > left[1] > left[2], "from the left it is the other way round"
    assert len(set(got["below"])) == 5, "no two at once from below either"
    assert got["mixed"][0] == got["mixed"][1], "a button and a large card in one place set off and swing as one"


def test_further_away_is_stronger_and_still_ends_in_place():
    got = _moved("""
        const el = (far) => { const e = new El(0, 64); _allComeIn([e], 1, far, 0, { top: 64 }); return last(e); };
        say([0, 1].map((far) => { const a = el(far); return [place(a.frames[0].transform), place(a.frames[1].transform), Math.max(...a.how.easing.slice(7, -1).split(',').map(Number))]; }));
    """)
    (near, end, over), (far, end_far, over_far) = got
    assert end == end_far == [0, 0, 1]
    assert far[0] > near[0] > 0 and far[2] < near[2] < 1
    assert 1 < over < over_far < 1.35, "past its place, but not by much"


def test_a_page_that_is_still_coming_turns_without_a_jump():
    # Half-shown cards vanished, stood still for two frames, or shot off the other way.
    got = _moved("""
        const e = new El(300, 300); _allComeIn([e], 1, 1, 0, { top: 300 });
        const was = _moving.get(e); now += 160;
        const at = _where(was, _SHOWN), seen = _seen(was, _SHOWN);
        _allGoOut([e], -1, 0);
        const turn = _moving.get(e), f = turn.anim.frames.map((q) => place(q.transform)), after = _where(turn, _SHOWN + 1000 / 60);
        say({ at, seen, first: f[0], step: (f[1][0] - f[0][0]) * 60, from: turn.dims[0], start: turn.anim.startTime - now, cancelled: was.anim.gone, second: f[1], after, shown: _SHOWN });
    """)
    at = got["at"]
    assert abs(got["first"][0] - at["x"]) < 0.02 and abs(got["first"][2] - at["z"]) < 0.001, "from where it is"
    assert abs(got["step"] - at["vx"]) < 0.25 * abs(at["vx"]), "as fast as it is"
    assert 0 < got["seen"] < 1 and got["from"] == got["seen"], "as faint as it is"
    assert got["start"] == got["shown"] and got["cancelled"], "at once, and one motion only"
    assert abs(got["second"][0] - got["after"]["x"]) < 0.05, "what is worked out is what is shown"


def test_the_glass_is_where_its_panel_is():
    # The renderer works the place out instead of asking the page for it in every frame.
    got = _moved("""
        const e = new El(300, 300); _allComeIn([e], 1, 0, 0, { top: 300 });
        const m = _moving.get(e), curve = m.anim.how.easing.slice(7, -1).split(',').map(Number), out = [];
        // Asked first as it begins: the page has it 110px aside then, and smaller.
        const s = m.from; Object.assign(e, { left: 300 + s.x + 100 * (1 - s.z), top: 300 + 50 * (1 - s.z), width: 200 * s.z, height: 100 * s.z });
        for (const i of [0, 4, 9, 20]) {
            now = 1000 + m.wait + i / (curve.length - 1) * m.anim.how.duration;
            const g = glassPoseOf(e), x = m.from.x * (1 - curve[i]);
            out.push([g.left + g.width / 2 - 400, x, g.o]);
        }
        now += 5000; const rest = glassPoseOf(e); out.push([rest.left, rest.width, rest.o]); say(out);
    """)
    for shown, x, _ in got[:-1]:
        assert abs(shown - x) < 0.6, got
    assert [round(v, 1) for v in got[-1]] == [300, 200, 1] and got[0][2] == 0


def test_moving_glass_uses_the_scroll_of_the_frame_and_a_past_page_stays_put():
    got = _moved("""
        const moving = new El(300, 240), held = new El(300, 240);
        held.closest = (s) => s === '.page-past' ? held : null;
        _allComeIn([moving, held], 1, 0, 0, { top: 240 });
        Object.defineProperty(globalThis, 'scrollY', { get() { throw Error('forced a layout'); } });
        const dy = (el) => {
            const start = glassPoseOf(el, 17.6).top;
            return glassPoseOf(el, 42.4).top - start;
        };
        say([dy(moving), dy(held)]);
    """)
    assert round(got[0], 2) == -24.8 and got[1] == 0


def test_words_and_glass_go_by_one_clock():
    # Chrome's compositor had the words a frame ahead of the glass, up to 9px, whenever the page was at work.
    got = _moved("""
        const e = new El(300, 300); _allComeIn([e], 1, 0, 0, { top: 300 });
        const by = [!!last(e).held, !!_moving.get(e).fade, e.style.willChange]; _allGoOut([e], 1, 0); by.push(!!last(e).held, e.style.willChange); _settle(e); say([...by, e.style.willChange]);
    """)
    assert got == [True, True, "transform", True, "transform", ""]
    src = _read("static/js/src/animations.js")
    assert "{ opacity: [o0, o1], ..._WITH_PAGE }" in src and src.count("..._WITH_PAGE") == 3


def test_there_is_only_this_one():
    # Classes with a starting place each, a timer for every card, another curve: they were tuned apart and came in as a crowd.
    old = r"tab-enter|tab-exit|--dir-x|--exit-x|--slide-distance|TabEnterClass|enterFrom\("
    for f in [
        *(ROOT / "static/js/src").glob("*.js"),
        *(ROOT / "static/js").glob("glass-*.js"),
        *(ROOT / "static/css").glob("*.css"),
    ]:
        if f.name != "bundle.css":
            assert not re.search(old, f.read_text(encoding="utf-8")), f.name
    library = _read("static/js/src/library.js")
    assert not re.search(r"setTimeout\([^;]*animate-in", library), "a filter's cards too"
    # Every filter's: the table's rows, achievements, Timeline and captures were all there at once.
    swap = re.sub(r"//.*", "", library.split("document.body.addEventListener('htmx:afterSwap'", 1)[1])
    assert "updateGlassPanelsNow()" in library.split("function _filteredIn(", 1)[1].split("\n}", 1)[0], "no empty glass"
    assert library.count("_filteredIn(") == 4 and "initScrollAnimations(" not in swap
    assert "_enterWithin = Dive.busy ? 120 : 0;" in _read("static/js/src/nav.js"), (
        "one that found nothing leaves nothing"
    )


def test_the_same_tab_again_does_nothing():
    same = _read("static/js/src/nav.js").split("if (toPath === location.pathname) {", 1)[1].split("return;", 1)[0]
    assert not re.search(r"_allComeIn|_reinitMain|initScrollAnimations|scrollTo", same)


def test_the_old_page_stays_until_it_has_faded():
    # Cleared by a timer, a late frame cut it off half visible. And whoever holds on to <main> hears of the new one.
    nav = _read("static/js/src/nav.js")
    keep = nav.split("function _keepLeaving(main) {", 1)[1].split("\n}", 1)[0]
    assert "fade.finished" in keep and "main.remove();" in keep and "setTimeout" not in keep
    assert "new CustomEvent('newmain'" in keep and "onNewMain(" in _read("static/js/src/sight.js")
    gpu = _read("static/js/glass-webgpu.js")
    assert "addEventListener('newmain'" in gpu
    assert "if (waits && !_jsMoving.size &&" in gpu, "its glass goes with it while the new page is put in"


def test_show_all_opens_in_place_and_show_less_leaves_no_hole():
    css, js = _read("static/css/captures.css"), _read("static/js/src/captures.js")
    grid = css.split("\n.captures-preview-grid {", 1)[1].split("}", 1)[0]
    # Less high than its rows while it opens: they shared what there was, and the pictures lay on top of each other.
    assert "grid-auto-rows: max-content;" in grid and "position: relative;" in grid
    assert "position: absolute;" in css.split("\n.captures-more-end {", 1)[1].split("}", 1)[0], "no row, no jolt"
    less = js.split("function collapseCaptureGame(", 1)[1].split("\n}\n", 1)[0]
    assert "--dur-normal" not in less and "}, ms);" in less, "half a second of nothing"
    assert "_risesIn(el, -1" in js.split("function _finishCollapse(", 1)[1].split("\n}\n", 1)[0], (
        "what comes into sight"
    )


def test_what_lies_in_a_panel_that_comes_in_comes_with_it():
    # The wall's title had a movement of its own, 22px into its first covers.
    apply = _read("static/js/src/animations.js").split("function _applyReveal(", 1)[1].split("\n}\n", 1)[0]
    assert "_moving.has(on)" in apply and "if (!on) _risesIn(el" in apply


def test_show_less_moves_nothing_that_stays_in_sight():
    # With two rows the button was held under the pointer, and the title and the first row jumped down by the second.
    less = _read("static/js/src/captures.js").split("function collapseCaptureGame(", 1)[1].split("\n}\n", 1)[0]
    assert "const folds = cards[0].getBoundingClientRect().bottom > _PAGE_TOP;" in less
    assert "const fromTop = btn && !folds ?" in less and "if (folds) Unfold.slide(grid" in less
    assert "folds ? null : there" in less, "what rides up has a movement already"


def test_the_glass_is_where_the_page_is():
    """Lenis takes the end of the page for a whole number. At 2137.6 each turn of the wheel took it on to 2138, the glass
    with it, and the last panel kept changing its height."""
    gpu = _read("static/js/glass-webgpu.js")
    assert gpu.count("lenis.scroll") == 0, "one place says where the page is"
    fn = "function pageAt() {" + gpu.split("function pageAt() {", 1)[1].split("\n    }", 1)[0] + "}"
    got = _run(f"""
        globalThis.window = globalThis; globalThis.devicePixelRatio = 1.25;
        {fn}
        const at = (scroll, limit, y) => {{ globalThis.lenis = {{ scroll, limit }}; globalThis.scrollY = y; return pageAt(); }};
        const out = [at(700.93, 2138, 'not asked'), at(2137.9, 2138, 2137.6), at(2138, 2138, 2137.6), at(2130, 2130, 2130.4)];
        delete globalThis.lenis; globalThis.scrollY = 5; out.push(pageAt());
        console.log(JSON.stringify(out));
    """)
    assert got == [700.8, 2137.6, 2137.6, 2130.4, 5]
