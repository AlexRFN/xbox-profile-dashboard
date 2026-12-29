"""Right-click on a game or a capture (static/js/src/lift.js): the real motion, run in Node."""

import json
import shutil
import subprocess
from itertools import pairwise
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
LIFT = "\n".join((ROOT / f"static/js/src/{n}.js").read_text(encoding="utf-8") for n in ("motion", "lift"))

# Just enough of a page: a card that is lifted, and elements that note their styles.
PAGE = """
let clock = 0, queue = [], heard = {};
globalThis.innerWidth = 1500; globalThis.innerHeight = 900; globalThis.devicePixelRatio = 1.25;
const el = (box, tag) => {
    const cls = new Set(), style = { setProperty(k, v) { this[k] = v; } };
    return { style, tag, dataset: {}, isConnected: true, classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c),
        toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) }, append() {}, appendChild: (e) => e, remove() { this.gone = true; }, focus() {}, animate() {},
        matches: () => false, querySelector: () => null, querySelectorAll: () => [], setAttribute(k, v) { this['@' + k] = v; }, removeAttribute(k) { this['@' + k] = null; },
        getAttribute: () => null, offsetWidth: 208, offsetHeight: 260,
        getBoundingClientRect: () => ({ ...box, right: box.left + box.width, bottom: box.top + box.height }) };
};
const made = [];
globalThis.document = { body: el(), activeElement: null, addEventListener: (t, f) => { heard[t] = f; }, createElement: (t) => { const e = el({ left: 0, top: 0, width: 0, height: 0 }, t); made.push(e); return e; } };
globalThis.getComputedStyle = () => ({ transform: 'none', borderTopLeftRadius: '28px' });
globalThis.LiquidGlass = { supported: false };
globalThis.Hover = { settle() {} };
globalThis.LiquidMotion = { reduced: () => REDUCED, frame: (e, f) => queue.push(f), unframe: () => { queue = []; } };
globalThis.window = { addEventListener() {} };
"""


def _play(*acts: tuple[str, int], box=(200, 200, 190, 250), reduced=False) -> list[dict]:
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    left, top, width, height = box
    code = f"""{PAGE.replace("REDUCED", str(reduced).lower())}{LIFT}
    const card = el({{ left: {left}, top: {top}, width: {width}, height: {height} }}), out = [];
    for (const [act, frames] of {json.dumps(acts)}) {{
        if (act === 'open') Lift.open({{ el: card, items: [{{ icon: '', text: 'Open' }}] }}, {{ x: 300, y: 300 }}); else Lift[act]();
        for (let f = 0; f < frames; f++) {{
            clock += 1000 / 60;
            const q = queue; queue = []; q.forEach((fn) => fn(clock));
            const [wrap, dim, menu] = made;
            out.push({{ act, ms: (f + 1) * 1000 / 60, scale: +card.style.scale, dim: +dim.style['--dim'], ink: +menu.style['--ink'], x: parseFloat(card.style.translate),
                size: +(/scale\\(([\\d.]+)/.exec(menu.style.transform)?.[1] ?? 1), left: parseFloat(menu.style.left), top: parseFloat(menu.style.top),
                lifted: card.classList.contains('is-lifted'), gone: !!wrap.gone, awake: queue.length }});
        }}
    }}
    console.log(JSON.stringify(out));"""
    out = subprocess.run([node, "-"], input=code, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


def test_the_card_lifts_first_and_then_its_menu_grows():
    frames = _play(("open", 70))
    peak = max(frames, key=lambda f: f["scale"])
    assert peak["scale"] == pytest.approx(1.038, abs=0.003) and 90 < peak["ms"] < 160
    assert all(f["ink"] == 0 and f["dim"] == 0 for f in frames if f["ms"] < 120), "the page dims once it is off it"
    end = frames[-1]
    assert (end["scale"], end["size"], end["ink"], end["dim"]) == pytest.approx((1, 1, 1, 1), abs=0.002)
    assert end["awake"] == 0 and end["lifted"]


def test_closing_the_card_catches_its_menu_and_nothing_is_left():
    frames = [f for f in _play(("open", 70), ("close", 40)) if f["act"] == "close"]
    # The menu lies to its right, so the card is bumped to the left, a few px.
    assert -9 < min(f["x"] for f in frames) < -3
    assert all(b["size"] <= a["size"] + 0.001 for a, b in pairwise(f for f in frames if f["ms"] < 250))
    assert frames[-1]["gone"] and not frames[-1]["lifted"] and frames[-1]["awake"] == 0


@pytest.mark.parametrize(
    ("box", "fits"),
    [
        ((200, 200, 190, 250), lambda f: f["left"] > 390),  # beside a card
        ((1290, 200, 190, 250), lambda f: f["left"] + 208 < 1290),  # on its other side at the window's edge
        ((100, 200, 1200, 70), lambda f: f["top"] > 270),  # under a row
        ((100, 800, 1200, 70), lambda f: f["top"] + 260 < 800),  # over it at the bottom
    ],
)
def test_the_menu_is_always_whole_on_the_screen(box, fits):
    end = _play(("open", 70), box=box)[-1]
    assert fits(end)
    assert end["left"] >= 12 and end["left"] + 208 <= 1488 and end["top"] >= 12 and end["top"] + 260 <= 888


def test_reduced_motion_shows_it_at_once():
    frames = _play(("open", 3), ("close", 3), reduced=True)
    assert frames[0]["size"] == 1 and frames[0]["ink"] == 1 and frames[-1]["gone"]


def test_a_card_knows_its_status():
    # The menu ticks the status the game has; the grid shows it nowhere else.
    card = (ROOT / "templates/library_grid.html").read_text(encoding="utf-8")
    assert 'class="lib-grid-card reveal-item anim-pop" data-status="{{ game.status }}"' in card
