"""A capture growing out of its card and going back (static/js/src/zoom.js): the real motion, run in Node."""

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


# Just enough of a page: the viewer's parts and a card with its picture, which note their styles.
PAGE = """
let clock = 0, queue = [];
globalThis.innerHeight = 900; globalThis.devicePixelRatio = 1.25;
const el = (box, round = '0px') => {
    const cls = new Set(), style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
    return { style, round, box, isConnected: true, parts: {}, offsetWidth: box.width, offsetHeight: box.height, scrollIntoView() { this.shown = true; },
        classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) }, querySelector(s) { return this.parts[s] || null; },
        getBoundingClientRect() { const b = this.box; return { ...b, right: b.left + b.width, bottom: b.top + b.height }; } };
};
globalThis.getComputedStyle = (e) => ({ borderTopLeftRadius: e.round, getPropertyValue: (k) => ({ '--w': '3840', '--h': '2160' })[k] });
globalThis.Sight = { show() {} };
globalThis.LiquidMotion = { reduced: () => REDUCED, frame: (e, f) => queue.push(f), unframe: () => { queue = []; } };
const REST = { left: 200, top: 60, width: 1120, height: 630 };
const lb = el(REST), frame = el(REST, '32px'), crop = el(REST), shot = el(REST), img = el(REST);
lb.parts = { '.lightbox-frame': frame, '.lightbox-crop': crop, '.lightbox-shot': shot };
shot.parts = { img };
const card = (left, top, width = 240, height = 136) => { const c = el({ left, top, width, height }, '16px'); c.parts = { img: el(c.box) }; return c; };
const cards = [card(400, 300), card(700, 500), card(400, 1500), card(0, 740)];
// Where the picture was, as seen from the page's new place on the screen.
const small = { x: 767, y: 462, w: 1120, h: 630, round: 32 }, large = { x: 761, y: 345, w: 1536, h: 864, round: 0 };
const wholeScreen = () => { Object.assign(REST, { left: 0, top: 0, width: 1536, height: 960 }); frame.round = '0px'; };
"""


def _play(*acts: list, reduced=False) -> list[dict]:
    """[what, which card, frames at 60Hz], one after the other."""
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    code = f"""{PAGE.replace("REDUCED", str(reduced).lower())}{_read("static/js/src/motion.js")}{_read("static/js/src/zoom.js")}
    const out = [];
    let arrived = 0, gone = 0;
    for (const [act, i, frames] of {json.dumps(acts)}) {{
        if (act === 'step') Zoom.step(cards[i]); else if (act === 'stop') Zoom.stop();
        else if (act === 'grow') {{ wholeScreen(); Zoom.full(lb, small, true, () => arrived++); }}
        else if (act === 'shrink') Zoom.full(lb, large, false, () => arrived++);
        else if (act === 'leave') Zoom.close(lb, cards[i], () => gone++, large);
        else Zoom[act](lb, cards[i], (up) => (up ? arrived++ : gone++));
        for (let f = 0; f < frames; f++) {{
            clock += 1000 / 60;
            const q = queue; queue = []; q.forEach((fn) => fn(clock));
            const s = frame.style, n = (k) => parseFloat(s[k]), at = /translate\\((-?[\\d.]+)px, (-?[\\d.]+)px\\) scale\\(([\\d.]+)/.exec(s.transform || '');
            const flying = lb.classList.contains('is-flying'), size = at ? +at[3] : 1;
            const w = at ? n('width') : REST.width, h = at ? n('height') : REST.height;
            out.push({{ act, ms: (f + 1) * 1000 / 60, flying, arrived, gone, awake: queue.length, away: cards.findIndex((c) => c.classList.contains('is-away')), shown: !!cards[i]?.shown,
                x: at ? n('left') + w / 2 + +at[1] : 760, y: at ? n('top') + h / 2 + +at[2] : 375, w: w * size, h: h * size, corner: at ? n('borderRadius') * size : 32,
                scrim: +(lb.style['--scrim'] ?? 1), black: lb.style['--full'] === undefined ? null : +lb.style['--full'], ui: +(lb.style['--ui'] ?? 1), left: Object.values(s).filter((v) => typeof v === 'string' && v).length }});
        }}
    }}
    console.log(JSON.stringify(out));"""
    out = subprocess.run([node, "-"], input=code, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


def test_it_grows_out_of_the_card_and_arrives():
    frames = _play(["open", 0, 70])
    first, last = frames[0], frames[-1]
    # It starts as the card: its place, its size, its corner.
    assert (first["x"], first["y"]) == pytest.approx((520, 368), abs=15)
    assert first["w"] == pytest.approx(240, abs=45) and first["corner"] == pytest.approx(16, abs=1)
    assert all(b["w"] >= a["w"] for a, b in pairwise(f for f in frames if f["ms"] < 200))
    # Alive: a little too large at first, and past its place, but never by much.
    assert 1120 * 1.005 < max(f["w"] for f in frames) < 1120 * 1.035
    assert 761 < max(f["x"] for f in frames) < 782
    # The page darkens with it, the controls come at the end.
    assert all(f["ui"] == 0 for f in frames if f["scrim"] < 0.6)
    assert last["arrived"] == 1 and last["awake"] == 0 and last["left"] == 0 and last["away"] == 0
    # The sharp picture may come once it is as good as there, not when the last bit has settled.
    assert next(f["ms"] for f in frames if f["arrived"]) < 320


def test_it_goes_back_into_the_card_and_nothing_is_left():
    frames = [f for f in _play(["open", 0, 70], ["close", 0, 70]) if f["act"] == "close"]
    back = [f for f in frames if f["flying"]]
    assert (back[-1]["x"], back[-1]["y"], back[-1]["w"], back[-1]["h"]) == pytest.approx((520, 368, 240, 136), abs=0.6)
    assert back[-1]["corner"] == pytest.approx(16, abs=0.1) and back[-1]["scrim"] == pytest.approx(0, abs=0.002)
    assert all(f["away"] == 0 for f in back), "its slot is empty until it is there"
    end = frames[-1]
    assert (end["gone"], end["away"], end["left"], end["awake"]) == (1, -1, 0, 0)


def test_a_late_frame_is_not_made_up_for_in_one_leap():
    even = _play(["open", 0, 20])
    assert "Motion.beat(s, now, true)" in _read("static/js/src/zoom.js")  # tests/test_motion.py
    assert max(b["w"] - a["w"] for a, b in pairwise(even)) < 120, "its fastest frame"


def test_its_slot_catches_it():
    back = [f for f in _play(["open", 0, 70], ["close", 0, 70]) if f["act"] == "close" and f["flying"]]
    past, tight = min(back, key=lambda f: f["x"]), min(back, key=lambda f: f["w"])
    assert 520 - 16.5 < past["x"] < 520 - 3 and past["ms"] < 370, "it comes from the right and runs on to the left"
    assert 0.955 < tight["w"] / 240 < 0.985 and tight["h"] / tight["w"] == pytest.approx(136 / 240, abs=0.01)
    assert all(f["scrim"] < 0.01 for f in back if f["ms"] > past["ms"] + 50), "the page is there already"


def test_it_swings_along_a_curve():
    # Up and to the left, both a long way: on a straight line both would be equally far at any time.
    frames = [f for f in _play(["open", 0, 70], ["step", 1, 1], ["close", 1, 40]) if f["act"] == "close"]
    apart = [(f["x"] - 760) / (820 - 760) - (f["y"] - 375) / (568 - 375) for f in frames[:12]]
    assert max(apart) > 0.05


def test_a_turn_half_way_does_not_jump():
    frames = _play(["open", 0, 9], ["close", 0, 5], ["open", 0, 70])
    steps = [abs(b["w"] - a["w"]) for a, b in pairwise(frames)]
    turn = [abs(steps[i + 1] - steps[i]) for i in (7, 8, 12, 13)]
    assert max(steps) < 160 and max(turn) < 60
    assert frames[-1]["arrived"] == 1 and frames[-1]["gone"] == 0


def test_after_stepping_on_it_goes_back_into_the_other_card():
    frames = _play(["open", 0, 70], ["step", 1, 1], ["close", 1, 70])
    assert [f["away"] for f in frames if f["act"] == "step"] == [1]
    last = [f for f in frames if f["flying"]][-1]
    assert (last["x"], last["y"]) == pytest.approx((820, 568), abs=0.6)
    # A card out of sight is brought there while the viewer hides the page.
    assert _play(["open", 0, 70], ["step", 2, 1])[-1]["shown"]


def test_without_a_card_in_sight_or_with_less_motion_it_only_fades():
    for frames in (_play(["open", 2, 20], ["close", 2, 20]), _play(["open", 0, 20], ["close", 0, 20], reduced=True)):
        assert {(f["w"], f["x"]) for f in frames} == {(1120, 760)}
        assert frames[19]["arrived"] == 1 and frames[-1]["gone"] == 1 and frames[-1]["left"] == 0


def test_a_page_that_leaves_takes_everything_with_it():
    end = _play(["open", 0, 6], ["stop", 0, 1])[-1]
    assert (end["flying"], end["away"], end["left"], end["awake"]) == (False, -1, 0, 0)
    assert "closeLightbox(true);" in _read("static/js/src/lightbox.js")


def test_nothing_around_the_picture_fades_it():
    # The viewer used to fade as a whole: in flight the picture would be see-through.
    css = re.sub(r"/\*.*?\*/", "", _read("static/css/captures.css"), flags=re.S)
    viewer = re.findall(r"\n\.lightbox \{(.*?)\n\}", css, re.S)[0]
    assert "opacity" not in viewer and "backdrop-filter" not in viewer
    assert "opacity: var(--scrim, 1);" in css and "opacity: var(--ui, 1);" in css
    # The warm-up borrows the same flight: it must not start during a real one.
    assert ".lightbox.is-flying:not([data-rehearsal] *)" in _read("static/js/src/rehearse.js")
    assert "pointer-events: none;" in re.findall(r"\n\.lightbox-caption \{(.*?)\}", css)[0], (
        "invisible, it took the clicks"
    )
    # The full image waits until the thumb has landed.
    assert "if (landed) await landed;" in _read("static/js/src/lightbox.js")


def test_into_fullscreen_it_grows_from_where_it_was_on_the_screen():
    frames = _play(["grow", 0, 70])
    first, flown = frames[0], [f for f in frames if f["flying"]]
    assert (first["x"], first["y"], first["w"]) == pytest.approx((767, 462, 1120), abs=25)
    assert first["corner"] > 28 and first["black"] < 0.1
    # The whole screen is 16:10 here and the shot 16:9: it lands between the bars, not stretched.
    end = flown[-1]
    assert (end["x"], end["y"], end["w"], end["h"]) == pytest.approx((768, 480, 1536, 864), abs=0.7)
    assert end["corner"] == pytest.approx(0, abs=0.1) and end["black"] == pytest.approx(1, abs=0.002)
    assert (frames[-1]["arrived"], frames[-1]["left"], frames[-1]["black"]) == (1, 0, None)


def test_out_of_fullscreen_it_shrinks_back_or_flies_into_its_card():
    out = _play(["open", 0, 70], ["shrink", 0, 70])[70:]
    assert out[0]["w"] > 1450 and out[0]["black"] > 0.9
    assert out[-1]["away"] == 0 and not out[-1]["flying"], "still open: its card stays empty"
    back = _play(["open", 0, 70], ["leave", 0, 70])[70:]
    assert back[0]["w"] > 1400 and all(b["w"] <= a["w"] + 0.1 for a, b in pairwise(f for f in back if f["ms"] < 200))
    last = [f for f in back if f["flying"]][-1]
    assert (last["x"], last["y"], last["w"]) == pytest.approx((520, 368, 240), abs=0.7)
    assert back[-1]["gone"] == 1 and back[-1]["away"] == -1


def test_it_keeps_still_while_the_window_switches():
    # Windows holds a frame for 50-170ms then. In flight it was a jerk; at rest nobody sees it.
    frames = _play(["grow", 0, 70])
    still = [f for f in frames if f["ms"] <= 80]
    assert len({(f["x"], f["y"], f["w"]) for f in still}) == 1
    assert next(f["ms"] for f in frames if f["w"] > 1130) < 200, "but no longer than it has to"
    # Opening and closing in the window starts at once.
    assert _play(["open", 0, 1])[0]["w"] > 245


def test_the_viewer_is_rehearsed_as_large_as_it_is():
    # Without the size a real shot brings, the copy was 16px wide and nothing was built.
    act = _read("static/js/src/rehearse.js").split("name: 'viewer'", 1)[1].split("name: 'select'", 1)[0]
    assert "'--w:3840;--h:2160'" in act and "Zoom.full(" in act and "Zoom.close(" in act
    # On Captures the viewer still goes first. test_rehearse also runs that order in Node.
    assert (
        "if (viewer && location.pathname === '/captures' && inSight('.capture-card').length) return [viewer];"
        in _read("static/js/src/rehearse.js")
    )
    # The controls fade as they do then. Easing the blur's strength held the first time for 2 x 230ms.
    css = _read("static/css/captures.css")
    assert "transition: backdrop-filter" not in css


def test_from_further_away_it_swings_further_and_is_caught_harder():
    """It takes as long, so it is faster: as a game (motion.js force)."""
    near, far = (_play(["open", i, 70], ["close", i, 70]) for i in (1, 3))
    past = [max(f["w"] for f in frames if f["act"] == "open") for frames in (near, far)]
    caught = [min(f["w"] for f in frames if f["act"] == "close" and f["flying"]) for frames in (near, far)]
    assert 1120 < past[0] < past[1] < 1120 * 1.06
    assert caught[1] < caught[0] < 240 and caught[1] > 240 * 0.92


def test_nothing_as_large_as_the_window_is_blurred_in_a_flight():
    """Chrome works a backdrop-filter out anew in every frame: that was a third of what a flight cost. The page is
    blurred once (blur.js), as the button goes down."""
    css, js = _read("static/css/captures.css"), _read("static/js/src/lightbox.js")
    for sel, body in re.findall(
        r"([^{}]*lightbox-(?:scrim|page)[^{}]*)\{([^}]*)\}", re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    ):
        assert "backdrop-filter" not in body, sel.strip()
    press = js.split("document.addEventListener('pointerdown', (e) => {\n    const card", 1)[1].split("\n}, {", 1)[0]
    assert "_blurBehind(lb, card);" in press and "_loadShot(lb);" in press
    assert js.index("if (opening) _blurBehind(lb, card);") < js.index("if (opening) Zoom.open(")


def test_the_sharp_picture_flies_from_the_start_if_it_is_there():
    """It came as the picture had all but arrived: 8 MB for the graphics chip, in the middle of its swing."""
    js = _read("static/js/src/lightbox.js")
    assert "sharp = opening && _warm.there && _warm.src === shotUrl;" in js
    assert "if (!src || !src.includes('/img?')" in js.split("function _unpackShot(", 1)[1][:200], "never the original"


def test_heavy_rehearsals_wait_for_a_pointer_at_rest():
    """They push what a flight needs out of the graphics memory: a capture opened right after one lost up to 250 ms."""
    js = _read("static/js/src/rehearse.js")
    assert "if (run && run.heavy) end();" in js
    assert "now - moved < IDLE * (document.querySelector(OPENS) ? 4 : 1)" in js


def test_the_blurred_page_lies_where_the_page_is():
    """What lies over the window ends at its scrollbar: with the window's whole width it was squeezed by 10 px."""
    assert "const wide = document.documentElement.clientWidth," in _read("static/js/src/blur.js")
