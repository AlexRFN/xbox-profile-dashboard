"""A group that unfolds (unfold.js) and a number that rolls (roll.js): the real motion, run in Node."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent

# Elements that note their animations, on a clock the test sets.
PAGE = """
let clock = 0, glass = [];
globalThis.window = globalThis;
globalThis.requestAnimationFrame = () => {};
globalThis.LiquidMotion = { reduced: () => false };
globalThis.trackGlassMotion = (el, on) => glass.push(on);
class Text { constructor(t) { this.data = String(t); } get textContent() { return this.data; } replaceWith(...k) { swap(this, k); } }
const swap = (node, by) => { const p = node.parent, i = p.kids.indexOf(node); p.kids.splice(i, 1); by.forEach((k, n) => p.put(k, i + n)); };
class El {
    constructor() { this.kids = []; this.anims = []; this.attrs = {}; this.style = {}; const c = new Set();
        this.classList = { toggle: (n, on) => on ? c.add(n) : c.delete(n), contains: (n) => c.has(n), add: (n) => c.add(n) }; }
    put(k, i) { const n = typeof k === 'string' ? new Text(k) : k; n.parent = this; this.kids.splice(i, 0, n); }
    get textContent() { return this.kids.map((k) => k.textContent).join(''); }
    set textContent(t) { this.kids = []; if (String(t)) this.put(String(t), 0); }
    append(...ks) { ks.forEach((k) => this.put(k, this.kids.length)); } appendChild(k) { this.append(k); return k; }
    replaceWith(...k) { swap(this, k); }
    setAttribute(k, v) { this.attrs[k] = v; } getBoundingClientRect() { return { width: 10, height: this.height * (this.drawn || 1) }; }
    animate(frames, o) { const at = clock; let done; const a = { frames, o, off: false, finished: new Promise((r) => { done = r; }), end: () => { a.onfinish?.(); done(); },
        get currentTime() { return Math.min(clock - at, o.duration); }, cancel() { this.off = true; } }; this.anims.push(a); return a; }
}
globalThis.NodeFilter = {};
globalThis.getComputedStyle = (el) => ({ height: el.height + 'px' });
const words = (n) => n instanceof Text ? [n] : n.kids.flatMap(words);
globalThis.window ||= globalThis;
globalThis.addEventListener ||= () => {};
globalThis.document = { addEventListener() {}, documentElement: { addEventListener() {} }, getElementById: () => ({}), createElement: () => new El(),
    createTreeWalker: (el) => { const all = words(el); let i = -1; return { nextNode: () => ++i < all.length, get currentNode() { return all[i]; } }; } };
// The drums of a number, from the left; and all that moves in an element.
const reels = (el) => el instanceof Text ? [] : el.className === 'roll' ? [el] : el.kids.flatMap(reels);
const cols = (el) => reels(el).flatMap((k) => k.kids.filter((c) => c.className === 'roll-col'));
const strip = (c) => c.kids.find((k) => k.className === 'roll-strip');
const anims = (n) => n instanceof Text ? [] : [...n.anims, ...n.kids.flatMap(anims)];
const rest = async (el) => { anims(el).forEach((a) => a.end()); await new Promise((r) => setTimeout(r)); };
const drums = (el) => cols(el).map((c) => strip(c).textContent);        // each from top to bottom
const shows = (c, i) => { const s = strip(c); return Number(s.kids[0].textContent) - parseFloat(/-?[\\d.]+/.exec(s.anims[0].frames.at(i).transform)[0]) * s.kids.length / 100; };
"""


def _run(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    js = "\n".join((ROOT / f"static/js/src/{n}.js").read_text(encoding="utf-8") for n in ("motion", "unfold", "roll"))
    out = subprocess.run(
        [node, "-"],
        input=f"{PAGE}{js}\n(async () => {{ {code} }})();",
        capture_output=True,
        encoding="utf-8",
        check=True,
        timeout=20,
    )
    return json.loads(out.stdout)


def test_a_group_opens_a_little_past_its_own_height_and_shuts_without_a_pause():
    got = _run("""
        const out = [];
        for (const full of [90, 900]) {
            const list = new El(); list.height = 32;
            const h = () => list.anims.at(-1).frames.map((f) => parseFloat(f.height));
            Unfold.slide(list, () => { list.height = full; }); const up = h(); clock += 5000; list.anims[0].end();
            Unfold.slide(list, () => { list.height = 32; }); const down = h(); clock += 5000; list.anims[1].end();
            out.push([up, down]);
        }
        console.log(JSON.stringify([out, glass]));
    """)
    for full, (up, down) in zip((90, 900), got[0], strict=True):
        assert up[0] == 32 and up[-1] == full and full + 5 < max(up) < full + 14
        assert down[0] == full and down[-1] == 32 and down[6] < full * 0.8, "it answers at once"
        assert 15 < len(up) < 75
    assert got[1] == [True, False] * 4, "the glass follows, and rests afterwards"


def test_shut_half_way_it_turns_round_where_it_is():
    before, after = _run("""
        const list = new El(); list.height = 0;
        Unfold.slide(list, () => { list.height = 300; }); clock = 100; const f = list.anims[0].frames; const h = parseFloat(f[6].height);
        Unfold.slide(list, () => { list.height = 0; });
        console.log(JSON.stringify([h, parseFloat(list.anims[1].frames[0].height)]));
    """)
    assert 20 < before < 280 and abs(before - after) < 0.5


def test_what_changes_its_height_goes_there_from_the_one_it_had():
    grown, shrunk, asked = _run("""
        const list = new El(), h = () => list.anims.at(-1).frames.map((f) => parseFloat(f.height)), out = [];
        list.height = 100; Unfold.slide(list, () => { list.height = 300; }); out.push(h()); list.anims.at(-1).end();
        Unfold.slide(list, () => { list.height = 150; }); out.push(h()); list.anims.at(-1).end();
        const n = list.anims.length; Unfold.slide(list, () => {}); out.push(list.anims.length - n);
        console.log(JSON.stringify(out));
    """)
    assert grown[0] == 100 and grown[-1] == 300 and 305 < max(grown) < 314
    assert shrunk[0] == 300 and shrunk[-1] == 150 and min(shrunk) == 150
    assert asked == 0, "the same height: nothing moves"


def test_digits_turn_the_way_the_number_went_and_leave_plain_text():
    up, down, widths, last = _run("""
        const out = [], el = new El(); el.textContent = '998 games';
        Roll.to(el, '1,003 games'); out.push(drums(el)); await rest(el);
        Roll.to(el, '31 games'); out.push(drums(el));
        out.push(reels(el)[0].kids.map((c) => c.anims.length ? parseFloat(c.anims[0].frames.at(-1).width) : 10));
        await rest(el); out.push([el.textContent, el.kids.length]);
        console.log(JSON.stringify(out));
    """)
    # 998 to 1,003 goes on past the nines, never back through them; 1,003 to 31 goes down.
    assert up[0].startswith("01") and up[1].startswith("90") and up[3].startswith("890123")
    assert "0" in down[0] and "3" in down[2] and "123" in down[3]
    assert widths == [0, 0, 0, 10, 10], "the thousands, their comma and the hundreds close up"
    assert last == ["31 games", 1]


def test_only_the_number_that_changed_turns_and_a_label_keeps_its_width():
    turning, widths, said = _run("""
        const el = new El(); el.textContent = 'Updating 9/40 games';
        const was = Roll.read(el); el.textContent = 'Updating 10/40 games'; Roll.play(el, was, { still: true });
        const out = [drums(el).length, anims(el).filter((a) => a.frames[0].width).length]; await rest(el);
        console.log(JSON.stringify([...out, el.textContent]));
    """)
    assert [turning, widths, said] == [2, 0, "Updating 10/40 games"]


def test_a_number_that_comes_in_turns_up_to_itself():
    starts, ends = _run("""
        const el = new El(); el.textContent = '24,125'; Roll.arrive(el);
        console.log(JSON.stringify([cols(el).map((c) => shows(c, 0)), cols(el).map((c) => shows(c, -1))]));
    """)
    assert starts == pytest.approx([0] * 5, abs=0.01) and ends == pytest.approx([2, 4, 1, 2, 5], abs=0.01)


def test_a_turning_number_is_not_made_to_come_in_again():
    # Its text is its drums then, "01234...", and each of those digits got drums: 5000 animations, and a frozen page.
    once, again, text = _run("""
        const el = new El(); el.textContent = '68,875';
        Roll.arrive(el);
        const once = anims(el).length;
        Roll.arrive(el); Roll.arrive(el);
        const again = anims(el).length;
        await rest(el);
        console.log(JSON.stringify([once, again, el.textContent]));
    """)
    assert once == again > 0 and text == "68,875"


def test_the_trophy_walls_numbers_have_one_lookout():
    # The page is kept and set up again after every game: each time one more waited, and all went off at once.
    js = (ROOT / "static/js/src/trophywall.js").read_text(encoding="utf-8")
    guard = "if (head.dataset.twCounts || !tiles.length) return;"
    assert js.index(guard) < js.index("const countObs = new IntersectionObserver")


def test_a_number_changed_while_it_turns_goes_on_from_there():
    first, second = _run("""
        const el = new El(); el.textContent = '10';
        Roll.to(el, '18'); clock = 200; const was = shows(cols(el).at(-1), 12);
        Roll.to(el, '19');
        console.log(JSON.stringify([was, shows(cols(el).at(-1), 0)]));
    """)
    assert 1 < first < 8 and abs(first - second) < 0.1


def test_a_timeline_cards_pictures_are_not_cut_as_they_swing():
    # They go up to 12px past their column (8 for a list of five), and the list hid that: a straight edge beside the cover.
    src = (Path(__file__).resolve().parent.parent / "static/js/src/timeline.js").read_text(encoding="utf-8")
    toggle = src.split("function _toggleTimelineCard(card) {", 1)[1].split("\n}\n", 1)[0]
    assert "overflow: 'visible clip'" in toggle, "open at the sides, shut below: the next card is there"


def test_a_card_that_is_pressed_as_it_opens_goes_to_its_whole_height():
    """It is drawn a hundredth smaller then. Measured like that it stopped short, and jumped to its height at the end."""
    got = _run("""
        const ends = [1, 0.99].map((drawn) => {
            const list = new El(); list.height = 32; list.drawn = drawn;
            Unfold.slide(list, () => { list.height = 800; });
            return list.anims[0].frames.at(-1).height;
        });
        console.log(JSON.stringify(ends));
    """)
    assert got == ["800.0px", "800.0px"]


def test_what_opens_goes_past_its_height_and_back_to_it_but_never_short_of_it():
    got = _run("""
        const list = new El(); list.height = 32;
        Unfold.slide(list, () => { list.height = 116; });
        console.log(JSON.stringify(list.anims[0].frames.map((f) => parseFloat(f.height))));
    """)
    top = got.index(max(got))
    assert got[top] > 118 and min(got[top:]) == got[-1] == 116
    assert max(a - b for a, b in zip(got[top:], got[top + 1 :], strict=False)) < 3, "and without a jump"
