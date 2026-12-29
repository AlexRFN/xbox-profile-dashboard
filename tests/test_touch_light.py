"""The light under the pointer (static/js/glass-touch.js), run in Node."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent

PAGE = """
globalThis.window = globalThis;
const on = {}, root = {};
globalThis.document = { addEventListener(t, f) { (on[t] ||= []).push(f); }, documentElement: { addEventListener(t, f) { root[t] = f; } } };
const row = { closest: (s) => s === '.row' ? row : null }, bare = { closest: () => null };
const fire = (t, target, x, extra) => on[t].forEach((f) => f({ target, clientX: x, clientY: 0, button: 0, buttons: 0, timeStamp: 0, pointerType: 'mouse', ...extra }));
"""


def _run(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    js = (ROOT / "static/js/glass-touch.js").read_text(encoding="utf-8")
    make = "const l = __glassTouch.create({ glass: '.row', wake() {}, passing: () => false }); const run = (n) => { for (let i = 0; i < n; i++) l.step(1 / 60); };"
    out = subprocess.run(
        [node, "-"], input=f"{PAGE}{js}\n{make}\n{code}", capture_output=True, encoding="utf-8", check=True, timeout=20
    )
    return json.loads(out.stdout)


def test_it_comes_when_pointing_flares_when_pressed_and_then_rests():
    point, press, after, gone = _run("""
        const seen = [], note = () => { run(120); seen.push([l.point, l.on, l.busy || l.pointing]); };
        fire('pointermove', row, 50); note();
        fire('pointerdown', row, 50, { buttons: 1 }); note();
        fire('pointerup', row, 50); note();
        fire('pointermove', bare, 900); note();
        console.log(JSON.stringify(seen));
    """)
    assert point[:2] == [1, 0] and press[0] == 1 and press[1] > 0.5 and after[:2] == [1, 0] and gone[:2] == [0, 0]
    assert not any(moves for *_, moves in (point, press, after, gone)), "a light that keeps still must not be redrawn"


def test_while_only_the_pointer_moves_the_glass_is_not_drawn():
    busy, pointing, trails = _run("""
        let busy = 0, pointing = 0, trails = false;
        fire('pointermove', row, 50); run(60);
        for (let i = 0; i < 60; i++) { fire('pointermove', row, 56 + i * 6); run(1); busy += l.busy; pointing += l.pointing; trails ||= l.glowX < l.x; }
        console.log(JSON.stringify([busy, pointing, trails]));
    """)
    assert (busy, pointing, trails) == (0, 60, True)


def test_it_never_stays_on_when_the_button_is_let_go_outside_the_window():
    lit = _run("""
        fire('pointerdown', row, 50, { buttons: 1 }); run(60);
        root.pointerleave(); fire('pointermove', bare, 900); run(120);
        console.log(JSON.stringify([l.on, l.point, l.lift, l.busy]));
    """)
    assert lit == [0, 0, 0, False]


def test_only_a_panel_with_something_to_press_flares():
    lit = _run("""
        const seen = [];
        for (const takes of [true, false]) {
            globalThis.Press = { takes: (t, panel) => panel === row && takes };
            fire('pointermove', row, 50); fire('pointerdown', row, 50, { buttons: 1 }); run(120); seen.push(l.lift);
            fire('pointerup', row, 50); run(120);
        }
        console.log(JSON.stringify(seen));
    """)
    assert lit == [1, 0]


def test_a_finger_leaves_no_light_behind():
    lit = _run("""
        fire('pointerdown', row, 50, { buttons: 1, pointerType: 'touch' }); run(60);
        fire('pointerup', row, 50, { pointerType: 'touch' }); run(120);
        console.log(JSON.stringify([l.on, l.busy]));
    """)
    assert lit == [0, False]
