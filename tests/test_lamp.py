"""Green as the glass's own light (static/js/glass-light.js, LAMP): the real code, run in Node."""

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


def _read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8")


PAGE = """
globalThis.window = globalThis;
globalThis.document = { addEventListener(t, f) { (this.on ||= {})[t] = f; }, documentElement: { addEventListener() {} } };
let woken = 0;
const watched = [], uploads = [];
globalThis.MutationObserver = class { constructor(f) { this.f = f; } observe(e, o) { watched.push([e, o, this.f]); } };
const panel = (...names) => { const cls = new Set(names); return { nodeType: 1, cls, disabled: false, isConnected: true, parentElement: null, hasAttribute: () => false, querySelector: () => null,
    matches: (s) => s.split(', ').some((x) => x.slice(1).split('.').every((c) => cls.has(c))) }; };
"""


def _run(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    make = "const lights = __glassLight.create({ upload: (layer, levels) => uploads.push([layer, levels]), wake: () => woken++ });"
    page = f"{PAGE}{_read('static/js/glass-light.js')}\n{make}\n{code}"
    out = subprocess.run([node, "-"], input=page, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


def test_a_filter_lights_up_when_it_is_set_and_goes_out_again():
    glows, woken, same = _run("""
        const chip = panel('fchip'), l = lights.of(chip), glows = [];
        const run = (n) => { for (let i = 0; i < n; i++) { lights.begin(1 / 60); lights.step(l, 1 / 60); } glows.push(+l.on.toFixed(3)); };
        run(5); chip.cls.add('is-set'); watched[0][2](); run(4); run(40);
        document.on.pointerover({ target: chip }); run(40);
        document.on.pointerover({ target: null }); chip.cls.delete('is-set'); run(60);
        console.log(JSON.stringify([glows, woken, lights.of(chip) === l && !lights.busy]));
    """)
    off, coming, lit, pointed, gone = glows
    assert off == 0 and 0 < coming < lit < pointed and gone == 0
    # Soft: from 0.36 on a panel is all colour (washOf), and the page no longer shows through.
    assert lit < 0.36
    assert woken >= 2 and same, "the glass wakes when it changes, and rests when it has arrived"


def test_the_lamp_is_green_and_shaped_like_the_pill():
    levels, box, disabled = _run("""
        const b = panel('lamp'), l = lights.of(b);
        const box = lights.box(l, 3);
        b.disabled = true;
        for (let i = 0; i < 60; i++) lights.step(l, 1 / 60);
        console.log(JSON.stringify([uploads.map(([, v]) => v.map((x) => [x.size, x.data[0], x.data[1], x.data[2]])), box, l.on]));
    """)
    assert len(levels) == 1 and [s for s, *_ in levels[0]] == [16, 8, 4, 2, 1]
    assert all(g > 2 * r and g > 1.4 * b for _, r, g, b in levels[0])
    # A tube along the middle, a radius short of each end: a box as large as the button threw a square glow.
    assert box[2] == pytest.approx(0.5 - 0.5 / 3) and box[3] < 0.05
    assert 0 < disabled < 0.2


def test_only_the_lit_buttons_are_green():
    # Every button was green, and each other kind had to undo it: the x of a message and the arrow
    # of a Timeline batch did not, and turned solid green under the pointer.
    base = _read("static/css/base.css")
    plain = re.findall(r"\nbutton, \[role=\"button\"\] \{(.*?)\n\}", base, re.S)[0]
    assert "green" not in plain and "background: none;" in plain
    assert "button.lamp {\n    background: var(--xbox-green);" in base.replace("\r\n", "\n")
    for page, name in (
        ("captures_content", "download-selected-top"),
        ("captures_content", "download-selected-btn"),
        ("index_content", "sync-btn"),
    ):
        tag = re.findall(rf"<button id=\"{name}\"[^>]*>", _read(f"templates/{page}.html"))[0]
        assert re.search(r'class="[^"]*\blamp\b', tag), name
    # Without the GPU's glass the paint stays.
    css = _read("static/css/filterbar.css")
    assert ".glass-refract button.lamp {" in css and ".glass-refract .filters-inline .fchip.is-set," in css
    assert "'.lamp': 'button'" in _read("static/js/glass-core.js")


def test_a_round_picture_has_a_light_that_fits_behind_it():
    # The light is square: behind the round profile picture its corners showed.
    square, circle = _run("""
        const at = (left, size) => ({ left, right: left + size, top: 50, bottom: 50 + size, width: size, height: size });
        globalThis.getComputedStyle = (e) => ({ borderTopLeftRadius: e.round });
        const box = (round) => {
            const cover = { className: round, round, tagName: 'DIV', getAttribute: () => '', querySelector: () => ({}), getBoundingClientRect: () => at(50, 100) };
            const card = { ...panel(), querySelector: () => cover, getBoundingClientRect: () => ({ left: 0, right: 400, top: 0, bottom: 200, width: 400, height: 200 }) };
            return lights.box(lights.of(card), 2);
        };
        console.log(JSON.stringify([box('16px'), box('50%')]));
    """)
    assert square[2:4] == [0.125, 0.25]
    assert circle[:2] == square[:2] and circle[2] <= 0.125 * 0.7072 and circle[3] <= 0.25 * 0.7072


def test_nothing_is_painted_over_the_large_cards():
    # Green on the profile card and black on a game's lay over the glass and hid it.
    assert ".profile-hero::" not in _read("static/css/profile-hero.css")
    assert ".game-hero::" not in _read("static/css/game-detail.css")
    assert '<div class="profile-hero-pic" data-light="green">' in _read("templates/_profile_hero.html")


def test_the_profile_card_is_green_whatever_its_picture():
    glow, layers, same = _run("""
        const cover = { getAttribute: () => 'green', querySelector: () => null };   // no picture at all
        const l = lights.of({ ...panel(), querySelector: () => cover });
        lights.of(panel('lamp'));
        for (let i = 0; i < 120; i++) { lights.begin(1 / 60); lights.step(l, 1 / 60); }
        console.log(JSON.stringify([l.on, uploads.map(([, v]) => v[0].data.slice(0, 3)).map((d) => [...d]), l.layer === uploads[0][0] || l.layer === uploads[1][0]]));
    """)
    assert glow == 1 and same
    assert len(layers) == 2 and all(g > 2 * r and g > 1.4 * b for r, g, b in layers), (
        "its own and the buttons' brighter one"
    )


def test_there_is_a_place_for_the_green_after_any_number_of_covers():
    # All 96 were taken by covers: the profile's green had none, and each frame with it threw, so all glass stood still.
    placed, others = _run("""
        globalThis.Worker = class { constructor() { queueMicrotask(() => {}); } postMessage(url) { queueMicrotask(() => this.onmessage({ data: { url, levels: [{ size: 1, data: new Uint8Array(4) }] } })); } };
        globalThis.URL = { createObjectURL: () => '', revokeObjectURL() {} }; globalThis.Blob = class {};
        const img = (n) => { const e = panel('card'), i = { tagName: 'IMG', complete: true, naturalWidth: 99, src: 'cover' + n }; e.hasAttribute = () => true; e.tagName = 'DIV'; e.querySelector = () => i; e.getAttribute = () => ''; return e; };
        (async () => {
            const cards = Array.from({ length: 120 }, (_, n) => lights.of(img(n)));
            for (let t = 0; t < 40; t++) { for (const c of cards) lights.step(c, 1 / 60); await new Promise((r) => setTimeout(r, 2)); }
            const others = uploads.map(([l]) => l); uploads.length = 0;
            lights.step(lights.of(panel('lamp')), 1 / 60);
            console.log(JSON.stringify([uploads.map(([l]) => l), others]));
        })();
    """)
    assert placed == [0] and len(others) > 80, others
    assert min(others) == 3, "0 and 1 are for the greens, 2 for what a card has between two pictures"


def test_a_hidden_view_does_not_take_the_place_of_what_is_seen():
    # 517 rows of the hidden table, at no place at all, counted as in the middle of the window: cards had no glass.
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    page = """
        globalThis.window = globalThis; globalThis.innerHeight = 730; globalThis.scrollY = 0;
        globalThis.matchMedia = () => ({ matches: false }); globalThis.document = { documentElement: {} };
    """
    code = """
        const el = (top, width) => ({ width, getBoundingClientRect: () => ({ top: width ? top : 0, height: width ? 200 : 0, width }) });
        const all = [...Array.from({ length: 517 }, () => el(0, 0)), ...Array.from({ length: 140 }, (_, i) => el(Math.floor(i / 7) * 220, 180))];
        const kept = __glassCore.selectCacheWindow(all, 512);
        console.log(JSON.stringify([kept.length, kept.filter((e) => e.width).length, __glassCore.cacheWindowStale(4000, 730)]));
    """
    out = subprocess.run(
        [node, "-"],
        input=page + _read("static/js/glass-core.js") + code,
        capture_output=True,
        encoding="utf-8",
        check=True,
    )
    assert json.loads(out.stdout) == [512, 140, False], "all that can be seen, and nothing to look for again"
