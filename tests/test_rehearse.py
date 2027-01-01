"""The rehearsal of every first use (static/js/src/rehearse.js): its clock and its manners, run in Node."""

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

SRC = (Path(__file__).resolve().parent.parent / "static/js/src/rehearse.js").read_text(encoding="utf-8")

# A page with nothing on it but time, and acts that only note what happens to them.
PAGE = """
let now = 0, frames = new Map(), ids = 0, timers = [], heard = {}, log = [], ran = [];
Object.defineProperty(globalThis, 'performance', { value: { now: () => now } });
globalThis.LiquidGlass = { supported: true };
globalThis.Dive = { busy: false };
globalThis.glassMovers = new Set();
globalThis.pageMoves = () => false;
globalThis.Frame = { busy: false };
globalThis.Watch = { note() {} };
globalThis.location = { pathname: '/library' };
globalThis.requestAnimationFrame = (f) => { frames.set(++ids, f); return ids; };
globalThis.cancelAnimationFrame = (id) => frames.delete(id);
globalThis.setTimeout = (f, ms, ...a) => { timers.push([now + (ms || 0), f, a]); return timers.length; };
globalThis.clearTimeout = (id) => { if (timers[id - 1]) timers[id - 1][1] = null; };
const cls = new Set(), kept = {};
Object.defineProperty(globalThis, 'sessionStorage', { value: { getItem: (k) => kept[k] ?? null, setItem: (k, v) => { kept[k] = v; } } });
let tab = null; const told = [];
globalThis.BroadcastChannel = class { constructor() { tab = this; } postMessage(m) { told.push(m); } };
globalThis.document = { hidden: false, querySelector: (s) => s === 'body', getAnimations: () => [], documentElement: { classList: {
    toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)), contains: (c) => cls.has(c) } } };
globalThis._cmdOpen = globalThis._shortcutsOpen = globalThis._selectMode = false; globalThis.moving = false;
globalThis.Motion = { busy: () => moving, inSteps() {} };
globalThis.window = { LiquidGlass, holdAurora: (on) => log.push('aurora ' + (on ? 'rests' : 'flows')),
    addEventListener: (t, f) => { (heard[t] ||= []).push(f); } };
// One frame, `ms` after the last.
const tick = async (ms) => {
    now += ms;
    for (const t of timers) if (t[1] && t[0] <= now) { const f = t[1]; t[1] = null; f(...t[2]); }
    const q = [...frames]; q.forEach(([id, f]) => { if (frames.delete(id)) f(now); });
    await null; await null;
};
// Its motion asks for frame after frame, as a spring does.
const act = (name, steps) => ({ name, here: 'body', steps, play() {
    log.push(name + ' on');
    let id = 0;
    const go = (t) => { ran.push([name, t]); id = Rehearse.frame(go); };
    id = Rehearse.frame(go);
    return () => { Rehearse.unframe(id); log.push(name + ' off'); };
} });
const ACTED = [act('press', 6), act('panel', 4)];
"""


def _run(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    inside = SRC.replace("const due = () => ACTS.filter(", "const due = () => ACTED.filter(")
    assert inside != SRC
    page = f"{PAGE}{inside}\n(async () => {{ {code} }})();"
    out = subprocess.run([node, "-"], input=page, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


STEP = int(re.findall(r"STEP = (\d+)", SRC)[0])


def test_a_held_frame_skips_nothing():
    # In real time a hold of 300ms jumped over a third of a motion, and what was skipped was not built.
    ran = _run("""
        Rehearse.open(); Rehearse.schedule();
        for (let i = 0; i < 60; i++) await tick(i % 7 === 0 ? 300 : 16);
        console.log(JSON.stringify(ran));
    """)
    for name, steps in (("press", 6), ("panel", 4)):
        times = [t for n, t in ran if n == name]
        assert times == [STEP * (i + 1) for i in range(steps)], name


def test_nothing_moves_until_it_is_done_and_then_everything_does():
    log, awake, done = _run("""
        Rehearse.open();
        for (let i = 0; i < 5; i++) await tick(16);
        log.push('content'); Rehearse.schedule();
        for (let i = 0; i < 80; i++) await tick(16);
        console.log(JSON.stringify([log, !cls.has('rehearsing'), Rehearse.done()]));
    """)
    assert log[0] == "aurora rests" and log[-1] == "aurora flows"
    assert log.index("content") < log.index("press on") < log.index("press off") < log.index("panel on")
    assert awake and done == ["/library", "press", "panel"], "the page itself needs none"


def test_real_input_wins_and_what_it_cut_short_is_played_again():
    during, after, done = _run("""
        Rehearse.open(); Rehearse.schedule();
        while (!Rehearse.playing()) await tick(16);
        await tick(16); await tick(16);
        heard.pointermove[0]({ type: 'pointermove' });
        const moved = Rehearse.playing();
        heard.pointerdown[0]({ type: 'pointerdown' });
        const during = [moved, Rehearse.playing(), cls.has('rehearsing'), Rehearse.done().length, log.at(-2)];
        for (let i = 0; i < 90; i++) await tick(16);
        console.log(JSON.stringify([during, log.filter((l) => l === 'press on').length, Rehearse.done()]));
    """)
    # Moving the pointer is no reason to stop; a click ends it before it is handled, and wakes the page.
    assert during == [True, False, False, 1, "press off"]
    assert after == 2 and done == ["/library", "press", "panel"]


def test_a_reload_need_not_rehearse_again():
    log = _run("""
        kept.rehearsed = JSON.stringify([Date.now(), ['press', 'panel'], '1']);
        Rehearse.open(); Rehearse.schedule();
        for (let i = 0; i < 40; i++) await tick(16);
        console.log(JSON.stringify(log));
    """)
    assert not [entry for entry in log if entry.endswith(" on")] and "aurora rests" not in log


def test_another_tab_that_answers_has_done_it():
    log, asked, said = _run("""
        Rehearse.open(); Rehearse.schedule();
        const asked = told.splice(0);
        tab.onmessage({ data: ['2', ['press', 'panel']] });         // on a screen of another scale: no use
        tab.onmessage({ data: ['1', ['press']] });
        for (let i = 0; i < 80; i++) await tick(16);
        tab.onmessage({ data: ['1'] });                             // and now one asks here
        tab.onmessage({ data: ['2'] });
        console.log(JSON.stringify([log.filter((l) => l.endsWith(' on')), asked, told]));
    """)
    assert log == ["panel on"]
    assert asked == [["1"]] and len(said) == 1 and sorted(said[0][1]) == ["/library", "panel", "press"]


def test_after_a_zoom_it_is_all_to_be_built_again():
    log = _run("""
        Rehearse.open(); Rehearse.schedule();
        for (let i = 0; i < 80; i++) await tick(16);
        heard.resize[0]();                                          // another size, the same scale
        for (let i = 0; i < 40; i++) await tick(16);
        const once = log.filter((l) => l.endsWith(' on')).length;
        window.devicePixelRatio = 1.25;
        heard.resize[0]();
        for (let i = 0; i < 80; i++) await tick(16);
        console.log(JSON.stringify([once, log.filter((l) => l.endsWith(' on')).length]));
    """)
    assert log == [2, 4]


def test_opening_a_game_comes_first():
    # The owner clicks "Last played" 2 to 4s after the start: rehearsed at 4.9s, it lost 311ms, 233 of them in one frame.
    first = re.findall(r"const TURNS = \[\[(.*?)\]", SRC)[0]
    assert re.findall(r"'(\w+)'", first) == ["dive", "game"]


def test_the_page_rests_while_a_heavy_act_waits_for_the_pointer():
    # Told ten times a second that the background may move, it never stopped: 54 frames a second with a hand on the mouse.
    flows = _run("""
        ACTED.splice(0, 9, act('toast', 4));
        Rehearse.open(); Rehearse.schedule();
        for (let i = 0; i < 60; i++) await tick(16);
        log.length = 0;
        for (let i = 0; i < 400; i++) { if (i % 20 === 0) heard.pointermove[0]({ type: 'pointermove' }); await tick(50); }
        console.log(JSON.stringify(log));
    """)
    assert flows == [], "nothing was rehearsed, so there is nothing to let go"


def test_where_there_are_filters_their_menu_comes_right_after_a_game():
    body = SRC.split("function nextTurn() {")[1].split("\n    }\n")[0]
    assert "document.querySelector('.fchip') ? [TURNS[0], TURNS.find((names) => names.includes('panel'))]" in body


@pytest.mark.parametrize("what", ["_cmdOpen", "_shortcutsOpen", "moving"])
def test_nothing_is_rehearsed_while_a_menu_or_the_search_is_open(what):
    """Five seconds after "hal" was typed the results turned into the first list, with "hal" still in the field."""
    out = _run(f"""
    globalThis.{what} = true;
    Rehearse.open(); Rehearse.schedule();
    for (let i = 0; i < 200; i++) await tick(16);
    const meanwhile = ran.length;
    globalThis.{what} = false;
    for (let i = 0; i < 200; i++) await tick(16);
    console.log(JSON.stringify([meanwhile, ran.length > 0]));""")
    assert out == [0, True]


def test_select_gets_its_glass_with_back_to_top_without_delaying_the_viewer():
    starts = _run("""
        ACTED.push(act('select', 3), act('top', 3), act('toast', 4), act('game', 2), act('viewer', 3));
        location.pathname = '/captures';
        document.querySelector = s => s === 'body' || s === '.fchip';
        document.querySelectorAll = () => [{ offsetWidth: 10, closest: () => null, getBoundingClientRect: () => ({ top: 0 }) }];
        globalThis.innerHeight = 600;
        Rehearse.open(); Rehearse.schedule();
        for (let i = 0; i < 100; i++) await tick(16);
        console.log(JSON.stringify(log.filter(l => l.endsWith(' on') || l === 'select off')));
    """)
    assert starts == ["viewer on", "game on", "panel on", "press on", "select on", "top on", "select off"]


def test_select_interrupts_a_rehearsal_even_when_opened_without_a_pointer():
    before, during, after = _run("""
        Rehearse.open(); Rehearse.schedule();
        await tick(260);
        const before = Rehearse.playing();
        _selectMode = true;
        await tick(16);
        const during = Rehearse.playing();
        // Keep selection open. Once it rests, the next click still needs its warm-up.
        for (let i = 0; i < 80; i++) await tick(16);
        console.log(JSON.stringify([before, during, Rehearse.done()]));
    """)
    assert before and not during and after == ["/library", "press", "panel"]
