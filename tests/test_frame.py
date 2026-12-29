"""The queue for work spread over frames (static/js/src/frame.js), run in Node."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

SRC = (Path(__file__).resolve().parent.parent / "static/js/src/frame.js").read_text(encoding="utf-8")

PAGE = """
let now = 0, frame = null, scrolling = false;
const log = [];
Object.defineProperty(globalThis, 'performance', { value: { now: () => now } });
globalThis.requestAnimationFrame = (f) => { frame = f; return 1; };
globalThis.glassMovers = new Set();
let shown = 1000 / 60;              // ms the screen shows a frame
globalThis.frameMs = () => shown;
globalThis.Watch = { note() {} };
globalThis.document = { documentElement: { classList: { contains: () => scrolling } } };
console.error = () => {};
// A step that takes `ms`.
const step = (name, ms = 1) => () => { log.push(name); now += ms; };
// One frame; what ran in it. `late`: how far into the frame its callbacks start.
const tick = (late = 0) => {
    const t = (Math.floor(now / 16) + 1) * 16, f = frame;
    now = t + late; frame = null; log.length = 0;
    if (f) f(t);
    return log.join('');
};
"""


def _run(code: str):
    node = shutil.which("node")
    if not node:
        pytest.skip("needs Node")
    page = f"{PAGE}{SRC}\n{code}"
    out = subprocess.run([node, "-"], input=page, capture_output=True, encoding="utf-8", check=True, timeout=20)
    return json.loads(out.stdout)


def test_as_much_as_fits_a_frame_and_the_most_needed_first():
    frames = _run("""
        Frame.add([step('x'), step('y')]);
        Frame.add([step('c', 2), step('d', 2)], { rank: 1 });
        Frame.add([step('a', 4), step('b', 5)], { rank: 0 });
        console.log(JSON.stringify([tick(), tick(), tick()]));
    """)
    assert frames == ["ab", "cdxy", ""]


def test_a_frame_that_starts_late_has_less_room():
    frames = _run("""
        Frame.add([step('a', 3), step('b', 3), step('c', 3)], { rank: 0 });
        console.log(JSON.stringify([tick(11), tick(), tick()]));
    """)
    assert frames == ["a", "bc", ""], "always one step, or it would never get done"


def test_a_faster_screen_has_shorter_frames_and_less_work_in_each():
    frames = _run("""
        shown = 1000 / 144;
        Frame.add([step('a', 2), step('b', 2), step('c', 2), step('d', 9), step('e')], { rank: 0 });
        console.log(JSON.stringify([tick(), tick(), tick(), tick()]));
    """)
    assert frames == ["ab", "cd", "e", ""]


def test_what_flies_goes_first():
    frames = _run("""
        glassMovers.add(1);
        Frame.add([step('a'), step('b')], { rank: 0 });
        Frame.add([step('x'), step('y')]);
        const out = [tick(), tick(), tick()];
        glassMovers.clear();
        out.push(tick());
        scrolling = true;
        Frame.add([step('z')]);
        out.push(tick());
        scrolling = false;
        out.push(tick());
        console.log(JSON.stringify(out));
    """)
    assert frames == ["a", "b", "", "xy", "", "z"]


def test_a_dropped_or_broken_job_does_not_hold_up_the_rest():
    out = _run("""
        let alive = true;
        Frame.add([step('a', 9), step('b')], { rank: 0, alive: () => alive });
        Frame.add([() => { throw new Error('x'); }, step('c')], { rank: 1 });
        const out = [tick()];
        alive = false;
        out.push(tick(), Frame.busy);
        console.log(JSON.stringify(out));
    """)
    assert out == ["a", "c", False]
