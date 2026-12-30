"""Rows of the library come and go at the edges of the window (initEdgeScale): the real rule, run in Node."""

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent

# 200 rows of 70px, 300px down the page, in a window of 900. Their place never has a slide in it.
PAGE = """
let _cachedNavH = 56, _cachedTheadH = 35, _scrollRevealTopExit = 151, fast = false;
const ROW_REENTER_MS = 340, ROW_EXIT_MS = 240, _scrollingFast = () => fast, _getMain = () => null, heard = {};
globalThis.window = globalThis;
Object.assign(globalThis, { innerHeight: 900, scrollY: 0, __rowMutationQueue: [], ResizeObserver: class { observe() {} disconnect() {} } });
window.addEventListener = (t, f) => { heard[t] = f; };
window.removeEventListener = () => {};
const list = { offsetTop: 300, offsetParent: null, isConnected: true };
const row = (i) => { const has = new Set(['game-row']); return { i, has, offsetTop: i * 70, offsetHeight: 70, offsetParent: list, dataset: { revealed: '1' }, style: { setProperty() {} },
    classList: { contains: (c) => has.has(c), toggle: (c, on) => (on ? has.add(c) : has.delete(c)), remove: (...c) => c.forEach((x) => has.delete(x)) } }; };
const rows = Array.from({ length: 200 }, (_, i) => row(i));
rows.forEach((r, i) => { r.nextElementSibling = rows[i + 1]; });
// As in the page: the first child is not rendered, and has no place.
const helper = { offsetTop: 0, offsetHeight: 0, offsetParent: null, classList: { contains: () => false } };
Object.assign(list, { children: [helper, ...rows], querySelector: () => rows[0] });
globalThis.Sight = { now() {}, laid: (l) => l.children };        // none is put away (test_sight.py)
globalThis.document = { getElementById: (id) => (id === 'game-table-body' ? list : { style: {} }) };
const frame = () => __rowMutationQueue.splice(0).forEach((f) => f());
const to = (y) => { scrollY = y; heard.scroll(); frame(); };
const shown = () => rows.filter((r) => r.has.has('animate-in')).map((r) => r.i);
// Those with a place well inside the window that are not there, and those far outside it that are.
const wrong = () => rows.filter((r) => { const top = 300 + r.offsetTop - scrollY, bottom = top + 70, on = r.has.has('animate-in');
    return (bottom > 151 && top < 840 && !on) || ((bottom < -450 || top > 1350) && on); }).map((r) => r.i);
"""


def _run(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    js = (ROOT / "static/js/src/animations.js").read_text(encoding="utf-8").replace("\r\n", "\n")
    rule = (
        "let _edgeScaleCleanup = null;" + js.split("let _edgeScaleCleanup = null;", 1)[1].split("\n}\n", 1)[0] + "\n}\n"
    )
    out = subprocess.run(
        [node, "-"], input=PAGE + rule + code, capture_output=True, encoding="utf-8", check=True, timeout=20
    )
    return json.loads(out.stdout)


def test_no_row_is_missing_however_the_page_moves():
    """Two observers used to tell, once and late: after a jump, or on the way to the top, rows stayed away."""
    wrong = _run("""
        initEdgeScale(); frame();
        const bad = [];
        let seed = 7; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
        for (let i = 0; i < 3000; i++) {
            const far = rnd() < .1, y = far ? rnd() * 13000 : scrollY + (rnd() - .5) * 400;
            to(Math.max(0, Math.min(13000, y)));
            if (wrong().length) bad.push([i, Math.round(scrollY), wrong()]);
        }
        console.log(JSON.stringify(bad.slice(0, 3)));
    """)
    assert wrong == []


def test_a_row_comes_and_goes_at_the_edges():
    out = _run("""
        initEdgeScale(); frame(); to(2000); to(2000);
        const last = shown().at(-1), first = shown()[0], out = [];
        to(2060); out.push(shown().at(-1) > last, shown()[0] > first);          // down: in below, out above
        const down = rows[shown()[0] - 1];
        out.push(down.style.transitionDuration, down.has.has('reveal-top'));    // it leaves quickly, upwards
        fast = true; to(2400); out.push(rows[shown().at(-1)].style.transitionDuration);
        console.log(JSON.stringify(out));
    """)
    assert out == [True, True, "240ms", True, "0ms"]


def test_a_row_comes_in_once_however_the_scroll_slows_down():
    """Looking ahead by the speed, a row at the edge came, went and came again as the speed fell."""
    flips = _run("""
        initEdgeScale(); frame();
        let most = 0;
        for (const way of [-1, 1]) for (let from = 3000; from < 3070; from += 3) {
            to(from + 40 * way); to(from);
            const was = new Map(rows.map((r) => [r, r.has.has('animate-in')])), n = new Map();
            for (let v = 60, y = from, late = 1; v > .2; v *= .82, late = 1.3 - late) {      // frames are uneven
                y += way * v * late; to(y);
                for (const r of rows) { const on = r.has.has('animate-in'); if (on !== was.get(r)) { was.set(r, on); n.set(r, (n.get(r) || 0) + 1); } }
            }
            most = Math.max(most, ...n.values());
        }
        console.log(JSON.stringify(most));
    """)
    assert flips == 1


def test_the_first_cascade_is_left_alone():
    assert (
        _run("""
        rows.forEach((r) => { r.dataset = {}; });
        initEdgeScale(); frame();
        console.log(JSON.stringify(shown()));
    """)
        == []
    ), "a row that has not had its turn waits for it"


def test_a_row_keeps_its_pixels_while_its_size_changes():
    """Chrome drew every row near the edge anew at each step of the scroll: 750 to 820ms of drawing in one, now under 200.
    Kept for ever, its text would be soft."""
    moving, others, rest = _run("""
        const later = []; globalThis.setTimeout = (f) => later.push(f); globalThis.clearTimeout = () => { later.length = 0; };
        let clock = 0; globalThis.performance = { now: () => clock };
        initEdgeScale(); frame();
        const kept = () => rows.filter((r) => r.style.willChange).map((r) => r.i);
        to(2000); clock = 100; to(2040); const coming = kept();
        clock = 3000; to(2080); to(2120); const moving = kept();
        clock = 6000; to(9000); const others = kept().filter((i) => moving.includes(i));
        later.splice(0).forEach((f) => f());
        console.log(JSON.stringify([[coming, moving], others, kept()]));
    """)
    assert moving[0] == [], "one that still comes in is small: it would go on with those pixels"
    assert 2 <= len(moving[1]) < 30 and others == [] and rest == []


def test_a_rows_size_and_its_entrance_keep_apart():
    """Its size follows the scroll, its entrance takes its own time. Both on `transform`, each step of the scroll started
    the entrance over; the entrance on custom properties, the page restyled every row in every frame."""
    css = (ROOT / "static/css/animations.css").read_text(encoding="utf-8").replace("\r\n", "\n")
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    assert ".scroll-ready .game-row { scale: var(--edge-scale); }" in css
    for rule in re.findall(r"[^{}]*\{[^{}]*\}", css):
        assert "transform" not in rule or "--edge-scale" not in rule, rule
        assert not re.search(r"transition[^;]*--(row|edge)-", rule), rule
    assert "@property --row-" not in css
    # An older rule set the place it leaves to as a row left at the top, and threw it 48px up at once.
    assert not re.search(r"(?<!\.game-row)\.anim-blur-rise\.reveal-top", css)


def test_a_press_stops_the_glide_and_so_does_a_new_page():
    """The row slid away between press and release: four clicks of five opened nothing. And in the new page the old
    glide went on: the panel flew 110px too high and back."""
    shell = (ROOT / "templates/_shell_main_close.html").read_text(encoding="utf-8")
    assert "window.lenis.internalReset()" in shell and "closest('main, .hover-shield')) window.haltScroll();" in shell
    assert "internalReset(){this.isLocked=!1,this.isScrolling=!1," in (
        ROOT / "static/js/vendor/lenis.min.js"
    ).read_text(encoding="utf-8")
    nav = (ROOT / "static/js/src/nav.js").read_text(encoding="utf-8").replace("\r\n", "\n")
    assert nav.count("haltScroll();") == 3
    dive = (ROOT / "static/js/src/dive.js").read_text(encoding="utf-8")
    assert "haltScroll();" in dive.split("function leaving(path) {", 1)[1].split("left = {", 1)[0]


def test_nobody_asks_a_class_that_is_never_there():
    """Lenis's class names are frozen (_shell_main_close.html). What asked <html> for them never heard of a scroll."""
    for f in [*(ROOT / "static/js/src").glob("*.js"), *(ROOT / "static/js").glob("glass-*.js")]:
        assert "lenis-scrolling" not in f.read_text(encoding="utf-8"), f.name


def test_a_row_that_leaves_starts_gently():
    # On the entrance's curves two thirds of it were gone after 66ms: at the top it looked cut off. It has happened twice.
    css = (Path(__file__).resolve().parent.parent / "static/css/animations.css").read_text(encoding="utf-8")
    rule = css.split(".scroll-ready .game-row.anim-blur-rise:not(.animate-in) {", 1)[1].split("}", 1)[0]
    assert "transition-timing-function: cubic-bezier(0.4, 0, 0.6, 1);" in rule


def test_the_last_row_in_the_window_waits_for_its_turn():
    # Asked where it is drawn while it waits, 40px lower, it was outside, and came in at once by the rule for scrolling.
    src = (ROOT / "static/js/src/animations.js").read_text(encoding="utf-8")
    assert "const top = isGameRow ? _layoutTop(el) : rect.top;" in src


def test_rows_come_in_at_the_size_they_keep():
    # Their size near the edge was set 680ms after the page: on its way in the last row jumped 11px inwards.
    src = ROOT / "static/js/src"
    enter = (src / "nav.js").read_text(encoding="utf-8").split("function _enterMain(main) {", 1)[1].split("\n}", 1)[0]
    assert "initScrollAnimations(main, true);\n    initEdgeScale();" in enter.replace("\r\n", "\n")
    load = (src / "init.js").read_text(encoding="utf-8").replace("\r\n", "\n")
    assert "initScrollAnimations();\n        initEdgeScale();" in load and load.count("initEdgeScale();") == 1
