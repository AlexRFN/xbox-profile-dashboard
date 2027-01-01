"""Only what can be seen is rendered (sight.js): the real thing, run in Node on a page that lays itself out."""

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "static/js/src"

# A list of cards in rows, `cols` beside each other and `gap` apart, in a window 800px high. Whole
# pixels for offsetTop, as in a browser, and fractions for the rectangles.
PAGE = """
globalThis.takeAllRest = () => {};
globalThis.window = globalThis;
globalThis.innerHeight = 800;
globalThis.scrollY = 0;
const queue = window.__rowMutationQueue = [], on = {}, observed = [];
let frames = [], swapped, left, resized, grown, asked = 0;
const dropped = [], glass = [];
const frame = () => { const due = [...frames.splice(0), ...queue.splice(0)]; due.forEach((f) => f()); queue.splice(0).forEach((f) => f()); };
const settle = () => { for (let i = 0; i < 400; i++) frame(); };
Object.assign(globalThis, { addEventListener: (k, f) => { on[k] = f; }, requestAnimationFrame: (f) => frames.push(f), pageMoves: () => moving, _REVEAL_FAST_SCROLL_V: 50, _scrollSpeed: () => (flying ? 99 : 0), setTimeout: (f) => { waiting = f; }, clearTimeout() {},
    onSwapBatch: (f) => { swapped = f; }, onPageLeave: (f) => { left = f; }, ANIM_SEL: '.anim-pop',
    _appendRevealObserver: () => ({ observe: (el) => observed.push(el) }), ResizeObserver: class { constructor(f) { resized = f; this.f = f; } observe(el) { if (el === list) grown = this.f; } unobserve() {} disconnect() {} },
    unwatchReveal: (el) => dropped.push(el), watchBlurhash() {}, glassSight: (items, on) => glass.push([items, on]), Dive: { holdHeights() {} } });
let moving = false, flying = false, waiting;
class El {
    constructor(cls = '', h = 0) { this.names = new Set(cls.split(' ')); this.h = h; this.kids = []; this.style = {}; this.dataset = {}; this.tagName = 'DIV'; const n = this.names;
        this.classList = { add: (c) => n.add(c), remove: (c) => n.delete(c), contains: (c) => n.has(c) }; }
    set className(c) { this.names.clear(); c.split(' ').forEach((k) => this.names.add(k)); }
    setAttribute() {} querySelectorAll() { return []; } querySelector() { return null; } get parentNode() { return this.parent || null; }
    matches(s) { return this.names.has(s.slice(1)); }
    closest(s) { return this.matches(s) ? this : this.parent ? this.parent.closest(s) : null; }
    contains(el) { return !!el && (el === this || this.contains(el.parent)); }
    get isConnected() { return this === main || !!this.parent && this.parent.isConnected; }
    get children() { return this.kids; } get childElementCount() { return this.kids.length; }
    get firstElementChild() { return this.kids[0]; } get lastElementChild() { return this.kids.at(-1); }
    get nextElementSibling() { return this.parent.kids[this.parent.kids.indexOf(this) + 1]; }
    get previousElementSibling() { return this.parent.kids[this.parent.kids.indexOf(this) - 1]; }
    before(el) { el.parent = this.parent; this.parent.kids.splice(this.parent.kids.indexOf(this), 0, el); }
    remove() { this.parent.kids.splice(this.parent.kids.indexOf(this), 1); this.parent = null; }
    replaceWith(...els) { const p = this.parent; p.kids.splice(p.kids.indexOf(this), 1, ...els); for (const el of els) el.parent = p; this.parent = null; }
    get y() {
        if (!this.parent) return null;
        const { kids, cols, gap } = this.parent; let y = 0, col = 0, h = 0;
        for (const k of kids) {
            if (k.names.has('put-away')) { if (k === this) return null; continue; }
            const wide = k.names.has('sight-room'), own = wide ? parseFloat(k.style.height) : k.h;
            if (col && (wide || col === cols)) { y += h + gap; col = 0; h = 0; }
            if (k === this) return y;
            h = Math.max(h, own); col = wide ? cols : col + 1;
        }
    }
    get offsetTop() { return Math.round(this.y ?? 0); }
    get offsetHeight() { return this.y === null ? 0 : Math.round(this.h); }
    get offsetWidth() { return this.parent && this.parent.cols ? (this.y === null ? 0 : 100) : this.wide; }
    getBoundingClientRect() {
        asked++;
        if (this === list) return { top: 300 - scrollY };
        const y = this.y, h = this.names.has('sight-room') ? parseFloat(this.style.height) : this.h;
        return y === null ? { top: 0, bottom: 0, height: 0 } : { top: 300 - scrollY + y + (this.slide || 0), bottom: 300 - scrollY + y + h + (this.slide || 0), height: h };
    }
}
globalThis.onNewMain = (f) => f(main);
const main = new El(), list = new El('ach-grid'), cards = [];
list.parent = main; list.wide = 1000; list.cols = 3; list.gap = 12;
main.querySelectorAll = (s) => s === '.ach-grid' ? [list] : [];
globalThis.document = { body: new El(), activeElement: null, addEventListener: (k, f) => { on[k] = f; }, getElementById: () => main, createElement: () => new El(), };
document.body.contains = () => true; document.contains = () => true;
const add = (n) => { for (; n; n--) { const c = new El('ach-grid-card anim-pop animate-in', 106.77); c.parent = list; list.kids.push(c); cards.push(c); } };
const there = () => cards.flatMap((c, i) => c.offsetWidth ? [i] : []);
const rooms = () => list.kids.filter((k) => k.names.has('sight-room'));
const to = (y) => { scrollY = y; on.scroll(); };
"""


def _run(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    js = (SRC / "sight.js").read_text(encoding="utf-8")
    out = subprocess.run(
        [node, "-"],
        input=f"{PAGE}{js}\non.DOMContentLoaded();\n{code}",
        capture_output=True,
        encoding="utf-8",
        timeout=20,
    )
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def test_however_long_the_list_only_what_is_near_is_rendered():
    got = _run("""
        const out = [];
        for (const n of [600, 1200, 2400]) {
            add(n - cards.length); swapped(); to(cards.length / 3 * 118.77 / 2); settle();
            const t = there(); out.push([t.length, t[0] * 118.77 / 3 + 300 - scrollY, (t.findLast((i, k) => i - t[k - 1] < 2)) * 118.77 / 3 + 300 - scrollY]);
        }
        console.log(JSON.stringify(out));
    """)
    counts = [n for n, _, _ in got]
    assert max(counts) < 170 and max(counts) - min(counts) < 45, "a longer list renders no more"
    for _, first, last in got:
        assert first < -800 and last > 1600, "a screen more on either side"


def test_nothing_moves_as_cards_go_and_come():
    # 106.77px high: whole pixels would add up to a jump of the page.
    got = _run("""
        add(900);
        const before = cards.map((c) => c.y);
        let off = 0;
        for (const y of [0, 9000, 30000, 14000, 200]) {
            to(y); settle();
            cards.forEach((c, i) => { off = Math.max(off, Math.abs(Sight.rect(c).top - (300 - scrollY + before[i]))); });
        }
        const away = cards.length - there().length;
        Sight.all(document);
        console.log(JSON.stringify([off, away, rooms().length, Math.max(...cards.map((c, i) => Math.abs(c.y - before[i])))]));
    """)
    assert got[0] < 0.1 and got[1] > 600, "and one that is away can be asked where it would be"
    assert got[2] == 0 and got[3] < 0.001


def test_a_jump_finds_its_cards_in_the_same_frame():
    got = _run("""
        add(900); swapped(); settle();
        const out = [];
        for (const y of [30000, 0, 18000]) {
            to(y); frame();
            out.push(rooms().filter((r) => { const b = r.getBoundingClientRect(); return b.bottom > 0 && b.top < innerHeight; }).length);
        }
        // While the page moves nothing is put away: the browser has to lay it out for that. It goes once it is still.
        settle(); moving = true; to(20000); settle(); let n = there().length; to(23000); settle(); const kept = there().length > n;
        n = there().length; moving = false; waiting(); settle(); const went = there().length < n;
        // Unless it goes on for ever: then one by one, and it ends somewhere.
        moving = true; for (let y = 0; y < 34000; y += 200) { to(y); frame(); }
        const most = there().length;
        // What comes back and is not needed soon comes one part a frame, the nearest first.
        moving = false; waiting(); settle(); moving = true; const steps = [];
        for (let y = 33800, m = there().length; y > 32000; y -= 200) { to(y); frame(); steps.push(there().length - m); m = there().length; }
        console.log(JSON.stringify([out, kept, went, most, Math.max(...steps)]));
    """)
    assert got[:3] == [[0, 0, 0], True, True]
    assert got[3] <= 63 * 9 and got[4] <= 9


def test_new_cards_join_and_the_last_row_stays_open():
    # 602 cards: the last row has two, and the next batch fills it up.
    got = _run("""
        add(602); swapped(); to(0); settle(); const tail = there().at(-1);
        add(100); swapped(); settle();
        const before = cards.length, y = Sight.rect(cards[602]).top - Sight.rect(cards[601]).top;
        Sight.all(document);
        console.log(JSON.stringify([tail, y, cards[602].y - cards[601].y]));
    """)
    assert got[0] == 601 and abs(got[1]) < 0.1 and got[2] == 0


def test_a_list_with_more_waiting_at_its_end_is_looked_after_too():
    """The <template> (infinite.js) stays the last child: cards put before it were never counted, and never went."""
    got = _run("""
        const tpl = new El(); tpl.localName = 'template'; tpl.parent = list; tpl.names.add('put-away');
        add(100); list.kids.push(tpl); swapped(); settle();
        for (let i = 0; i < 6; i++) { list.kids.pop(); add(100); list.kids.push(tpl); swapped(); settle(); }
        console.log(JSON.stringify(there().length));
    """)
    assert got < 200


def test_whoever_needs_a_card_gets_it():
    got = _run("""
        add(900); swapped(); settle();
        const far = cards[700], away = !far.offsetWidth; Sight.show(far); const shown = !!far.offsetWidth;
        settle(); document.activeElement = cards[600]; Sight.show(cards[600]); to(1); settle(); const focused = !!cards[600].offsetWidth;
        document.activeElement = null;
        // Not seen yet: its entrance is still to come, and somebody has to look out for it.
        to(0); settle(); cards[800].classList.remove('animate-in'); observed.length = 0; Sight.show(cards[800]);
        const waits = observed.length === 1 && observed[0] === cards[800];
        // Another width, other rows. The other view, and the browser's own search: all of it.
        settle(); list.wide = 700; list.cols = 2; on.resize(); settle(); const again = there().length;
        on.keydown({ key: 'f', ctrlKey: true }); settle(); const search = there().length;
        left(); settle(); swapped(); settle(); const next = there().length;
        list.wide = 0; glass.length = 0; to(5); settle(); const hidden = glass.length; list.wide = 700; to(6); settle();
        console.log(JSON.stringify({ away, shown, focused, waits, again: again < 200, search, next: next < 200, hidden, whole: Math.max(...rooms().map((r) => parseFloat(r.style.height))) < 400 }));
    """)
    assert got == {
        "away": True,
        "shown": True,
        "focused": True,
        "waits": True,
        "again": True,
        "search": 900,
        "next": True,
        "hidden": 0,
        "whole": True,
    }


def test_heatmap_follows_only_the_dates_that_changed():
    src = (SRC / "timeline.js").read_text(encoding="utf-8")
    follow = src[src.index("let _tlHead") : src.index("const _askWhere")]
    got = _run(
        follow
        + """
        const days = [5,4,3,2,1].map(n => ({ firstElementChild: {dateTime:'2026-01-0'+n} }));
        let calls = 0, reads = 0;
        function makeGrid() {
            const cells = [1,4,3,5,2].map(n => ({
                dataset: {get date(){ reads++; return '2026-01-0'+n; }},
                classList: { active: true, toggle(k,v){ calls++; this.active=v; } }
            }));
            return {querySelectorAll: () => cells, marked: () => cells.map(c => +c.classList.active)};
        }
        let grid = makeGrid();
        document.getElementById = id => id === 'heatmap-grid' ? grid : {querySelectorAll: () => days};
        document.querySelectorAll = () => [];
        Sight.rect = d => ({top:130+320*days.indexOf(d)-scrollY, bottom:450+320*days.indexOf(d)-scrollY});
        function visit(y) {
            scrollY = y; calls = reads = 0;
            _followTimeline(true);
            return [grid.marked(), calls, reads];
        }
        const results = [visit(0), visit(340), visit(340), visit(980), visit(0)];
        grid = makeGrid();
        results.push(visit(0)); left();
        console.log(JSON.stringify([results, _here.grid, _here.cells]));
    """
    )
    results, grid, cells = got
    first = [0, 1, 0, 1, 0]
    assert results[0][0] == results[-1][0] == first
    assert results[1:5] == [
        [[0, 1, 1, 0, 1], 3, 0],
        [[0, 1, 1, 0, 1], 0, 0],
        [[1, 0, 0, 0, 1], 3, 0],
        [first, 4, 0],
    ]
    assert grid is cells is None


def test_a_page_that_is_still_put_in_is_asked_again():
    # Without sizes no day was in sight, and the card told about the month of the last one in the list for a second.
    src = (SRC / "timeline.js").read_text(encoding="utf-8")
    follow = src[src.index("let _tlHead") : src.index("const _askWhere")]
    got = _run(
        follow
        + """
        let size = 0, again = 0; const told = [];
        const days = [12, 11, 10].map((m) => ({ firstElementChild: { dateTime: `2026-${m}-01` }, closest: () => m }));
        globalThis._askWhere = () => { again++; }; globalThis._showMonth = (m) => told.push(m);
        globalThis.setTimeout = (f) => f(); globalThis.clearTimeout = () => {};
        document.getElementById = (id) => id === 'timeline' ? { querySelectorAll: () => days } : null;
        document.querySelectorAll = () => [];
        Sight.rect = (d) => ({ top: size && 130 + size * days.indexOf(d), bottom: size && 130 + size * (days.indexOf(d) + 1) });
        _followTimeline(false); size = 300; _followTimeline(false);
        console.log(JSON.stringify([again, told]));
    """
    )
    assert got == [1, [12]]


def test_what_asks_where_a_card_is_knows_it_may_be_away():
    def js(name):
        return (SRC / name).read_text(encoding="utf-8")

    # Select All took 208 of 874: the others had no size.
    select = js("captures.js").split("function selectAllCaptures()", 1)[1].split("\n}\n", 1)[0]
    assert "Sight.rect(card).height" in select and "offsetParent" not in select
    follow = js("timeline.js").split("function _followTimeline(", 1)[1].split("\n}\n", 1)[0]
    assert "getBoundingClientRect" not in follow and "Sight.rect(d)" in follow
    assert "Sight.show(card)" in js("zoom.js") and "Sight.show(card)" in js("dive.js")
    edge = js("animations.js").split("function initEdgeScale() {", 1)[1].split("\n}\n", 1)[0]
    assert edge.index("Sight.now()") < edge.index("Sight.laid(tbody)") and "tbody.children" not in edge
    # The other view keeps what was away when it was hidden: all 517 rows were laid out and put away again at every switch.
    # What is needed of it is put back in the frame before its entrance is worked out, which would pass over what has no size.
    leave = js("animations.js").split("function leaveView(", 1)[1].split("\n}\n", 1)[0]
    assert "Sight.all" not in leave and leave.index("show(forward ? 1 : -1);") < leave.rindex("Sight.look();")


def test_every_list_that_grows_is_looked_after():
    lists = (SRC / "sight.js").read_text(encoding="utf-8").split("const LISTS = [", 1)[1].split("];", 1)[0]
    pages = "".join(p.read_text(encoding="utf-8") for p in (ROOT / "templates").glob("*.html"))
    items = " ".join(re.findall(r"', '([\w -]+)'\]", lists)).split()
    assert items == [
        "game-row",
        "lib-grid-card",
        "ach-grid-card",
        "ach-group",
        "ach-row",
        "timeline-month",
        "tl-day",
        "captures-game-group",
        "captures-month",
        "capture-card",
        "captures-run",
    ]
    assert lists.index("timeline-month") < lists.index("tl-day"), "the outer one first"
    for name in items + re.findall(r"[#.]([\w-]+)", lists):
        assert name in pages, f"{name} is on no page any more"
    css = (ROOT / "static/css/base.css").read_text(encoding="utf-8")
    assert ".put-away { display: none !important; }" in css


def test_a_frame_asks_only_the_list_where_it_is():
    # It asked every part of it, a hundred a frame.
    got = _run("""
        add(900); swapped(); to(9000); settle();
        to(9040); settle(); asked = 0; to(9041); frame(); const plain = asked;
        // The list has changed its size: measured anew, once.
        grown([{ target: list, contentRect: { height: 90000 } }]); frame(); asked = 0; to(9042); frame();
        // By the fraction a card has that is filled in: not measured at all.
        asked = 0; grown([{ target: list, contentRect: { height: 90000.4 } }]); frame(); const fraction = asked;
        console.log(JSON.stringify([plain, fraction]));
    """)
    assert got == [1, 1]


def test_what_is_away_is_watched_by_nobody():
    got = _run("""
        add(900); cards[700].classList.remove('animate-in'); swapped(); settle();
        const gone = new Set(glass.filter(([, on]) => !on).flatMap(([items]) => items)), off = dropped.includes(cards[700]);
        glass.length = 0; to(Sight.rect(cards[700]).top + scrollY); frame();
        const back = new Set(glass.filter(([, on]) => on).flatMap(([items]) => items));
        console.log(JSON.stringify([gone.size, cards.length - 150 < gone.size, off, back.has(cards[700]), observed.includes(cards[700])]));
    """)
    assert got[1:] == [True, True, True, True]
    glass = (ROOT / "static/js/glass-webgpu.js").read_text(encoding="utf-8")
    sight = glass.split("window.glassSight = function", 1)[1].split("\n    };", 1)[0]
    assert "_glassIO.unobserve" in sight and "_glassRO.unobserve" in sight
    assert "_inViewport[i] = on ? 1 : 0;" in sight, "back after a jump it is in sight in that very frame"
    assert "if (_putAway[i]) continue;" in glass.split("function collectPanels", 1)[1]


def test_rehearsals_do_not_search_the_page_while_it_scrolls():
    look = (
        (SRC / "rehearse.js").read_text(encoding="utf-8").split("    function look() {", 1)[1].split("\n    }\n", 1)[0]
    )
    assert look.index("last + QUIET - performance.now()") < look.index("nextTurn()")


def test_no_rule_searches_the_whole_page():
    """`html:has(.lightbox:fullscreen)` went over every element there is, whenever a card came or went."""
    for path in (ROOT / "static/css").glob("*.css"):
        css = re.sub(r"/\*.*?\*/", "", path.read_text(encoding="utf-8"), flags=re.S)
        assert not re.search(r"(^|[\s,}])(html|body|:root|main|#main)[\w.:-]*:has\(", css), path.name
    assert "classList.toggle('is-fullscreen'" in (SRC / "lightbox.js").read_text(encoding="utf-8")


def test_rooms_are_right_though_rows_are_still_sliding_in():
    """A row that has not had its entrance lies 42px lower than its place. Taken for its place, rooms came out 42px wrong,
    and the page jumped by that much, and back, as the rows returned."""
    got = _run("""
        add(900); cards.forEach((c, i) => { if (i % 7 < 3) c.slide = 42; });
        const before = cards.map((c) => c.y); let off = 0;
        swapped();
        for (const y of [0, 9000, 30000, 14000, 200]) {
            to(y);
            for (let i = 0; i < 40; i++) { frame(); cards.forEach((c, k) => { if (c.y !== null) off = Math.max(off, Math.abs(c.y - before[k])); }); }
        }
        console.log(JSON.stringify([off, cards.length - there().length > 600]));
    """)
    assert got[0] < 0.1
    assert got[1]


def test_a_card_keeps_its_own_height_while_it_is_away():
    """Out of a game and back, each card of a day that was away came with the height of its day as its guess, and the
    timeline jumped by up to 1000px as it scrolled up."""
    away = (SRC / "sight.js").read_text(encoding="utf-8").split("    function putAway(", 1)[1].split("\n    }\n", 1)[0]
    assert away.index("Dive.holdHeights(items, true)") < away.index("classList.add('put-away')")
    hold = (
        (SRC / "dive.js").read_text(encoding="utf-8").split("    function holdHeights(", 1)[1].split("\n    }\n", 1)[0]
    )
    assert "if (!el.offsetHeight) continue;" in hold and "Sight." not in hold
    # A far month is away whole, and with it the header the calendar's jump measures by.
    timeline = (SRC / "timeline.js").read_text(encoding="utf-8")
    pin = timeline.split("const _tlPin", 1)[1].split("\n", 1)[0]
    assert "find((h) => h.offsetHeight)" in pin and "_tlHead ||=" in pin, "looked for once, not in every frame"
    assert timeline.index("Sight.show(days[i]);") < timeline.index("days[i].getBoundingClientRect().top - _tlPin()")


def test_the_background_comes_to_rest_sooner_on_battery():
    """Each frame shown costs the browser the same work, whatever is drawn in it."""
    glass = (ROOT / "static/js/glass-webgpu.js").read_text(encoding="utf-8")
    assert "battery.charging ? AURORA_AWAKE_MS : ON_BATTERY_MS" in glass and "'chargingchange'" in glass
    assert "_lastActive < _awakeFor" in glass
    # What is out of sight is asked nothing more: first of all, not after its classes.
    panels = glass.split("function collectPanels(", 1)[1]
    assert panels.index("if (!_inViewport[i]) continue;") < panels.index("classList.contains('animate-in')")
